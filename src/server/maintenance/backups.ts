import path from "node:path";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { config } from "../config";
import { getDb, json, now } from "../db";
import { newId } from "../lib/ids";
import { notFound } from "../lib/errors";
import { getInstance, updateInstance } from "../instances/service";
import { instancePaths } from "../tabbycat/runtime";
import {
  databaseExists,
  dumpDatabase,
  ensurePostgresReady,
  instanceDbName,
  restoreDatabaseDump,
  tableCounts,
  verifyDumpAgainstSource,
} from "../tabbycat/postgres";
import { runCommandOrThrow } from "../tabbycat/exec";
import type { Emit } from "../tabbycat/prepare";
import type { BackupVerification } from "../../shared/types";
import { deleteBackupObject, materializeBackup, publishBackupArchive } from "../storage/backups";
import { getObjectStore } from "../storage";
import { replaceInstanceMediaFromDirectory, snapshotInstanceMedia } from "../storage/media";

export interface BackupRow {
  id: string;
  instance_id: string;
  user_id: string;
  job_id: string | null;
  label: string;
  kind: "manual" | "scheduled" | "pre-update" | "pre-restore";
  status: "creating" | "available" | "failed" | "deleted";
  path: string | null;
  size_bytes: number;
  sha256: string | null;
  verified: number;
  verification_report: string | null;
  tabbycat_version: string | null;
  created_at: number;
  deleted_at: number | null;
  storage_key: string | null;
  storage_driver: string | null;
}

export function backupDir(instanceId: string): string {
  return path.join(config.backupsDir, instanceId);
}

export async function getBackup(id: string): Promise<BackupRow | null> {
  return getDb().get<BackupRow>("SELECT * FROM backups WHERE id = ? AND deleted_at IS NULL", id);
}

export async function listBackups(instanceId: string): Promise<BackupRow[]> {
  return getDb().all<BackupRow>(
    "SELECT * FROM backups WHERE instance_id = ? AND deleted_at IS NULL ORDER BY created_at DESC",
    instanceId,
  );
}

async function insertBackupRow(input: {
  instanceId: string;
  userId: string;
  jobId?: string | null;
  label: string;
  kind: BackupRow["kind"];
  version: string;
}): Promise<BackupRow> {
  const id = newId("bkp");
  await getDb().run(
    `INSERT INTO backups (id, instance_id, user_id, job_id, label, kind, status, path, size_bytes,
      sha256, verified, verification_report, tabbycat_version, created_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, 'creating', NULL, 0, NULL, 0, NULL, ?, ?, NULL)`,
    id,
    input.instanceId,
    input.userId,
    input.jobId ?? null,
    input.label,
    input.kind,
    input.version,
    now(),
  );
  return (await getBackup(id))!;
}

function sha256File(file: string): string {
  const buf = readFileSync(file);
  return createHash("sha256").update(buf).digest("hex");
}

/** Verify a pg_dump archive by restoring it into a scratch database. */
export async function verifyDumpFile(
  dumpPath: string,
  sourceCounts: Record<string, number> = {},
): Promise<{ integrity: string; tables: Record<string, number> }> {
  return verifyDumpAgainstSource(dumpPath, sourceCounts);
}


/**
 * Create a verified backup: a `pg_dump -Fc` snapshot of the instance database
 * (consistent while the app is running), a media archive, and a metadata
 * manifest, packed into one gzip tarball with a recorded SHA-256. The dump is
 * verified by restoring it into a scratch database and comparing row counts.
 */
