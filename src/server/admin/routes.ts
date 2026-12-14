import { z } from "zod";
import type { Hono } from "hono";
import { statfsSync } from "node:fs";
import { config } from "../config";
import { getDb, now, parseJson } from "../db";
import crypto from "node:crypto";
import { forbidden, notFound } from "../lib/errors";
import { recordAudit } from "../lib/audit";
import { requireAdmin, parseBody } from "../lib/guards";
import { clientIp, type AppEnv } from "../http/app";
import { listAllInstances, toInstanceDto } from "../instances/service";
import { checkPrerequisites } from "../tabbycat/prereqs";
import { isVersionReady } from "../tabbycat/prepare";
import { toJobDto, type JobRow } from "../jobs/queue";
import type { AuditEventDto, SystemStatusDto } from "../../shared/types";

export function registerAdminRoutes(app: Hono<AppEnv>) {
  app.get("/api/admin/overview", async (c) => {
    requireAdmin(c);
    const db = getDb();
    const [instanceStatuses, jobStatuses, failedJobs, recentAudit, userCount, unhealthy] = await Promise.all([
      db.all<{ status: string; c: number }>(
        "SELECT status, COUNT(*) AS c FROM instances WHERE deleted_at IS NULL GROUP BY status",
      ),
      db.all<{ status: string; c: number }>("SELECT status, COUNT(*) AS c FROM jobs GROUP BY status"),
      db.all<JobRow>("SELECT * FROM jobs WHERE status = 'failed' ORDER BY finished_at DESC LIMIT 10"),
      db.all<AuditEventDto & { meta: string }>("SELECT * FROM audit_events ORDER BY id DESC LIMIT 20"),
      db.get<{ c: number }>("SELECT COUNT(*) AS c FROM users"),
      db.all<{ id: string; slug: string; health_status: string; health_message: string }>(
        "SELECT id, slug, health_status, health_message FROM instances WHERE deleted_at IS NULL AND health_status != 'healthy' AND status = 'running'",
      ),
    ]);

    return c.json({
      counts: {
        users: Number(userCount?.c ?? 0),
        instances: instanceStatuses.reduce((acc, r) => acc + Number(r.c), 0),
        instancesByStatus: Object.fromEntries(instanceStatuses.map((r) => [r.status, Number(r.c)])),
        jobsByStatus: Object.fromEntries(jobStatuses.map((r) => [r.status, Number(r.c)])),
      },
      failedJobs: failedJobs.map(toJobDto),
      unhealthyInstances: unhealthy,
      recentAudit: recentAudit.map((e) => ({ ...e, meta: parseJson(e.meta, {}) })),
    });
  });

  app.get("/api/admin/instances", async (c) => {
    requireAdmin(c);
    const rows = await listAllInstances(500);
    const owners = new Map(
      (
        await getDb().all<{ id: string; email: string }>("SELECT id, email FROM users")
      ).map((u) => [u.id, u.email]),
    );
    return c.json({
      instances: rows.map((r) => ({ ...toInstanceDto(r), userEmail: owners.get(r.user_id) ?? "unknown" })),
    });
  });

  app.get("/api/admin/users", async (c) => {
    requireAdmin(c);
    const rows = await getDb().all<{
      id: string;
      email: string;
      name: string;
      role: string;
      disabled: number;
      created_at: number;
    }>("SELECT id, email, name, role, disabled, created_at FROM users ORDER BY created_at DESC LIMIT 500");
    return c.json({
      users: rows.map((u) => ({
        id: u.id,
        email: u.email,
        name: u.name,
        role: u.role,
        disabled: Number(u.disabled) === 1,
        createdAt: u.created_at,
      })),
    });
  });

  app.patch("/api/admin/users/:id", async (c) => {
    const admin = requireAdmin(c);
    const targetId = c.req.param("id");
    const body = parseBody(
      z.object({
        role: z.enum(["user", "admin"]).optional(),
        disabled: z.boolean().optional(),
      }),
      await c.req.json().catch(() => ({})),
    );
    const target = await getDb().get<{ id: string; email: string; role: string; disabled: number }>(
      "SELECT * FROM users WHERE id = ?",
      targetId,
    );
    if (!target) throw notFound("User not found");

    // Guards against self-elevation/self-lockout: roles only change through
    // this endpoint, and an administrator cannot remove their own access.
    if (target.id === admin.id) {
      if (body.role && body.role !== "admin") throw forbidden("You cannot remove your own administrator role");
      if (body.disabled === true) throw forbidden("You cannot disable your own account");
    }
    if (body.role) {
      await getDb().run("UPDATE users SET role = ?, updated_at = ? WHERE id = ?", body.role, Date.now(), targetId);
    }
    if (body.disabled !== undefined) {
      await getDb().run(
        "UPDATE users SET disabled = ?, updated_at = ? WHERE id = ?",
        body.disabled ? 1 : 0,
        Date.now(),
        targetId,
      );
      if (body.disabled) {
        await getDb().run("DELETE FROM sessions WHERE user_id = ?", targetId);
      }
    }
    recordAudit({
      actorId: admin.id,
      actorEmail: admin.email,
      action: "admin.update_user",
      targetType: "user",
      targetId,
      ip: clientIp(c),
      meta: body as Record<string, unknown>,
    });
    return c.json({ ok: true });
  });

  app.get("/api/admin/audit", async (c) => {
    requireAdmin(c);
    const limit = Math.min(Number(c.req.query("limit") ?? 100), 500);
    const action = c.req.query("action");
    const rows = action
      ? await getDb().all<AuditEventDto & { meta: string }>(
          "SELECT * FROM audit_events WHERE action LIKE ? ORDER BY id DESC LIMIT ?",
          `${action}%`,
          limit,
        )
      : await getDb().all<AuditEventDto & { meta: string }>(
          "SELECT * FROM audit_events ORDER BY id DESC LIMIT ?",
          limit,
        );
    return c.json({ events: rows.map((e) => ({ ...e, meta: parseJson(e.meta, {}) })) });
  });

  app.get("/api/admin/jobs", async (c) => {
    requireAdmin(c);
    const status = c.req.query("status");
    const limit = Math.min(Number(c.req.query("limit") ?? 100), 500);
    const rows = status
      ? await getDb().all<JobRow>("SELECT * FROM jobs WHERE status = ? ORDER BY created_at DESC LIMIT ?", status, limit)
      : await getDb().all<JobRow>("SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?", limit);
    return c.json({ jobs: rows.map(toJobDto) });
  });

  app.get("/api/admin/system", async (c) => {
    requireAdmin(c);
    const db = getDb();
    let diskFree: number | null = null;
    try {
      const stats = statfsSync(config.dataDir);
      diskFree = Number(stats.bavail) * Number(stats.bsize);
    } catch {
      diskFree = null;
    }
    const hostOk = await import("../tabbycat/postgres").then((m) => m.isPostgresAvailableForHosting());
    const [users, instances, runningInstances, jobs] = await Promise.all([
      db.get<{ c: number }>("SELECT COUNT(*) AS c FROM users"),
      db.get<{ c: number }>("SELECT COUNT(*) AS c FROM instances WHERE deleted_at IS NULL"),
      db.get<{ c: number }>("SELECT COUNT(*) AS c FROM instances WHERE status = 'running' AND deleted_at IS NULL"),
      db.get<{ c: number }>("SELECT COUNT(*) AS c FROM jobs"),
    ]);
    const payload: SystemStatusDto = {
      prerequisites: await checkPrerequisites(true),
      versions: await Promise.all(
        config.tabbycatVersions.map(async (tag) => ({ tag, cached: await isVersionReady(tag) })),
      ),
      counts: {
        users: Number(users?.c ?? 0),
        instances: Number(instances?.c ?? 0),
        runningInstances: Number(runningInstances?.c ?? 0),
        jobs: Number(jobs?.c ?? 0),
      },
      dataDir: config.dataDir,
      diskFreeBytes: diskFree,
      hostingAvailable: hostOk,
    };
    return c.json(payload);
  });

  app.post("/api/admin/invitations", async (c) => {
    const admin = requireAdmin(c);
    const body = await c.req.json().catch(() => ({}));
    const email = String(body?.email ?? "").trim().toLowerCase();
    const days = Number(body?.complimentaryDays ?? body?.days ?? 0);
    const reason = String(body?.reason ?? "sibling testing").trim();
    if (!email) throw (await import("../lib/errors")).validationFailed("email is required");
    const rawToken = crypto.randomUUID() + crypto.randomUUID();
    const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
    const ts = now();
    const expiresAt = ts + 7 * 24 * 60 * 60 * 1000;
    const id = (await import("../lib/ids")).newId("inv");
    await getDb().run(
      `INSERT INTO invitations (id, email, token_hash, created_by, created_at, expires_at, complimentary_days, complimentary_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      email,
      tokenHash,
      admin.id,
      ts,
      expiresAt,
      Number.isFinite(days) && days > 0 ? days : 0,
      reason,
    );
    const link = `${config.baseUrl}/auth?invite=${rawToken}`;
    recordAudit({ actorId: admin.id, actorEmail: admin.email, action: "admin.invitation.create", targetType: "invitation", targetId: id, ip: clientIp(c), meta: { email, days } });
    return c.json({ id, email, expiresAt, link });
  });

  app.get("/api/admin/invitations", async (c) => {
    requireAdmin(c);
    const rows = await getDb().all<any>("SELECT id, email, created_at, expires_at, used_at, used_by_user_id, complimentary_days, complimentary_reason FROM invitations ORDER BY created_at DESC");
    return c.json({ invitations: rows });
  });
}
