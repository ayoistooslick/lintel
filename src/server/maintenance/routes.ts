import { z } from "zod";
import type { Hono } from "hono";
import { mkdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { config } from "../config";
import { getDb, now } from "../db";
import { badRequest, conflict, forbidden, notFound } from "../lib/errors";
import { recordAudit } from "../lib/audit";
import { currentUser, parseBody } from "../lib/guards";
import { clientIp, type AppEnv } from "../http/app";
import { getInstance, type InstanceRow } from "../instances/service";
import { enqueueJob } from "../jobs/queue";
import { deleteBackupFile, getBackup, listBackups, toBackupDto, verifyDumpFile } from "./backups";
import { backupArchiveStream, backupDownloadUrl, materializeBackup } from "../storage/backups";
import { contentDisposition } from "../storage/local";
import { listMaintenanceTasks, toMaintenanceTaskDto } from "./tasks";
import { runInstanceDiagnostics } from "../diagnostics/health";
import { isVersionReady } from "../tabbycat/prepare";
import { toJobDto } from "../jobs/queue";
import type { ScheduleDto } from "../../shared/types";

function ownedInstance(c: { req: { param: (k: string) => string } }, userId: string, isAdmin: boolean): InstanceRow {
  const id = c.req.param("id");
  const instance = getInstance(id);
  if (!instance) throw notFound("Instance not found");
  if (instance.user_id !== userId && !isAdmin) throw forbidden("You do not have access to this instance");
  return instance;
}

function ownedBackup(c: { req: { param: (k: string) => string } }, userId: string, isAdmin: boolean) {
  const backup = getBackup(c.req.param("id"));
  if (!backup) throw notFound("Backup not found");
  if (backup.user_id !== userId && !isAdmin) throw forbidden("You do not have access to this backup");
  return backup;
}

const restoreSchema = z.object({
  confirm: z.string().trim().min(1, "Type the instance identifier to confirm"),
});

const updateSchema = z.object({
  targetVersion: z.string().trim().min(1),
  confirm: z.string().trim().min(1, "Type the instance identifier to confirm"),
});

export function registerMaintenanceRoutes(app: Hono<AppEnv>) {
  app.get("/api/instances/:id/backups", (c) => {
    const user = currentUser(c);
    const instance = ownedInstance(c, user.id, user.role === "admin");
    return c.json({ backups: listBackups(instance.id).map(toBackupDto) });
  });

  app.post("/api/instances/:id/backups", async (c) => {
    const user = currentUser(c);
    const instance = ownedInstance(c, user.id, user.role === "admin");
    const pending = getDb()
      .query("SELECT id FROM jobs WHERE instance_id = ? AND type = 'maintenance.backup' AND status IN ('queued','running')")
      .get(instance.id);
    if (pending) throw conflict("A backup is already queued or running for this instance");
    const job = enqueueJob({
      type: "maintenance.backup",
      ownerId: user.id,
      instanceId: instance.id,
      payload: { kind: "manual", label: "manual backup" },
      priority: 70,
    });
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "maintenance.backup",
      targetType: "instance",
      targetId: instance.id,
      ip: clientIp(c),
    });
    return c.json({ job: toJobDto(job) }, 201);
  });

  app.get("/api/backups/:id/download", async (c) => {
    const user = currentUser(c);
    const backup = ownedBackup(c, user.id, user.role === "admin");
    if (backup.status !== "available") throw notFound("Backup archive is not available");
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "maintenance.backup_download",
      targetType: "backup",
      targetId: backup.id,
      ip: clientIp(c),
    });
    const filename = contentDisposition(`lintel-${backup.instance_id}-${backup.id}.tar.gz`, "lintel-backup.tar.gz");
    // A remote store can hand out a short-lived direct link. The ownership check
    // above always runs first; the link is never given to a browser on its own.
    const signed = await backupDownloadUrl(backup, 300).catch(() => null);
    if (signed) {
      return new Response(null, { status: 302, headers: { Location: signed, "Cache-Control": "no-store" } });
    }
    const archive = await backupArchiveStream(backup);
    if (!archive) throw notFound("Backup archive is not available");
    return new Response(archive.stream, {
      headers: {
        "Content-Type": "application/gzip",
        "Content-Length": String(archive.size),
        "Content-Disposition": filename,
        "Cache-Control": "no-store",
      },
    });
  });

  app.post("/api/backups/:id/verify", async (c) => {
    const user = currentUser(c);
    const backup = ownedBackup(c, user.id, user.role === "admin");
    if (backup.status !== "available") throw notFound("Backup archive is not available");
    // Fetch the archive if it lives in the object store, extract the database
    // dump in a temp dir, and verify it by restoring it into a scratch database.
    const archive = await materializeBackup(backup);
    const dir = `${archive.path}.verify`;
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const extract = spawnSync("tar", ["-xzf", archive.path, "-C", dir], { encoding: "utf8" });
    if (extract.status !== 0) {
      rmSync(dir, { recursive: true, force: true });
      if (archive.temporary) rmSync(archive.path, { force: true });
      throw badRequest(`Could not extract the backup archive: ${extract.stderr?.slice(-300)}`);
    }
    try {
      const result = await verifyDumpFile(`${dir}/tabbycat.dump`);
      if (result.integrity !== "ok") throw badRequest(`Integrity check failed: ${result.integrity}`);
      getDb().query("UPDATE backups SET verified = 1 WHERE id = ?").run(backup.id);
      return c.json({ ok: true, integrity: result.integrity, tables: result.tables, checkedAt: now() });
    } finally {
      rmSync(dir, { recursive: true, force: true });
      if (archive.temporary) rmSync(archive.path, { force: true });
    }
  });

  app.post("/api/backups/:id/restore", async (c) => {
    const user = currentUser(c);
    const backup = ownedBackup(c, user.id, user.role === "admin");
    const body = parseBody(restoreSchema, await c.req.json().catch(() => ({})));
    const instance = getInstance(backup.instance_id);
    if (!instance) {
      throw notFound(
        "The tournament this backup belongs to no longer exists, so it cannot be restored here. You can still download the archive.",
      );
    }
    if (body.confirm !== instance.slug) {
      throw badRequest(`Type the instance identifier "${instance.slug}" to confirm the restore`);
    }
    const pending = getDb()
      .query("SELECT id FROM jobs WHERE instance_id = ? AND status IN ('queued','running')")
      .get(instance.id);
    if (pending) throw conflict("Another operation is in progress for this instance");
    const job = enqueueJob({
      type: "maintenance.restore",
      ownerId: user.id,
      instanceId: instance.id,
      payload: { backupId: backup.id, confirm: body.confirm },
      priority: 20,
    });
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "maintenance.restore",
      targetType: "backup",
      targetId: backup.id,
      ip: clientIp(c),
      meta: { instance: instance.slug },
    });
    return c.json({ job: toJobDto(job) }, 201);
  });

  app.delete("/api/backups/:id", async (c) => {
    const user = currentUser(c);
    const backup = ownedBackup(c, user.id, user.role === "admin");
    const running = getDb()
      .query("SELECT id FROM jobs WHERE instance_id = ? AND type = 'maintenance.restore' AND status IN ('queued','running')")
      .get(backup.instance_id);
    if (running) throw conflict("A restore is in progress; the backup cannot be deleted now");
    await deleteBackupFile(backup.id);
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "maintenance.backup_delete",
      targetType: "backup",
      targetId: backup.id,
    });
    return c.json({ ok: true });
  });

  app.get("/api/instances/:id/tasks", (c) => {
    const user = currentUser(c);
    const instance = ownedInstance(c, user.id, user.role === "admin");
    return c.json({ tasks: listMaintenanceTasks(instance.id, 100).map(toMaintenanceTaskDto) });
  });

  app.post("/api/instances/:id/health-check", async (c) => {
    const user = currentUser(c);
    const instance = ownedInstance(c, user.id, user.role === "admin");
    // Without this guard, repeated clicks queue a health check each time.
    const pending = getDb()
      .query(
        "SELECT id FROM jobs WHERE instance_id = ? AND type = 'maintenance.health_check' AND status IN ('queued','running')",
      )
      .get(instance.id);
    if (pending) throw conflict("A health check is already running for this tournament.");
    const job = enqueueJob({
      type: "maintenance.health_check",
      ownerId: user.id,
      instanceId: instance.id,
      payload: {},
      priority: 30,
    });
    return c.json({ job: toJobDto(job) }, 201);
  });

  /**
   * Read-only diagnostics for the Maintenance page. Nothing is restarted and no
   * record is changed, so pressing this repeatedly is always safe.
   */
  app.get("/api/instances/:id/diagnostics", async (c) => {
    const user = currentUser(c);
    const instance = ownedInstance(c, user.id, user.role === "admin");
    return c.json({ report: await runInstanceDiagnostics(instance) });
  });

  /** Run the same read-only diagnostics and record the result on the tournament. */
  app.post("/api/instances/:id/diagnostics", async (c) => {
    const user = currentUser(c);
    const instance = ownedInstance(c, user.id, user.role === "admin");
    const report = await runInstanceDiagnostics(instance);
    const healthStatus =
      report.status === "ok"
        ? "healthy"
        : report.status === "attention"
          ? "degraded"
          : report.status === "failing"
            ? "unhealthy"
            : "unknown";
    getDb()
      .query("UPDATE instances SET health_status = ?, health_message = ?, health_checked_at = ?, updated_at = ? WHERE id = ?")
      .run(healthStatus, report.summary, now(), now(), instance.id);
    return c.json({ report });
  });

  app.get("/api/instances/:id/updates", async (c) => {
    const user = currentUser(c);
    const instance = ownedInstance(c, user.id, user.role === "admin");
    return c.json({
      currentVersion: instance.tabbycat_version,
      versions: await Promise.all(
        config.tabbycatVersions.map(async (tag) => ({ tag, cached: await isVersionReady(tag) })),
      ),
    });
  });

  app.post("/api/instances/:id/update", async (c) => {
    const user = currentUser(c);
    const instance = ownedInstance(c, user.id, user.role === "admin");
    const body = parseBody(updateSchema, await c.req.json().catch(() => ({})));
    if (body.confirm !== instance.slug) {
      throw badRequest(`Type the instance identifier "${instance.slug}" to confirm the update`);
    }
    if (!config.tabbycatVersions.includes(body.targetVersion)) {
      throw badRequest(`Version ${body.targetVersion} is not available`);
    }
    if (body.targetVersion === instance.tabbycat_version) {
      throw badRequest("The instance already runs this version");
    }
    if (instance.status !== "running") throw conflict("The instance must be running to update");
    const pending = getDb()
      .query("SELECT id FROM jobs WHERE instance_id = ? AND status IN ('queued','running')")
      .get(instance.id);
    if (pending) throw conflict("Another operation is in progress for this instance");
    const job = enqueueJob({
      type: "maintenance.update",
      ownerId: user.id,
      instanceId: instance.id,
      payload: { targetVersion: body.targetVersion },
      priority: 25,
    });
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "maintenance.update",
      targetType: "instance",
      targetId: instance.id,
      ip: clientIp(c),
      meta: { from: instance.tabbycat_version, to: body.targetVersion },
    });
    return c.json({ job: toJobDto(job) }, 201);
  });

  app.get("/api/instances/:id/schedules", (c) => {
    const user = currentUser(c);
    const instance = ownedInstance(c, user.id, user.role === "admin");
    const rows = getDb()
      .query("SELECT * FROM schedules WHERE instance_id = ? ORDER BY kind")
      .all(instance.id) as {
      id: string;
      instance_id: string | null;
      kind: "health_check" | "backup";
      enabled: number;
      interval_minutes: number;
      next_run_at: number;
      last_run_at: number | null;
    }[];
    const schedules: ScheduleDto[] = rows.map((r) => ({
      id: r.id,
      instanceId: r.instance_id,
      kind: r.kind,
      enabled: r.enabled === 1,
      intervalMinutes: r.interval_minutes,
      nextRunAt: r.next_run_at,
      lastRunAt: r.last_run_at,
    }));
    return c.json({ schedules });
  });

  app.patch("/api/schedules/:id", async (c) => {
    const user = currentUser(c);
    const id = c.req.param("id");
    const row = getDb().query("SELECT * FROM schedules WHERE id = ?").get(id) as
      | { id: string; instance_id: string | null }
      | undefined;
    if (!row || !row.instance_id) throw notFound("Schedule not found");
    const instance = getInstance(row.instance_id);
    if (!instance || (instance.user_id !== user.id && user.role !== "admin")) throw forbidden();
    const body = parseBody(z.object({ enabled: z.boolean() }), await c.req.json().catch(() => ({})));
    getDb()
      .query("UPDATE schedules SET enabled = ?, next_run_at = ? WHERE id = ?")
      .run(body.enabled ? 1 : 0, now() + 60_000, id);
    return c.json({ ok: true });
  });
}