export async function createBackup(
  instanceId: string,
  userId: string,
  kind: BackupRow["kind"],
  emit: Emit,
  label = "",
): Promise<BackupRow> {
  const instance = await getInstance(instanceId);
  if (!instance) throw new Error("Instance record not found");
  const paths = instancePaths(instance);
  const dbName = instanceDbName(instance);
  await ensurePostgresReady();
  if (!(await databaseExists(dbName))) {
    throw new Error("Instance database does not exist; nothing to back up");
  }

  const backup = await insertBackupRow({ instanceId, userId, label, kind, version: instance.tabbycat_version });
  const dir = backupDir(instanceId);
  mkdirSync(dir, { recursive: true });
  const staging = path.join(dir, `${backup.id}.staging`);
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });

  try {
    emit("Dumping the database (pg_dump)", { step: "backup" });
    const snapshotPath = path.join(staging, "tabbycat.dump");
    await dumpDatabase(dbName, snapshotPath);

    emit("Collecting tournament media from durable storage", { step: "backup" });
    const mediaSnapshotDir = path.join(staging, "media");
    const mediaFiles = await snapshotInstanceMedia(instanceId, paths.media, mediaSnapshotDir);
    await runCommandOrThrow(
      "tar",
      ["-czf", path.join(staging, "media.tar.gz"), "-C", staging, "media"],
      { timeoutMs: 300_000 },
    );

    emit("Verifying the snapshot", { step: "verify" });
    const sourceCounts = await tableCounts(dbName);
    const snapshot = await verifyDumpAgainstSource(snapshotPath, sourceCounts);
    if (snapshot.integrity !== "ok") {
      throw new Error(`Snapshot failed verification: ${snapshot.integrity}`);
    }
    const verification: BackupVerification = {
      integrityCheck: snapshot.integrity,
      tables: snapshot.tables,
      mediaFiles,
      verifiedAt: now(),
    };

    const meta = {
      instanceId,
      instanceSlug: instance.slug,
      tabbycatVersion: instance.tabbycat_version,
      createdAt: now(),
      database: "tabbycat.dump",
      media: "media.tar.gz",
      verification,
    };
    writeFileSync(path.join(staging, "backup-meta.json"), JSON.stringify(meta, null, 2));

    const finalPath = path.join(dir, `${backup.id}.tar.gz`);
    emit("Packing the backup archive", { step: "backup" });
    rmSync(finalPath, { force: true });
    await runCommandOrThrow("tar", ["-czf", finalPath, "-C", staging, "."], { timeoutMs: 300_000 });
    rmSync(staging, { recursive: true, force: true });

    const size = statSync(finalPath).size;
    const sha = sha256File(finalPath);
    emit("Publishing the backup archive to storage", { step: "backup" });
    const published = await publishBackupArchive({ instanceId, backupId: backup.id, filePath: finalPath });
    if (published.sha256 !== sha) {
      throw new Error("The archive checksum changed while it was uploaded; refusing to record it as verified");
    }
    // With a remote store the local archive is only a build artefact: keeping it
    // would fill a host that loses its disk on restart anyway.
    const remote = published.driver !== "local";
    if (remote) rmSync(finalPath, { force: true });
    await getDb().run(
      `UPDATE backups SET status='available', path=?, storage_key=?, storage_driver=?, size_bytes=?,
        sha256=?, verified=1, verification_report=? WHERE id=?`,
      remote ? null : finalPath,
      published.key,
      published.driver,
      size,
      published.sha256,
      json(verification),
      backup.id,
    );
    emit(
      `Backup verified and stored (${(size / (1024 * 1024)).toFixed(2)} MB, sha256 ${sha.slice(0, 12)}…) in ${published.driver}`,
      { step: "verify" },
    );
    return (await getBackup(backup.id))!;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await getDb().run("UPDATE backups SET status='failed' WHERE id=?", backup.id);
    emit(`Backup failed: ${message}`, { level: "error", step: "backup" });
    throw err;
  }
}

export interface RestoreResult {
  backupId: string;
  restoredTables: Record<string, number>;
  mediaFiles: number;
}

/**
 * Restore a backup onto its instance. The instance is stopped first; the
 * current database and media are kept aside as a pre-restore safety copy and
 * reinstated if the restored instance does not come back healthy.
 */
