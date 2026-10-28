import { z } from "zod";
import type { Hono } from "hono";
import { statfsSync } from "node:fs";
import { config } from "../config";
import { getDb, parseJson } from "../db";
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
    const instanceStatuses = db
      .query("SELECT status, COUNT(*) AS c FROM instances WHERE deleted_at IS NULL GROUP BY status")
      .all() as { status: string; c: number }[];
    const jobStatuses = db
      .query("SELECT status, COUNT(*) AS c FROM jobs GROUP BY status")
      .all() as { status: string; c: number }[];
    const failedJobs = db
      .query("SELECT * FROM jobs WHERE status = 'failed' ORDER BY finished_at DESC LIMIT 10")
      .all() as JobRow[];
    const recentAudit = db
      .query("SELECT * FROM audit_events ORDER BY id DESC LIMIT 20")
      .all() as (AuditEventDto & { meta: string })[];
    const users = (db.query("SELECT COUNT(*) AS c FROM users").get() as { c: number }).c;
    const unhealthy = db
      .query("SELECT id, slug, health_status, health_message FROM instances WHERE deleted_at IS NULL AND health_status != 'healthy' AND status = 'running'")
      .all() as { id: string; slug: string; health_status: string; health_message: string }[];

    return c.json({
      counts: {
        users,
        instances: instanceStatuses.reduce((acc, r) => acc + r.c, 0),
        instancesByStatus: Object.fromEntries(instanceStatuses.map((r) => [r.status, r.c])),
        jobsByStatus: Object.fromEntries(jobStatuses.map((r) => [r.status, r.c])),
      },
      failedJobs: failedJobs.map(toJobDto),
      unhealthyInstances: unhealthy,
      recentAudit: recentAudit.map((e) => ({ ...e, meta: parseJson(e.meta, {}) })),
    });
  });

  app.get("/api/admin/instances", (c) => {
    requireAdmin(c);
    const rows = listAllInstances(500);
    const owners = new Map(
      (getDb().query("SELECT id, email FROM users").all() as { id: string; email: string }[]).map((u) => [u.id, u.email]),
    );
    return c.json({
      instances: rows.map((r) => ({ ...toInstanceDto(r), userEmail: owners.get(r.user_id) ?? "unknown" })),
    });
  });

  app.get("/api/admin/users", (c) => {
    requireAdmin(c);
    const rows = getDb()
      .query("SELECT id, email, name, role, disabled, created_at FROM users ORDER BY created_at DESC LIMIT 500")
      .all() as {
      id: string;
      email: string;
      name: string;
      role: string;
      disabled: number;
      created_at: number;
    }[];
    return c.json({
      users: rows.map((u) => ({
        id: u.id,
        email: u.email,
        name: u.name,
        role: u.role,
        disabled: u.disabled === 1,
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
    const target = getDb().query("SELECT * FROM users WHERE id = ?").get(targetId) as
      | { id: string; email: string; role: string; disabled: number }
      | undefined;
    if (!target) throw notFound("User not found");

    // Guards against self-elevation/self-lockout: roles only change through
    // this endpoint, and an administrator cannot remove their own access.
    if (target.id === admin.id) {
      if (body.role && body.role !== "admin") throw forbidden("You cannot remove your own administrator role");
      if (body.disabled === true) throw forbidden("You cannot disable your own account");
    }
    if (body.role) {
      getDb().query("UPDATE users SET role = ?, updated_at = ? WHERE id = ?").run(body.role, Date.now(), targetId);
    }
    if (body.disabled !== undefined) {
      getDb().query("UPDATE users SET disabled = ?, updated_at = ? WHERE id = ?").run(
        body.disabled ? 1 : 0,
        Date.now(),
        targetId,
      );
      if (body.disabled) {
        getDb().query("DELETE FROM sessions WHERE user_id = ?").run(targetId);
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

  app.get("/api/admin/audit", (c) => {
    requireAdmin(c);
    const limit = Math.min(Number(c.req.query("limit") ?? 100), 500);
    const action = c.req.query("action");
    const rows = (
      action
        ? getDb().query("SELECT * FROM audit_events WHERE action LIKE ? ORDER BY id DESC LIMIT ?").all(`${action}%`, limit)
        : getDb().query("SELECT * FROM audit_events ORDER BY id DESC LIMIT ?").all(limit)
    ) as (AuditEventDto & { meta: string })[];
    return c.json({ events: rows.map((e) => ({ ...e, meta: parseJson(e.meta, {}) })) });
  });

  app.get("/api/admin/jobs", (c) => {
    requireAdmin(c);
    const status = c.req.query("status");
    const limit = Math.min(Number(c.req.query("limit") ?? 100), 500);
    const rows = (
      status
        ? getDb().query("SELECT * FROM jobs WHERE status = ? ORDER BY created_at DESC LIMIT ?").all(status, limit)
        : getDb().query("SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?").all(limit)
    ) as JobRow[];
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
    const payload: SystemStatusDto = {
      prerequisites: await checkPrerequisites(true),
      versions: await Promise.all(
        config.tabbycatVersions.map(async (tag) => ({ tag, cached: await isVersionReady(tag) })),
      ),
      counts: {
        users: (db.query("SELECT COUNT(*) AS c FROM users").get() as { c: number }).c,
        instances: (db.query("SELECT COUNT(*) AS c FROM instances WHERE deleted_at IS NULL").get() as { c: number }).c,
        runningInstances: (
          db.query("SELECT COUNT(*) AS c FROM instances WHERE status = 'running' AND deleted_at IS NULL").get() as {
            c: number;
          }
        ).c,
        jobs: (db.query("SELECT COUNT(*) AS c FROM jobs").get() as { c: number }).c,
      },
      dataDir: config.dataDir,
      diskFreeBytes: diskFree,
      hostingAvailable: hostOk,
    };
    return c.json(payload);
  });
}

