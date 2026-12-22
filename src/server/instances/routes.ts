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
  assertInstanceNotExpired,
  getInstance,
  listInstancesForUser,
  toInstanceDto,
  updateInstance,
  type InstanceRow,
} from "./service";
import { enqueueJob, getJob, listEvents, listJobsForInstance, toJobDto, cancelJob } from "../jobs/queue";
import { instancePaths } from "../tabbycat/runtime";
import {
  rotateTabbycatAdminPassword,
  verifyTabbycatAdminCredentials,
} from "../tabbycat/admin";
import {
  encryptTabbycatPassword,
  generateUniqueTabbycatPassword,
  getStoredTabbycatPassword,
  TabbycatCredentialError,
  tabbycatLoginUrl,
} from "../tabbycat/credentials";
import { loginToTabbycatManually, probeTabbycatAreas, probePublicRoute } from "../tabbycat/access";
import { describeInstanceFailure, InstanceScriptError } from "../tabbycat/python";
import { applyTournamentChanges, summarizeIssues } from "../tabbycat/config";
import { AppError } from "../lib/errors";
import { tournamentUrlForSlug } from "../http/hosts";
import { requireActiveSubscription } from "../billing/service";

async function ownedInstance(
  c: { req: { param: (k: string) => string; method?: string } },
  userId: string,
  isAdmin: boolean,
): Promise<InstanceRow> {
  const id = c.req.param("id");
  const instance = await getInstance(id);
  if (!instance) throw notFound("Instance not found");
  if (instance.user_id !== userId && !isAdmin) throw forbidden("You do not have access to this instance");
  // Expired tournaments are read-only: block writes, allow reads.
  if (c.req.method && c.req.method.toUpperCase() !== "GET") {
    assertInstanceNotExpired(instance);
  }
  return instance;
}

const createSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Name is required")
    .max(25, "Name must be 25 characters or fewer for Tabbycat")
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
  name: z
    .string()
    .trim()
    .min(1, "Name is required")
    .max(25, "Name must be 25 characters or fewer for Tabbycat")
    .optional(),
  isPublic: z.boolean().optional(),
});

const actionSchema = z.object({
  action: z.enum(["start", "stop", "restart", "redeploy"]),
});

const deleteSchema = z.object({
  confirm: z.string().trim().min(1, "Type the instance identifier to confirm"),
});

const ACTIVE_TYPES =
  "('instance.deploy','instance.delete','instance.start','instance.stop','instance.restart','maintenance.restore','maintenance.update')";

async function pendingOperation(instanceId: string): Promise<unknown> {
  return getDb().get(
    `SELECT id FROM jobs WHERE instance_id = ? AND status IN ('queued','running') AND type IN ${ACTIVE_TYPES}`,
    instanceId,
  );
}