export async function restoreBackup(
  backupId: string,
  confirmationPhrase: string,
  emit: Emit,
): Promise<RestoreResult> {
  const backup = await getBackup(backupId);
  if (!backup) throw notFound("Backup not found");
  if (backup.status !== "available" || (!backup.storage_key && (!backup.path || !existsSync(backup.path)))) {
    throw new Error("Backup archive is not available");
  }
  const instance = await getInstance(backup.instance_id);
  if (!instance) throw new Error("Instance record not found");
  if (confirmationPhrase !== instance.slug) {
    throw new Error(`Confirmation phrase did not match; type the instance identifier "${instance.slug}" to confirm`);
  }
  const paths = instancePaths(instance);
  const dbName = instanceDbName(instance);

  emit("Fetching the backup archive", { step: "verify" });
  const archive = await materializeBackup(backup);
  const sha = sha256File(archive.path);
  if (backup.sha256 && sha !== backup.sha256) {
    if (archive.temporary) rmSync(archive.path, { force: true });
    throw new Error("Backup archive checksum mismatch; the file may be corrupted");
  }

  emit("Stopping the instance", { step: "restore" });
  const { stopInstanceProcess, startInstanceProcess, waitForHealthy } = await import("../tabbycat/runtime");
  await stopInstanceProcess(instance);

  const restoreId = newId("rs");
  const staging = path.join(backupDir(instance.id), `${restoreId}.staging`);
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });

  // Preserve the database and media independently. Remote media is first
  // copied into the restore staging area so a failed restore can repopulate
  // the exact previous objects before the tournament is restarted.
  const safetyDb = path.join(paths.data, `pre-restore-${Date.now()}.dump`);
  const remoteMedia = getObjectStore().driver === "s3";
  const safetyMedia = remoteMedia
    ? path.join(staging, "safety-media")
    : `${paths.media}.pre-restore-${Date.now()}`;
  let safetyTaken = false;
  let safetyMediaTaken = false;
  try {
    await ensurePostgresReady();
    if (await databaseExists(dbName)) {
      emit("Preserving the current database as a pre-restore copy", { step: "restore" });
      await dumpDatabase(dbName, safetyDb);
      safetyTaken = true;
    }
    if (remoteMedia) {
      emit("Preserving current tournament media in object storage", { step: "restore" });
      await snapshotInstanceMedia(instance.id, paths.media, safetyMedia);
      safetyMediaTaken = true;
    }

    emit("Extracting the backup archive", { step: "restore" });
    await runCommandOrThrow("tar", ["-xzf", archive.path, "-C", staging], { timeoutMs: 300_000 });

    const snapshotPath = path.join(staging, "tabbycat.dump");
    if (!existsSync(snapshotPath)) throw new Error("Archive does not contain a database snapshot");
    const check = await verifyDumpFile(snapshotPath);
    if (check.integrity !== "ok") throw new Error(`Restored database failed integrity check: ${check.integrity}`);

    const mediaArchive = path.join(staging, "media.tar.gz");
    const extractedMediaRoot = path.join(staging, "media-restore");
    mkdirSync(extractedMediaRoot, { recursive: true });
    if (existsSync(mediaArchive) && statSync(mediaArchive).size > 0) {
      await runCommandOrThrow("tar", ["-xzf", mediaArchive, "-C", extractedMediaRoot], { timeoutMs: 300_000 });
    }
    const restoredMediaDir = path.join(extractedMediaRoot, "media");
    mkdirSync(restoredMediaDir, { recursive: true });

    emit("Replacing the live database and media", { step: "restore" });
    await restoreDatabaseDump(dbName, snapshotPath);
    if (remoteMedia) {
      await replaceInstanceMediaFromDirectory(instance.id, restoredMediaDir);
      // Do not let the pre-existing local cache be re-migrated over a newly
      // restored remote snapshot when the process starts.
      rmSync(paths.media, { recursive: true, force: true });
      mkdirSync(paths.media, { recursive: true });
    } else {
      if (existsSync(paths.media)) renameSync(paths.media, safetyMedia);
      safetyMediaTaken = existsSync(safetyMedia);
      rmSync(paths.media, { recursive: true, force: true });
      renameSync(restoredMediaDir, paths.media);
    }

    emit("Restarting the instance", { step: "restore" });
    const pid = await startInstanceProcess({ ...instance, pid: null });
    const probe = await waitForHealthy({ ...instance, pid }, 60_000);
    if (!probe.ok) {
      throw new Error(`Instance unhealthy after restore: ${probe.message}`);
    }
    await updateInstance(instance.id, {
      status: "running",
      pid,
      health_status: "healthy",
      health_message: probe.message,
      health_checked_at: now(),
      last_error: null,
    });

    rmSync(staging, { recursive: true, force: true });
    rmSync(safetyDb, { force: true });
    if (!remoteMedia && safetyMediaTaken) rmSync(safetyMedia, { recursive: true, force: true });
    if (archive.temporary) rmSync(archive.path, { force: true });
    emit("Restore complete and instance is healthy", { step: "restore" });
    const restoredTables = await tableCounts(dbName).catch(() => check.tables);
    return { backupId, restoredTables, mediaFiles: backupVerificationMediaFiles(backup) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    emit(`Restore failed: ${message}`, { level: "error", step: "restore" });
    emit("Reinstating the pre-restore state", { step: "rollback" });
    try {
      if (safetyTaken && existsSync(safetyDb)) {
        await restoreDatabaseDump(dbName, safetyDb);
        rmSync(safetyDb, { force: true });
      }
      if (remoteMedia && safetyMediaTaken) {
        await replaceInstanceMediaFromDirectory(instance.id, safetyMedia);
        rmSync(paths.media, { recursive: true, force: true });
        mkdirSync(paths.media, { recursive: true });
      } else if (!remoteMedia && safetyMediaTaken && existsSync(safetyMedia)) {
        rmSync(paths.media, { recursive: true, force: true });
        renameSync(safetyMedia, paths.media);
      }
      const pid = await startInstanceProcess({ ...instance, pid: null });
      const probe = await waitForHealthy({ ...instance, pid }, 45_000);
      await updateInstance(instance.id, {
        status: probe.ok ? "running" : "error",
        pid,
        health_status: probe.ok ? "healthy" : "unhealthy",
        health_message: probe.ok ? "Restored previous state after failed restore" : probe.message,
        health_checked_at: now(),
        last_error: `Restore failed: ${message}`,
      });
      emit(probe.ok ? "Pre-restore state reinstated" : `Could not reinstate pre-restore state: ${probe.message}`, {
        level: probe.ok ? "info" : "error",
        step: "rollback",
      });
    } catch (rollbackErr) {
      const rollbackMessage = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
      emit(`Rollback failed: ${rollbackMessage}`, { level: "error", step: "rollback" });
    }
    rmSync(staging, { recursive: true, force: true });
    if (!remoteMedia && safetyMediaTaken) rmSync(safetyMedia, { recursive: true, force: true });
    if (archive.temporary) rmSync(archive.path, { force: true });
    throw err;
  }
}

