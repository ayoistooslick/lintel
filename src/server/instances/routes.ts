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
import { createTabbycatSignIn, rotateTabbycatAdminPassword } from "../tabbycat/admin";
import {
  buildTournamentSignInResponse,
  isSecureConnection,
  serializeTournamentSessionCookie,
} from "../http/cookies";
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

  /**
   * Sign the signed-in Lintel user in to the tournament.
   *
   * Lintel creates a Django session inside the instance and returns the session
   * as a cookie scoped to `/t/<slug>/`, so the browser never sees a tournament
   * password and nothing secret ends up in a URL, local storage, or a response
   * body. The instance is unchanged; this is the same session Tabbycat would
   * create for itself after a login.
   */
  app.post("/api/instances/:id/tabbycat-session", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.signin");
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    if (instance.status !== "running") {
      throw conflict("Start this tournament before signing in to it.");
    }
    let signIn;
    try {
      signIn = await createTabbycatSignIn(instance);
    } catch (err) {
      throw new AppError(
        "conflict",
        err instanceof InstanceScriptError ? err.message : describeInstanceFailure(String(err)),
      );
    }
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "instance.tabbycat_sign_in",
      targetType: "instance",
      targetId: instance.id,
      ip: clientIp(c),
    });
    const maxAge = Math.max(60, Math.floor((signIn.expiresAt - Date.now()) / 1000));
    c.header(
      "Set-Cookie",
      serializeTournamentSessionCookie({
        name: signIn.cookieName,
        value: signIn.sessionKey,
        maxAgeSeconds: maxAge,
        secure: isSecureConnection(c.req.raw),
      }),
    );
    c.header("Cache-Control", "no-store");
    return c.json({
      url: tournamentUrlForSlug(instance.slug) ?? `/t/${instance.slug}/`,
      account: signIn.username,
      instance: instance.name,
      expiresAt: signIn.expiresAt,
    });
  });

  /**
   * Open Tabbycat: the sign-in hand-off as one browser navigation.
   *
   * The instance page posts a form here (in a new tab where the browser allows
   * it). Lintel creates the session, returns it as a cookie scoped to
   * `/t/<slug>`, and redirects straight to the tournament. The session key is
   * never placed in the URL or a response body, and a failure renders an error
   * page instead of quietly sending the browser back to the Lintel dashboard.
   */
  app.post("/api/instances/:id/tabbycat-open", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.signin");
    let instance: InstanceRow;
    try {
      instance = await ownedInstance(c, user.id, user.role === "admin");
    } catch (err) {
      return signInErrorPage(
        err instanceof AppError ? err.status : 404,
        err instanceof AppError ? err.message : "This tournament could not be found.",
      );
    }
    if (instance.status !== "running") {
      return signInErrorPage(
        409,
        `This tournament is ${instance.status}. Start it from the Hosting page, then try again.`,
      );
    }
    let signIn;
    try {
      signIn = await createTabbycatSignIn(instance);
    } catch (err) {
      return signInErrorPage(
        409,
        err instanceof InstanceScriptError ? err.message : describeInstanceFailure(String(err)),
      );
    }
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "instance.tabbycat_sign_in",
      targetType: "instance",
      targetId: instance.id,
      ip: clientIp(c),
    });
    // The tournament's own hostname is the canonical address. The hand-off
    // lands there; the cookie minted here stays on the primary site, so the
    // organiser signs in on the domain with their Tabbycat credentials.
    return buildTournamentSignInResponse(
      instance.slug,
      signIn,
      isSecureConnection(c.req.raw),
      tournamentUrlForSlug(instance.slug) ?? `/t/${instance.slug}/`,
    );
  });

  /**
   * Rotate the tournament administrator's password.
   *
   * The new password is generated inside the instance and discarded, never
   * returned: Lintel signs administrators in directly, so it does not need to
   * keep one. Rotating is still meaningful because Django invalidates existing
   * sessions when the password hash changes, which signs out anyone who was
   * already signed in to Tabbycat.
   */
  app.post("/api/instances/:id/reset-admin-password", async (c) => {
    const user = currentUser(c);
    // Recovery, not a paid feature: an owner locked out of their tournament can
    // still reset its administrator password without a subscription.
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    if (!["running", "stopped", "error"].includes(instance.status)) {
      throw conflict("Deploy this tournament before resetting its administrator password.");
    }
    let result;
    try {
      result = await rotateTabbycatAdminPassword(instance);
    } catch (err) {
      throw new AppError(
        "conflict",
        err instanceof InstanceScriptError ? err.message : describeInstanceFailure(String(err)),
      );
    }
    await updateInstance(instance.id, {
      admin_username: instance.slug,
      admin_password_enc: (await import("../lib/crypto")).encryptSecret(result.password!),
    });
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "instance.reset_admin_password",
      targetType: "instance",
      targetId: instance.id,
      ip: clientIp(c),
    });
    return c.json({
      account: result.username,
      signedOut: true,
      message:
        "The tournament administrator's password was replaced and anyone who was signed in to Tabbycat was signed out. Use \"Open Tabbycat\" in Lintel to get back in.",
    });
  });

  // Tabbycat credentials display. Username is always the tournament slug.
  app.get("/api/instances/:id/tabbycat-credentials", async (c) => {
    const user = currentUser(c);
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    if (!instance.admin_password_enc) {
      throw conflict("No stored Tabbycat credentials yet. Deploy or rebuild the tournament first.");
    }
    const { decryptSecret } = await import("../lib/crypto");
    const password = decryptSecret(instance.admin_password_enc);
    const base = tournamentUrlForSlug(instance.slug) ?? `${config.baseUrl}/t/${instance.slug}/`;
    const loginUrl = base.replace(/\/$/, "") + "/accounts/login/";
    return c.json({
      slug: instance.slug,
      username: instance.slug,
      password,
      loginUrl,
    });
  });

  app.post("/api/instances/:id/tabbycat-credentials/rotate", async (c) => {
    const user = currentUser(c);
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    if (!["running", "stopped", "error"].includes(instance.status)) {
      throw conflict("Deploy this tournament before rotating Tabbycat credentials.");
    }
    let result;
    try {
      result = await rotateTabbycatAdminPassword(instance);
    } catch (err) {
      throw new AppError(
        "conflict",
        err instanceof InstanceScriptError ? err.message : describeInstanceFailure(String(err)),
      );
    }
    const finalPassword = result.password!;
    await updateInstance(instance.id, {
      admin_username: instance.slug,
      admin_password_enc: (await import("../lib/crypto")).encryptSecret(finalPassword),
    });
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "instance.rotate_tabbycat_credentials",
      targetType: "instance",
      targetId: instance.id,
      ip: clientIp(c),
    });
    const base = tournamentUrlForSlug(instance.slug) ?? `${config.baseUrl}/t/${instance.slug}/`;
    const loginUrl = base.replace(/\/$/, "") + "/accounts/login/";
    return c.json({ username: instance.slug, password: finalPassword, loginUrl });
  });
}

export function parsePayload<T>(payload: string | null, fallback: T): T {
  return parseJson(payload, fallback);
}

/** A readable page for a browser that navigated here, not a JSON blob. */
function signInErrorPage(status: number, message: string): Response {
  const safe = message
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
  return new Response(
    `<!doctype html><html><body style="font-family:system-ui;background:#0b0f14;color:#e6edf3;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center;max-width:34rem;padding:1rem"><h1 style="font-size:20px">Could not open Tabbycat</h1><p style="opacity:.8">${safe}</p><p><a style="color:#f2a950" href="/hosting">Back to Lintel</a></p></div></body></html>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  );
}
