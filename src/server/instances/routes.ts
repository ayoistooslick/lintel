import { z } from "zod";
import type { Hono } from "hono";
import path from "node:path";
import { existsSync, readFileSync, statSync } from "node:fs";
import { config } from "../config";
import { getDb, parseJson } from "../db";
import { badRequest, conflict, forbidden, notFound } from "../lib/errors";
import { recordAudit } from "../lib/audit";
import { newId } from "../lib/ids";
import { currentUser, parseBody } from "../lib/guards";
import { clientIp, type AppEnv } from "../http/app";
import {
  assertValidSlug,
  createInstanceRow,
  getInstance,
  listInstancesForUser,
  toInstanceDto,
  updateInstance,
  type InstanceRow,
} from "./service";
import { enqueueJob, getJob, listEvents, listJobsForInstance, toJobDto, cancelJob } from "../jobs/queue";
import { instancePaths } from "../tabbycat/runtime";
import { decryptSecret, encryptSecret } from "../lib/crypto";
import { randomToken } from "../lib/ids";

function ownedInstance(c: { req: { param: (k: string) => string } }, userId: string, isAdmin: boolean): InstanceRow {
  const id = c.req.param("id");
  const instance = getInstance(id);
  if (!instance) throw notFound("Instance not found");
  if (instance.user_id !== userId && !isAdmin) throw forbidden("You do not have access to this instance");
  return instance;
}

const createSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Name is required")
    .max(100)
    .refine((v) => !v.startsWith("-"), "Name cannot start with a dash"),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .optional()
    .transform((v) => (v === "" ? undefined : v)),
  rounds: z.coerce.number().int().min(1, "At least one round").max(30).default(5),
  version: z.string().trim().optional(),
});

const patchSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  isPublic: z.boolean().optional(),
});

const actionSchema = z.object({
  action: z.enum(["start", "stop", "restart", "redeploy"]),
});

const deleteSchema = z.object({
  confirm: z.string().trim().min(1, "Type the instance identifier to confirm"),
});