function backupVerificationMediaFiles(backup: BackupRow): number {
  try {
    const report = JSON.parse(backup.verification_report ?? "{}") as BackupVerification;
    return report.mediaFiles ?? 0;
  } catch {
    return 0;
  }
}

export async function deleteBackupFile(backupId: string): Promise<void> {
  const backup = await getBackup(backupId);
  if (!backup) return;
  await deleteBackupObject(backup);
  if (backup.path && existsSync(backup.path)) rmSync(backup.path, { force: true });
  await getDb().run("UPDATE backups SET status='deleted', deleted_at=? WHERE id=?", now(), backupId);
}

/** Delete oldest backups beyond the retention limit. Returns removed ids. */
export async function pruneBackups(instanceId: string, keep: number): Promise<string[]> {
  const rows = (await listBackups(instanceId)).filter((b) => b.status === "available");
  if (rows.length <= keep) return [];
  const removed: string[] = [];
  for (const backup of rows.slice(keep)) {
    await deleteBackupFile(backup.id);
    removed.push(backup.id);
  }
  return removed;
}

export function toBackupDto(row: BackupRow) {
  return {
    id: row.id,
    instanceId: row.instance_id,
    label: row.label,
    kind: row.kind,
    status: row.status,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    verified: row.verified === 1,
    storage: row.storage_key ? { driver: row.storage_driver ?? "unknown" } : null,
    verificationReport: row.verification_report ? (JSON.parse(row.verification_report) as BackupVerification) : null,
    tabbycatVersion: row.tabbycat_version,
    createdAt: row.created_at,
  };
}