export function registerInstanceRoutes(app: Hono<AppEnv>) {
  app.post("/api/instances", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.create");
    const body = parseBody(createSchema, await c.req.json().catch(() => ({})));
    const slug = body.slug ?? newId("").slice(1).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 16);
    assertValidSlug(slug);
    const version = body.version ?? config.defaultTabbycatVersion;
    if (!config.tabbycatVersions.includes(version)) {
      throw badRequest(`Version ${version} is not available. Choose one of: ${config.tabbycatVersions.join(", ")}`);
    }

    const deployRequiresPostgres = !(await import("../tabbycat/postgres").then((m) =>
      m.isPostgresAvailableForHosting(),
    ));

    const instance = await createInstanceRow({
      userId: user.id,
      name: body.name,
      slug,
      version,
      rounds: body.rounds,
      dir: path.join(config.instancesDir, slug),
    });

    if (deployRequiresPostgres) {
      // Lintel can still record the requested instance even when hosting is
      // unavailable. A deploy job is not queued unless PostgreSQL is reachable,
      // because the hosting engine is the thing that needs it.
      await updateInstance(instance.id, {
        status: "pending",
        last_error:
          "Hosting is unavailable: PostgreSQL is not reachable. Start a PostgreSQL cluster Lintel can talk to, or set LINTEL_PG_ADMIN_* so Lintel can provision role and instance databases.",
      });
      recordAudit({
        actorId: user.id,
        actorEmail: user.email,
        action: "instance.create",
        targetType: "instance",
        targetId: instance.id,
        ip: clientIp(c),
        meta: { slug, version, rounds: body.rounds, hosting: "unavailable" },
      });
      return c.json(
        {
          instance: toInstanceDto((await getInstance(instance.id))!),
          note: "Your instance was recorded, but it could not be set up because PostgreSQL is not reachable. Hosting requires a running PostgreSQL cluster Lintel can talk to.",
        },
        422,
      );
    }

    const job = await enqueueJob({
      type: "instance.deploy",
      ownerId: user.id,
      instanceId: instance.id,
      payload: { instanceId: instance.id },
      priority: 50,
      idempotencyKey: `deploy:${instance.id}`,
    }).catch(async (err) => {
      // Never leave the row looking pending with no job behind it: record the
      // truthful failed state and let the caller see the error.
      const message = `The tournament was recorded, but its deployment could not be queued: ${err instanceof Error ? err.message : String(err)}`;
      await updateInstance(instance.id, {
        status: "failed",
        last_error: message,
        health_status: "unhealthy",
        health_message: message,
      }).catch(() => undefined);
      throw err;
    });
    await updateInstance(instance.id, { deploy_job_id: job.id, status: "deploying" });
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "instance.create",
      targetType: "instance",
      targetId: instance.id,
      ip: clientIp(c),
      meta: { slug, version, rounds: body.rounds },
    });
    return c.json(
      { instance: toInstanceDto((await getInstance(instance.id))!), job: toJobDto(job) },
      201,
    );
  });

  app.get("/api/instances", async (c) => {
    const user = currentUser(c);
    return c.json({ instances: (await listInstancesForUser(user.id)).map(toInstanceDto) });
  });

  app.get("/api/activity", async (c) => {
    const user = currentUser(c);
    const db = getDb();
    const [jobs, setupRequests, taskRows, schedules] = await Promise.all([
      db.all<Parameters<typeof toJobDto>[0]>(
        `SELECT j.* FROM jobs j
         LEFT JOIN instances i ON i.id = j.instance_id
         WHERE (j.owner_id = ? OR (i.user_id = ? AND i.deleted_at IS NULL))
         ORDER BY j.created_at DESC LIMIT 25`,
        user.id,
        user.id,
      ),
      db.all<{
        id: string;
        kind: string;
        status: string;
        error: string | null;
        created_at: number;
        instance_id: string;
      }>(
        `SELECT s.* FROM setup_requests s JOIN instances i ON i.id = s.instance_id
         WHERE s.user_id = ? ORDER BY s.created_at DESC LIMIT 10`,
        user.id,
      ),
      db.all<{
        id: string;
        kind: string;
        status: string;
        summary: string;
        created_at: number;
        instance_id: string;
      }>(
        `SELECT t.* FROM maintenance_tasks t JOIN instances i ON i.id = t.instance_id
         WHERE i.user_id = ? ORDER BY t.created_at DESC LIMIT 10`,
        user.id,
      ),
      db.all<{
        id: string;
        kind: string;
        interval_minutes: number;
        next_run_at: number;
        last_run_at: number | null;
        instance_id: string;
      }>(
        `SELECT s.* FROM schedules s JOIN instances i ON i.id = s.instance_id
         WHERE i.user_id = ? AND s.enabled = 1 ORDER BY s.next_run_at ASC LIMIT 10`,
        user.id,
      ),
    ]);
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

  app.get("/api/instances/:id", async (c) => {
    const user = currentUser(c);
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    const jobs = (await listJobsForInstance(instance.id, 5)).map(toJobDto);
    return c.json({ instance: toInstanceDto(instance), recentJobs: jobs });
  });

  app.patch("/api/instances/:id", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.settings");
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    const body = parseBody(patchSchema, await c.req.json().catch(() => ({})));
    const patch: Partial<InstanceRow> = {};

    // The tournament's name lives in Tabbycat, not in Lintel's records. Rename
    // it there first so the two can never disagree, and only update Lintel's
    // own copy once the tournament has accepted the new name.
    if (body.name !== undefined && body.name !== instance.name) {
      const deployed = existsSync(path.join(instance.dir, "code", "tabbycat", "manage.py"));
      if (deployed && ["running", "stopped", "error"].includes(instance.status)) {
        let result;
        try {
          result = await applyTournamentChanges(instance, { changes: [], name: body.name });
        } catch (err) {
          throw new AppError(
            "conflict",
            err instanceof InstanceScriptError ? err.message : describeInstanceFailure(String(err)),
          );
        }
        if (!result.ok) {
          throw new AppError("bad_request", summarizeIssues(result.issues));
        }
      }
      patch.name = body.name;
    }
    if (body.isPublic !== undefined) patch.is_public = body.isPublic ? 1 : 0;
    await updateInstance(instance.id, patch);
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "instance.update",
      targetType: "instance",
      targetId: instance.id,
      ip: clientIp(c),
      meta: body as Record<string, unknown>,
    });
    return c.json({ instance: toInstanceDto((await getInstance(instance.id))!) });
  });

  app.post("/api/instances/:id/actions", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.operate");
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    const body = parseBody(actionSchema, await c.req.json().catch(() => ({})));

    const jobType = `instance.${body.action}`;
    if (await pendingOperation(instance.id)) {
      throw conflict("Another operation is already in progress for this instance");
    }

    // The standalone /api/instances/:id/<action> routes enqueue the same job,
    // so both paths behave identically.
    if (body.action === "redeploy") {
      if (instance.status === "running") throw conflict("Stop the instance before redeploying");
      await updateInstance(instance.id, { status: "deploying", last_error: null });
    }

    const job = await enqueueJob({
      type: jobType,
      ownerId: user.id,
      instanceId: instance.id,
      payload: { instanceId: instance.id },
      priority: 60,
      idempotencyKey:
        body.action === "redeploy" ? `${jobType}:${instance.id}:${Date.now()}` : `${jobType}:${instance.id}`,
    });
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: `instance.${body.action}`,
      targetType: "instance",
      targetId: instance.id,
      ip: clientIp(c),
    });
    return c.json({ job: toJobDto(job) }, 201);
  });

  app.post("/api/instances/:id/redeploy", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.operate");
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    if (instance.status === "running") throw conflict("Stop the instance before redeploying");
    if (await pendingOperation(instance.id)) {
      throw conflict("Another operation is already in progress for this instance");
    }
    await updateInstance(instance.id, { status: "deploying", last_error: null });
    const job = await enqueueJob({
      type: "instance.redeploy",
      ownerId: user.id,
      instanceId: instance.id,
      payload: { instanceId: instance.id },
      priority: 60,
      idempotencyKey: `instance.redeploy:${instance.id}:${Date.now()}`,
    });
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "instance.redeploy",
      targetType: "instance",
      targetId: instance.id,
      ip: clientIp(c),
    });
    return c.json({ job: toJobDto(job) }, 201);
  });

  app.post("/api/instances/:id/start", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.operate");
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    if (await pendingOperation(instance.id)) {
      throw conflict("Another operation is already in progress for this instance");
    }
    const hostOk = await import("../tabbycat/postgres").then((m) => m.isPostgresAvailableForHosting());
    if (!hostOk) {
      throw new AppError(
        "conflict",
        "Hosting is unavailable: PostgreSQL is not reachable, so this instance cannot be started. Start a PostgreSQL cluster Lintel can talk to, or set LINTEL_PG_ADMIN_* so Lintel can provision role and instance databases.",
      );
    }
    const job = await enqueueJob({
      type: "instance.start",
      ownerId: user.id,
      instanceId: instance.id,
      payload: { instanceId: instance.id },
      priority: 60,
      idempotencyKey: `start:${instance.id}`,
    });
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "instance.start",
      targetType: "instance",
      targetId: instance.id,
      ip: clientIp(c),
    });
    return c.json({ job: toJobDto(job) }, 201);
  });

  app.post("/api/instances/:id/stop", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.operate");
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    if (await pendingOperation(instance.id)) {
      throw conflict("Another operation is already in progress for this instance");
    }
    const job = await enqueueJob({
      type: "instance.stop",
      ownerId: user.id,
      instanceId: instance.id,
      payload: { instanceId: instance.id },
      priority: 60,
      idempotencyKey: `stop:${instance.id}`,
    });
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "instance.stop",
      targetType: "instance",
      targetId: instance.id,
      ip: clientIp(c),
    });
    return c.json({ job: toJobDto(job) }, 201);
  });

  app.post("/api/instances/:id/restart", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.operate");
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    if (await pendingOperation(instance.id)) {
      throw conflict("Another operation is already in progress for this instance");
    }
    const hostOk = await import("../tabbycat/postgres").then((m) => m.isPostgresAvailableForHosting());
    if (!hostOk) {
      throw new AppError(
        "conflict",
        "Hosting is unavailable: PostgreSQL is not reachable, so this instance cannot be restarted. Start a PostgreSQL cluster Lintel can talk to, or set LINTEL_PG_ADMIN_* so Lintel can provision role and instance databases.",
      );
    }
    const job = await enqueueJob({
      type: "instance.restart",
      ownerId: user.id,
      instanceId: instance.id,
      payload: { instanceId: instance.id },
      priority: 60,
      idempotencyKey: `restart:${instance.id}`,
    });
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "instance.restart",
      targetType: "instance",
      targetId: instance.id,
      ip: clientIp(c),
    });
    return c.json({ job: toJobDto(job) }, 201);
  });

  app.delete("/api/instances/:id", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.delete");
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    const body = parseBody(deleteSchema, await c.req.json().catch(() => ({})));
    if (body.confirm !== instance.slug) {
      throw badRequest(`Type the instance identifier "${instance.slug}" to confirm deletion`);
    }
    const pending = await getDb().get(
      "SELECT id FROM jobs WHERE instance_id = ? AND status IN ('queued','running')",
      instance.id,
    );
    if (pending) throw conflict("Wait for the current operation to finish before deleting");
    await updateInstance(instance.id, { status: "deleting" });
    const job = await enqueueJob({
      type: "instance.delete",
      ownerId: user.id,
      instanceId: instance.id,
      payload: { instanceId: instance.id },
      priority: 10,
      idempotencyKey: `delete:${instance.id}`,
    });
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "instance.delete",
      targetType: "instance",
      targetId: instance.id,
      ip: clientIp(c),
      meta: { slug: instance.slug },
    });
    return c.json({ job: toJobDto(job) });
  });

  app.get("/api/instances/:id/jobs", async (c) => {
    const user = currentUser(c);
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    return c.json({ jobs: (await listJobsForInstance(instance.id, 50)).map(toJobDto) });
  });

  app.get("/api/jobs/:id", async (c) => {
    const user = currentUser(c);
    const job = await getJob(c.req.param("id"));
    if (!job) throw notFound("Job not found");
    if (job.owner_id !== user.id && user.role !== "admin") throw forbidden();
    const after = Number(c.req.query("after") ?? 0);
    const events = await listEvents(job.id, Number.isFinite(after) ? after : 0, 500);
    return c.json({
      job: toJobDto(job),
      events,
      nextCursor: events.length > 0 ? events[events.length - 1]!.id : Number.isFinite(after) ? after : 0,
    });
  });

  app.post("/api/jobs/:id/cancel", async (c) => {
    const user = currentUser(c);
    const job = await getJob(c.req.param("id"));
    if (!job) throw notFound("Job not found");
    if (job.owner_id !== user.id && user.role !== "admin") throw forbidden();
    const ok = await cancelJob(job.id);
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "job.cancel",
      targetType: "job",
      targetId: job.id,
    });
    return c.json({ canceled: ok });
  });

  app.get("/api/instances/:id/logs", async (c) => {
    const user = currentUser(c);
    const instance = await ownedInstance(c, user.id, user.role === "admin");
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

  async function rotateCredentials(c: any): Promise<Response> {
    const user = currentUser(c);
    // Recovery, not a paid feature: an owner locked out of their tournament can
    // still reset its Tabbycat password without a subscription.
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    if (!["running", "stopped", "error"].includes(instance.status)) {
      throw conflict("Deploy this tournament before resetting its Tabbycat password.");
    }
    const nextPassword = await generateUniqueTabbycatPassword(instance.id);
    let result;
    try {
      result = await rotateTabbycatAdminPassword(instance, nextPassword);
    } catch (err) {
      throw new AppError(
        "conflict",
        err instanceof InstanceScriptError || err instanceof Error
          ? err.message
          : describeInstanceFailure(String(err)),
      );
    }
    // rotate_password only succeeds after Tabbycat accepted the new password
    // inside Django. Save the matching ciphertext immediately, so Lintel can
    // never keep an old value after the real account changed.
    await updateInstance(instance.id, {
      admin_username: instance.slug,
      admin_password_enc: encryptTabbycatPassword(result.password),
    });
    try {
      const verified = await verifyTabbycatAdminCredentials(instance, result.password);
      if (!verified.ok) {
        throw new Error(verified.error ?? "Tabbycat did not accept the new password or administrator permissions.");
      }
    } catch (err) {
      throw new AppError(
        "conflict",
        err instanceof InstanceScriptError || err instanceof Error
          ? err.message
          : describeInstanceFailure(String(err)),
      );
    }
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: c.req.path.endsWith("reset-admin-password")
        ? "instance.reset_admin_password"
        : "instance.rotate_tabbycat_credentials",
      targetType: "instance",
      targetId: instance.id,
      ip: clientIp(c),
      meta: { username: instance.slug, verified: true },
    });
    c.header("Cache-Control", "no-store");
    return c.json({
      username: result.username,
      password: result.password,
      loginUrl: tabbycatLoginUrl(instance),
      verified: true,
      signedOut: true,
      message:
        "The Tabbycat administrator password was replaced and saved. Anyone signed in to Tabbycat was signed out. Sign in with the new password shown under Tabbycat credentials.",
    });
  }

  /** Explicit password replacement. This updates the real Tabbycat account. */
  app.post("/api/instances/:id/tabbycat-credentials/rotate", rotateCredentials);
  // Older UI builds call this path. It performs the same verified rotation and
  // no longer mints an automatic Tabbycat session.
  app.post("/api/instances/:id/reset-admin-password", rotateCredentials);

  /**
   * Tabbycat credentials for the owner. The password is decrypted only for this
   * authenticated response, is never logged, and the response is not cacheable.
   */
  app.get("/api/instances/:id/tabbycat-credentials", async (c) => {
    const user = currentUser(c);
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    c.header("Cache-Control", "no-store");
    try {
      const password = getStoredTabbycatPassword(instance);
      return c.json({
        slug: instance.slug,
        username: instance.slug,
        password,
        loginUrl: tabbycatLoginUrl(instance),
        tournamentUrl: (tournamentUrlForSlug(instance.slug) ?? `${config.baseUrl}/t/${instance.slug}/`),
      });
    } catch (err) {
      if (err instanceof TabbycatCredentialError) throw conflict(err.message);
      throw err;
    }
  });

  /**
   * Check the stored credential against the real Tabbycat account and, when the
   * tournament is running, prove a manual login reaches the public, assistant
   * and admin areas. Read-only: it never rotates a password.
   */
  app.post("/api/instances/:id/tabbycat-credentials/verify", async (c) => {
    const user = currentUser(c);
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    if (!["running", "stopped", "error"].includes(instance.status)) {
      throw conflict("Deploy this tournament before checking its Tabbycat credentials.");
    }
    c.header("Cache-Control", "no-store");
    let password: string;
    try {
      password = getStoredTabbycatPassword(instance);
    } catch (err) {
      if (err instanceof TabbycatCredentialError) throw conflict(err.message);
      throw err;
    }
    let account;
    try {
      account = await verifyTabbycatAdminCredentials(instance, password);
    } catch (err) {
      throw new AppError(
        "conflict",
        err instanceof InstanceScriptError ? err.message : describeInstanceFailure(String(err)),
      );
    }
    let manualLogin: { ok: boolean; error?: string } | null = null;
    let areas: Awaited<ReturnType<typeof probeTabbycatAreas>> | null = null;
    let publicPage: Awaited<ReturnType<typeof probePublicRoute>> | null = null;
    if (instance.status === "running") {
      publicPage = await probePublicRoute(instance);
      if (account.ok) {
        try {
          const session = await loginToTabbycatManually(instance, password);
          manualLogin = { ok: true };
          areas = await probeTabbycatAreas(instance, session);
        } catch (err) {
          manualLogin = { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      } else {
        manualLogin = { ok: false, error: account.error };
      }
    }
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "instance.verify_tabbycat_credentials",
      targetType: "instance",
      targetId: instance.id,
      ip: clientIp(c),
      meta: { ok: account.ok, manualLogin: manualLogin?.ok ?? null },
    });
    return c.json({
      username: instance.slug,
      loginUrl: tabbycatLoginUrl(instance),
      account,
      manualLogin,
      areas,
      publicPage,
      ok: Boolean(
        account.ok &&
          manualLogin?.ok !== false &&
          (!areas || Object.values(areas).every((layer) => layer.status === "ok")) &&
          (!publicPage || publicPage.status !== "failing"),
      ),
    });
  });
}

export function parsePayload<T>(payload: string | null, fallback: T): T {
  return parseJson(payload, fallback);
}