export function registerInstanceRoutes(app: Hono<AppEnv>) {
  app.post("/api/instances", async (c) => {
    const user = currentUser(c);
    const body = parseBody(createSchema, await c.req.json().catch(() => ({})));
    const slug = body.slug ?? newId("").slice(1).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 16);
    assertValidSlug(slug);
    const version = body.version ?? config.defaultTabbycatVersion;
    if (!config.tabbycatVersions.includes(version)) {
      throw badRequest(`Version ${version} is not available. Choose one of: ${config.tabbycatVersions.join(", ")}`);
    }

    const instance = createInstanceRow({
      userId: user.id,
      name: body.name,
      slug,
      version,
      rounds: body.rounds,
      dir: path.join(config.instancesDir, slug),
    });
    let job;
    try {
      job = enqueueJob({
        type: "instance.deploy",
        ownerId: user.id,
        instanceId: instance.id,
        payload: { instanceId: instance.id },
        priority: 50,
      });
      updateInstance(instance.id, { deploy_job_id: job.id, status: "deploying" });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      updateInstance(instance.id, { status: "failed", last_error: `Could not start deployment: ${message}` });
      throw err;
    }
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "instance.create",
      targetType: "instance",
      targetId: instance.id,
      ip: clientIp(c.req.header()),
      meta: { slug, version, rounds: body.rounds },
    });
    return c.json({ instance: toInstanceDto(getInstance(instance.id)!), job: toJobDto(job) }, 201);
  });

  app.get("/api/instances", (c) => {
    const user = currentUser(c);
    return c.json({ instances: listInstancesForUser(user.id).map(toInstanceDto) });
  });

  app.get("/api/activity", (c) => {
    const user = currentUser(c);
    const db = getDb();
    const jobs = db
      .query(
        `SELECT j.* FROM jobs j
         LEFT JOIN instances i ON i.id = j.instance_id
         WHERE (j.owner_id = ? OR (i.user_id = ? AND i.deleted_at IS NULL))
         ORDER BY j.created_at DESC LIMIT 25`,
      )
      .all(user.id, user.id) as Parameters<typeof toJobDto>[0][];
    const setupRequests = db
      .query(
        `SELECT s.* FROM setup_requests s JOIN instances i ON i.id = s.instance_id
         WHERE s.user_id = ? ORDER BY s.created_at DESC LIMIT 10`,
      )
      .all(user.id) as {
      id: string;
      kind: string;
      status: string;
      error: string | null;
      created_at: number;
      instance_id: string;
    }[];
    const taskRows = db
      .query(
        `SELECT t.* FROM maintenance_tasks t JOIN instances i ON i.id = t.instance_id
         WHERE i.user_id = ? ORDER BY t.created_at DESC LIMIT 10`,
      )
      .all(user.id) as {
      id: string;
      kind: string;
      status: string;
      summary: string;
      created_at: number;
      instance_id: string;
    }[];
    const schedules = db
      .query(
        `SELECT s.* FROM schedules s JOIN instances i ON i.id = s.instance_id
         WHERE i.user_id = ? AND s.enabled = 1 ORDER BY s.next_run_at ASC LIMIT 10`,
      )
      .all(user.id) as {
      id: string;
      kind: string;
      interval_minutes: number;
      next_run_at: number;
      last_run_at: number | null;
      instance_id: string;
    }[];
    return c.json({
      jobs: jobs.map(toJobDto),
      setupRequests: setupRequests.map((s) => ({
        id: s.id,
        instanceId: s.instance_id,
        kind: s.kind,
        status: s.status,
        error: s.error,
        createdAt: s.created_at,
      })),
      maintenanceTasks: taskRows.map((t) => ({
        id: t.id,
        instanceId: t.instance_id,
        kind: t.kind,
        status: t.status,
        summary: t.summary,
        createdAt: t.created_at,
      })),
      upcomingMaintenance: schedules.map((s) => ({
        id: s.id,
        instanceId: s.instance_id,
        kind: s.kind,
        intervalMinutes: s.interval_minutes,
        nextRunAt: s.next_run_at,
        lastRunAt: s.last_run_at,
      })),
    });
  });

  app.get("/api/instances/:id", (c) => {
    const user = currentUser(c);
    const instance = ownedInstance(c, user.id, user.role === "admin");
    const jobs = listJobsForInstance(instance.id, 5).map(toJobDto);
    return c.json({ instance: toInstanceDto(instance), recentJobs: jobs });
  });

  app.patch("/api/instances/:id", async (c) => {
    const user = currentUser(c);
    const instance = ownedInstance(c, user.id, user.role === "admin");
    const body = parseBody(patchSchema, await c.req.json().catch(() => ({})));
    const patch: Partial<InstanceRow> = {};
    if (body.name !== undefined) patch.name = body.name;
    if (body.isPublic !== undefined) patch.is_public = body.isPublic ? 1 : 0;
    updateInstance(instance.id, patch);
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "instance.update",
      targetType: "instance",
      targetId: instance.id,
      ip: clientIp(c.req.header()),
      meta: body as Record<string, unknown>,
    });
    return c.json({ instance: toInstanceDto(getInstance(instance.id)!) });
  });

  app.post("/api/instances/:id/actions", async (c) => {
    const user = currentUser(c);
    const instance = ownedInstance(c, user.id, user.role === "admin");
    const body = parseBody(actionSchema, await c.req.json().catch(() => ({})));

    const jobType = `instance.${body.action}`;
    const pending = getDb()
      .query("SELECT id FROM jobs WHERE instance_id = ? AND status IN ('queued','running') AND type IN ('instance.deploy','instance.delete','instance.start','instance.stop','instance.restart','maintenance.restore','maintenance.update')")
      .get(instance.id);
    if (pending) throw conflict("Another operation is already in progress for this instance");

    if (body.action === "redeploy") {
      if (instance.status === "running") throw conflict("Stop the instance before redeploying");
      updateInstance(instance.id, { status: "deploying", last_error: null });
    }
    const job = enqueueJob({
      type: jobType,
      ownerId: user.id,
      instanceId: instance.id,
      payload: { instanceId: instance.id },
      priority: 60,
    });
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: `instance.${body.action}`,
      targetType: "instance",
      targetId: instance.id,
      ip: clientIp(c.req.header()),
    });
    return c.json({ job: toJobDto(job) }, 201);
  });

  app.delete("/api/instances/:id", async (c) => {
    const user = currentUser(c);
    const instance = ownedInstance(c, user.id, user.role === "admin");
    const body = parseBody(deleteSchema, await c.req.json().catch(() => ({})));
    if (body.confirm !== instance.slug) {
      throw badRequest(`Type the instance identifier "${instance.slug}" to confirm deletion`);
    }
    const pending = getDb()
      .query("SELECT id FROM jobs WHERE instance_id = ? AND status IN ('queued','running')")
      .get(instance.id);
    if (pending) throw conflict("Wait for the current operation to finish before deleting");
    updateInstance(instance.id, { status: "deleting" });
    const job = enqueueJob({
      type: "instance.delete",
      ownerId: user.id,
      instanceId: instance.id,
      payload: { instanceId: instance.id },
      priority: 10,
    });
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "instance.delete",
      targetType: "instance",
      targetId: instance.id,
      ip: clientIp(c.req.header()),
      meta: { slug: instance.slug },
    });
    return c.json({ job: toJobDto(job) });
  });

  app.get("/api/instances/:id/jobs", (c) => {
    const user = currentUser(c);
    const instance = ownedInstance(c, user.id, user.role === "admin");
    return c.json({ jobs: listJobsForInstance(instance.id, 50).map(toJobDto) });
  });

  app.get("/api/jobs/:id", (c) => {
    const user = currentUser(c);
    const job = getJob(c.req.param("id"));
    if (!job) throw notFound("Job not found");
    if (job.owner_id !== user.id && user.role !== "admin") throw forbidden();
    const after = Number(c.req.query("after") ?? 0);
    const events = listEvents(job.id, Number.isFinite(after) ? after : 0, 500);
    return c.json({
      job: toJobDto(job),
      events,
      nextCursor: events.length > 0 ? events[events.length - 1]!.id : (Number.isFinite(after) ? after : 0),
    });
  });

  app.post("/api/jobs/:id/cancel", async (c) => {
    const user = currentUser(c);
    const job = getJob(c.req.param("id"));
    if (!job) throw notFound("Job not found");
    if (job.owner_id !== user.id && user.role !== "admin") throw forbidden();
    const ok = cancelJob(job.id);
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "job.cancel",
      targetType: "job",
      targetId: job.id,
    });
    return c.json({ canceled: ok });
  });

  app.get("/api/instances/:id/logs", (c) => {
    const user = currentUser(c);
    const instance = ownedInstance(c, user.id, user.role === "admin");
    const logFile = instancePaths(instance).gunicornLog;
    if (!existsSync(logFile)) return c.json({ lines: [], file: null });
    const maxBytes = 128 * 1024;
    const size = statSync(logFile).size;
    const start = Math.max(0, size - maxBytes);
    const content = readFileSync(logFile, "utf8").slice(start);
    return c.json({
      lines: content.split("\n").filter(Boolean).slice(-400),
      truncated: start > 0,
    });
  });

  app.get("/api/instances/:id/admin-credentials", (c) => {
    const user = currentUser(c);
    const instance = ownedInstance(c, user.id, user.role === "admin");
    if (!instance.admin_password_enc) throw notFound("No stored administrator credentials for this instance");
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "instance.reveal_admin_credentials",
      targetType: "instance",
      targetId: instance.id,
      ip: clientIp(c.req.header()),
    });
    return c.json({
      username: instance.admin_username,
      password: decryptSecret(instance.admin_password_enc),
      loginPath: `/t/${instance.slug}/accounts/login/`,
    });
  });

  app.post("/api/instances/:id/reset-admin-password", async (c) => {
    const user = currentUser(c);
    const instance = ownedInstance(c, user.id, user.role === "admin");
    if (!["running", "stopped", "error"].includes(instance.status)) {
      throw conflict("Instance must be deployed before resetting its administrator password");
    }
    const { instanceEnv, instancePaths: pathsOf } = await import("../tabbycat/runtime");
    const { venvDir } = await import("../tabbycat/prepare");
    const paths = pathsOf(instance);
    const newPassword = randomToken(18);
    // Password reset via a fixed Django script; the new password travels in
    // an environment variable, never on the command line.
    const { runCommand } = await import("../tabbycat/exec");
    const script = `
import os
from django.contrib.auth import get_user_model
User = get_user_model()
u = User.objects.filter(username=os.environ["LINTEL_ADMIN_USER"]).first()
if u is None:
    u = User.objects.filter(email__iexact=os.environ["LINTEL_ADMIN_EMAIL"]).first()
if u is None:
    raise SystemExit("no admin user")
u.set_password(os.environ["LINTEL_ADMIN_NEW_PASSWORD"])
u.is_superuser = True
u.is_staff = True
u.save()
print("password reset")
`;
    const result = await runCommand(
      path.join(venvDir(instance.tabbycat_version), "bin", "python"),
      ["manage.py", "shell"],
      {
        cwd: paths.djangoDir,
        timeoutMs: 120_000,
        input: script,
        env: {
          ...instanceEnv(instance),
          LINTEL_ADMIN_USER: instance.admin_username || "admin",
          LINTEL_ADMIN_EMAIL: `admin@${instance.slug}.lintel.local`,
          LINTEL_ADMIN_NEW_PASSWORD: newPassword,
        },
      },
    );
    if (result.code !== 0) {
      throw badRequest(`Password reset failed: ${result.stderr.slice(-400)}`);
    }
    updateInstance(instance.id, { admin_password_enc: encryptSecret(newPassword) });
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "instance.reset_admin_password",
      targetType: "instance",
      targetId: instance.id,
      ip: clientIp(c.req.header()),
    });
    return c.json({ username: instance.admin_username || "admin", password: newPassword });
  });
}

export function parsePayload<T>(payload: string | null, fallback: T): T {
  return parseJson(payload, fallback);
}
