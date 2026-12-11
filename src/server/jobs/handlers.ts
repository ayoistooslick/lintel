import { config } from "../config";
import { getDb, json, now, parseJson } from "../db";
import { getInstance, releaseInstancePort, updateInstance, type InstanceRow } from "../instances/service";
import type { Emit } from "../tabbycat/prepare";
import { checkImportWithTabbycat, runImport, type ImportFile } from "../tabbycat/import";
import {
  readTournamentConfig,
  validateTournamentChanges,
  applyTournamentChanges,
  summarizeIssues,
  TabbycatConfigError,
} from "../tabbycat/config";
import {
  preferenceValueMap,
  validatePreferenceChanges,
  validatePreferenceRelationships,
  validateTournamentName,
  type NormalizedChange,
  type PreferenceIssue,
  type TournamentConfig,
} from "../../shared/preferences";
import {
  deployInstance,
  destroyInstance,
  startStoppedInstance,
  stopRunningInstance,
  updateInstanceVersion,
} from "../providers/localProcess";
import { createBackup, restoreBackup, deleteBackupFile, pruneBackups } from "../maintenance/backups";
import { deleteUploadObject, getUpload, readUploadText } from "../storage/uploads";
import { runInstanceDiagnostics } from "../diagnostics/health";
import { finishMaintenanceTask, startMaintenanceTask } from "../maintenance/tasks";
import { IMPORT_ITEM_KINDS, detectKind, validateUploads } from "../setup/csv";
import { newId } from "../lib/ids";
import type { JobRow } from "./queue";
import type { ValidationReport } from "../../shared/types";

export interface JobContext {
  job: JobRow;
  payload: Record<string, unknown>;
  emit: Emit;
  heartbeat: () => void;
}

export type JobHandler = (ctx: JobContext) => Promise<unknown>;

/** Turn an engine failure into a sentence a tournament organiser can act on. */
function describeConfigFailure(err: unknown): string {
  if (err instanceof TabbycatConfigError) return err.message;
  const message = err instanceof Error ? err.message : String(err);
  return `Could not read the tournament's settings: ${message}`;
}


async function ensureSchedules(instanceId: string): Promise<void> {
  const db = getDb();
  const existing = await db.get(
    "SELECT id FROM schedules WHERE instance_id = ? AND kind = 'health_check'",
    instanceId,
  );
  if (!existing) {
    await db.run(
      `INSERT INTO schedules (id, instance_id, kind, enabled, interval_minutes, next_run_at, last_run_at, created_at)
       VALUES (?, ?, 'health_check', 1, 5, ?, NULL, ?)`,
      newId("sch"),
      instanceId,
      now() + 5 * 60_000,
      now(),
    );
  }
  const existingBackup = await db.get(
    "SELECT id FROM schedules WHERE instance_id = ? AND kind = 'backup'",
    instanceId,
  );
  if (!existingBackup) {
    await db.run(
      `INSERT INTO schedules (id, instance_id, kind, enabled, interval_minutes, next_run_at, last_run_at, created_at)
       VALUES (?, ?, 'backup', 1, 1440, ?, NULL, ?)`,
      newId("sch"),
      instanceId,
      now() + 24 * 60 * 60_000,
      now(),
    );
  }
}

/**
 * Read a stored CSV through the object store. The local path is not used: on a
 * disposable runtime the file only exists in the bucket.
 */
async function readUploadedCsv(uploadId: string): Promise<{ filename: string; text: string }> {
  const row = await getUpload(uploadId);
  if (!row) throw new Error(`Uploaded file ${uploadId} not found`);
  const named = (IMPORT_ITEM_KINDS as string[]).includes(row.kind) ? `${row.kind}.csv` : row.filename;
  return { filename: named, text: await readUploadText(row) };
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

/**
 * Resolve who a maintenance job should be attributed to.
 *
 * Some maintenance jobs (scheduled backups, health checks) are enqueued by the
 * scheduler without a user. Rows written for them still need a real user id:
 * `backups.user_id` is NOT NULL with a foreign key to users, so writing ""
 * fails with `FOREIGN KEY constraint failed` on every run. Fall back to the
 * instance's owner.
 */
export function resolveJobOwner(
  jobOwnerId: string | null | undefined,
  instance: { user_id: string } | null | undefined,
): string {
  return jobOwnerId ?? instance?.user_id ?? "";
}

const deploy: JobHandler = async ({ job, payload, emit, heartbeat }) => {
  const instanceId = job.instance_id ?? (payload.instanceId as string);
  const result = await deployInstance(instanceId, (m, o) => {
    heartbeat();
    emit(m, o);
  });
  await ensureSchedules(instanceId);
  return result;
};

const remove: JobHandler = async ({ job, emit }) => {
  const instanceId = job.instance_id!;
  const instance = await getInstance(instanceId);
  if (!instance) return { ok: true, note: "already deleted" };
  await updateInstance(instanceId, { status: "deleting" });
  await destroyInstance(instanceId, emit);
  // Remove backups and scheduled work tied to the instance.
  const backups = await getDb().all<{ id: string }>(
    "SELECT id FROM backups WHERE instance_id = ? AND deleted_at IS NULL",
    instanceId,
  );
  for (const b of backups) await deleteBackupFile(b.id);
  await getDb().run("DELETE FROM schedules WHERE instance_id = ?", instanceId);
  // Remove stored files too, so deleting a tournament does not leave its CSVs
  // behind in the object store.
  const uploads = await getDb().all<Parameters<typeof deleteUploadObject>[0]>(
    "SELECT * FROM uploads WHERE instance_id = ?",
    instanceId,
  );
  for (const upload of uploads) await deleteUploadObject(upload);
  await getDb().run("DELETE FROM uploads WHERE instance_id = ?", instanceId);
  await updateInstance(instanceId, { status: "deleted", deleted_at: now(), pid: null });
  // Give the port back to the pool so a future tournament can use it.
  await releaseInstancePort(instanceId);
  return { deleted: true, backupsRemoved: backups.length };
};

const start: JobHandler = async ({ job, emit }) => {
  const pid = await startStoppedInstance(job.instance_id!, emit);
  return { pid };
};

const stop: JobHandler = async ({ job, emit }) => {
  await stopRunningInstance(job.instance_id!, emit);
  return { stopped: true };
};

const restart: JobHandler = async ({ job, emit, heartbeat }) => {
  const instance = (await getInstance(job.instance_id!))!;
  emit(`Restarting ${instance.slug}`, { step: "restart" });
  await stopRunningInstance(instance.id, emit);
  heartbeat();
  await startStoppedInstance(instance.id, emit);
  return { restarted: true };
};

const healthCheck: JobHandler = async ({ job }) => {
  const instanceId = job.instance_id!;
  const instance = await getInstance(instanceId);
  if (!instance || !["running", "error", "stopped"].includes(instance.status)) {
    return { skipped: true, status: instance?.status ?? "unknown" };
  }
  // Full read-only diagnostics rather than a single HTTP probe. The scheduled
  // check records the same truthful categories the Maintenance page shows.
  const report = await runInstanceDiagnostics(instance);
  const healthy = report.status === "ok";
  const healthStatus =
    report.status === "ok"
      ? "healthy"
      : report.status === "attention"
        ? "degraded"
        : report.status === "failing"
          ? "unhealthy"
          : "unknown";
  const changed = instance.health_status !== healthStatus;
  await updateInstance(instanceId, {
    health_status: healthStatus,
    health_message: report.summary,
    health_checked_at: Date.now(),
    ...(healthy ? { last_error: null } : {}),
  });
  if (!healthy || changed) {
    const task = await startMaintenanceTask({
      instanceId,
      userId: job.owner_id,
      kind: "health_check",
      jobId: job.id,
      summary: report.summary,
    });
    await finishMaintenanceTask(task.id, healthy ? "succeeded" : "failed", report.summary, {
      checks: report.checks.map((c) => ({ id: c.id, status: c.status })),
    });
  }
  return { healthy, message: report.summary, report, changed };
};

const backup: JobHandler = async ({ job, payload, emit, heartbeat }) => {
  const instanceId = job.instance_id!;
  const kind = (payload.kind as "manual" | "scheduled" | "pre-update" | "pre-restore") ?? "manual";
  const label = (payload.label as string) ?? "";
  // Scheduled backups are enqueued without an owner. Attribute them to the
  // instance's owner so the backups table (user_id NOT NULL, FK to users)
  // accepts the row instead of failing with a FOREIGN KEY error on every run.
  const instance = await getInstance(instanceId);
  const ownerId = resolveJobOwner(job.owner_id, instance);
  if (ownerId === "") throw new Error("Cannot record who owns this backup because the instance owner is unknown");
  const result = await createBackup(instanceId, ownerId, kind, (m, o) => {
    heartbeat();
    emit(m, o);
  }, label);
  const pruned = await pruneBackups(instanceId, config.backupRetention);
  if (pruned.length > 0) emit(`Pruned ${pruned.length} old backup(s) beyond the retention limit`, { step: "prune" });
  return { backupId: result.id, sha256: result.sha256, sizeBytes: result.size_bytes, pruned };
};

const restore: JobHandler = async ({ job, payload, emit, heartbeat }) => {
  const backupId = payload.backupId as string;
  const confirm = payload.confirm as string;
  const backupOwner = await getDb().get<{ user_id: string }>(
    "SELECT user_id FROM backups WHERE id = ?",
    backupId,
  );
  const task = await startMaintenanceTask({
    instanceId: job.instance_id!,
    userId: backupOwner?.user_id ?? job.owner_id,
    kind: "restore",
    jobId: job.id,
    summary: `Restoring backup ${backupId}`,
  });
  try {
    const result = await restoreBackup(backupId, confirm, (m, o) => {
      heartbeat();
      emit(m, o);
    });
    await finishMaintenanceTask(task.id, "succeeded", "Backup restored", result as unknown as Record<string, unknown>);
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await finishMaintenanceTask(task.id, "failed", message);
    throw err;
  }
};

const update: JobHandler = async ({ job, payload, emit, heartbeat }) => {
  const instanceId = job.instance_id!;
  const target = payload.targetVersion as string;
  const instance = (await getInstance(instanceId))!;
  const task = await startMaintenanceTask({
    instanceId,
    userId: resolveJobOwner(job.owner_id, instance),
    kind: "update",
    jobId: job.id,
    summary: `Update ${instance.tabbycat_version} → ${target}`,
  });
  emit("Taking a pre-update backup", { step: "update" });
  const pre = await createBackup(instanceId, resolveJobOwner(job.owner_id, instance), "pre-update", (m, o) => {
    heartbeat();
    emit(m, o);
  }, `pre-update ${instance.tabbycat_version}`);
  try {
    const result = await updateInstanceVersion(instanceId, target, (m, o) => {
      heartbeat();
      emit(m, o);
    });
    await finishMaintenanceTask(task.id, "succeeded", `Updated to ${target}`, {
      ...result,
      preUpdateBackupId: pre.id,
    });
    return { ...result, preUpdateBackupId: pre.id };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await finishMaintenanceTask(task.id, "failed", message, { preUpdateBackupId: pre.id });
    throw err;
  }
};

const setupValidate: JobHandler = async ({ payload, emit }) => {
  const requestId = payload.requestId as string;
  const request = await getDb().get<{ id: string; instance_id: string; kind: string; payload: string }>(
    "SELECT * FROM setup_requests WHERE id = ?",
    requestId,
  );
  if (!request) throw new Error("Setup request not found");
  const reqPayload = parseJson<{
    name?: string;
    shortName?: string;
    changes?: { key: string; value: unknown }[];
    uploads?: string[];
  }>(request.payload, {});
  await getDb().run("UPDATE setup_requests SET status = 'draft', updated_at = ? WHERE id = ?", now(), requestId);

  const instance = await getInstance(request.instance_id);
  if (!instance) {
    const report: ValidationReport = {
      ok: false,
      checkedAt: now(),
      files: [],
      issues: [{ severity: "error", message: "This tournament no longer exists, so there is nothing to change." }],
    };
    await getDb().run(
      "UPDATE setup_requests SET status = 'invalid', validation_report = ?, updated_at = ? WHERE id = ?",
      json(report),
      now(),
      requestId,
    );
    return report;
  }

  let report: ValidationReport;
  if (request.kind === "import") {
    const files = await Promise.all((reqPayload.uploads ?? []).map((uploadId) => readUploadedCsv(uploadId)));
    // 1. Lintel's early check, using the instance's own Tabbycat version.
    report = validateUploads(files, instance.tabbycat_version);
    const errors = report.issues.filter((i) => i.severity === "error").length;
    emit(`Checked ${report.files.length} file(s) with Lintel's rules: ${errors} error(s)`, { step: "validate" });

    // 2. The authoritative check: the instance imports the files for real
    // inside a transaction, then rolls it back. Nothing is written.
    if (report.ok) {
      const importFiles = files.map((file) => ({
        kind: detectKind(file.filename)!,
        text: file.text,
      })) as ImportFile[];
      emit("Asking Tabbycat to check the files against its own models", { step: "validate" });
      const check = await checkImportWithTabbycat(instance, importFiles);
      report.importRun = {
        authoritative: check.available,
        tabbycatOk: check.ok,
        finishedAt: now(),
        issues: check.issues,
        ...(check.available
          ? {}
          : { note: `Lintel could not ask the tournament to check the files: ${check.error ?? "unknown error"}` }),
      };
      if (check.available && !check.ok) {
        report.ok = false;
        report.issues.push(
          ...(check.issues.length > 0
            ? check.issues
            : [{ severity: "error" as const, message: check.error ?? "Tabbycat rejected these files." }]),
        );
        emit(`Tabbycat rejected ${check.issues.length} row(s); nothing was saved`, {
          level: "warning",
          step: "validate",
        });
      } else if (!check.available) {
        report.issues.push({
          severity: "warning",
          message:
            `The files passed Lintel's checks, but the tournament could not be asked to check them ` +
            `(${check.error ?? "unknown error"}). Tabbycat will still validate every row during the import.`,
        });
      } else {
        emit("Tabbycat accepted the files; nothing has been written yet", { step: "validate" });
      }
    }
  } else {
    report = await validateConfigureRequest(instance, reqPayload, emit);
  }

  await getDb().run(
    "UPDATE setup_requests SET status = ?, validation_report = ?, updated_at = ? WHERE id = ?",
    report.ok ? "validated" : "invalid",
    json(report),
    now(),
    requestId,
  );
  return report;
};

/**
 * Validate a tournament configuration change.
 *
 * Three layers run in order, and each one is a real check rather than a repeat
 * of the last:
 *
 *   1. the tournament's own current settings are read from the instance;
 *   2. metadata checks (type, choices, list limits) plus the cross-field rules
 *      Tabbycat's settings form applies are evaluated against those values;
 *   3. the instance itself validates every value through the preference's own
 *      Django form field and serializer.
 *
 * The values that pass are recorded in the report, and that is exactly what
 * the apply step later writes, so a change can never be validated as one thing
 * and applied as another.
 */
async function validateConfigureRequest(
  instance: InstanceRow,
  reqPayload: { name?: string; shortName?: string; changes?: { key: string; value: unknown }[] },
  emit: Emit,
): Promise<ValidationReport> {
  const changes = reqPayload.changes ?? [];
  const issues: PreferenceIssue[] = [];
  emit("Reading the tournament's current settings", { step: "validate" });

  let config: TournamentConfig | undefined;
  try {
    config = await readTournamentConfig(instance);
  } catch (err) {
    return {
      ok: false,
      checkedAt: now(),
      files: [],
      issues: [{ severity: "error", message: describeConfigFailure(err) }],
    };
  }

  // Tournament name and short name live in Tabbycat, not in Lintel's records.
  let name: string | null = null;
  let shortName: string | null = null;
  if (reqPayload.name !== undefined && reqPayload.name !== null) {
    const checked = validateTournamentName(reqPayload.name, "name");
    if (!checked.ok) issues.push({ field: "name", severity: "error", message: checked.message });
    else name = checked.value;
  }
  if (reqPayload.shortName !== undefined && reqPayload.shortName !== null) {
    const checked = validateTournamentName(reqPayload.shortName, "shortName");
    if (!checked.ok) issues.push({ field: "shortName", severity: "error", message: checked.message });
    else shortName = checked.value;
  }

  const local = validatePreferenceChanges(config.preferences, changes);
  issues.push(...local.issues);

  if (local.ok) {
    issues.push(...validatePreferenceRelationships(local.normalized, preferenceValueMap(config)));
  }

  let normalized: NormalizedChange[] = local.normalized;
  const hasErrors = () => issues.some((i) => i.severity === "error");
  if (!hasErrors() && (normalized.length > 0 || name !== null || shortName !== null)) {
    try {
      const authoritative = await validateTournamentChanges(instance, {
        changes: normalized,
        name,
        shortName,
      });
      config = authoritative.config;
      for (const issue of authoritative.issues) {
        if (!issues.some((existing) => existing.field === issue.field && existing.message === issue.message)) {
          issues.push(issue);
        }
      }
    } catch (err) {
      issues.push({ severity: "error", message: describeConfigFailure(err) });
    }
  }

  const errors = issues.filter((i) => i.severity === "error").length;
  emit(
    errors === 0
      ? `Checked ${normalized.length} setting(s) against the installed Tabbycat: all good`
      : `Checked ${changes.length} change(s): ${errors} problem(s) to fix before saving`,
    { level: errors === 0 ? "info" : "warning", step: "validate" },
  );

  return {
    ok: !hasErrors(),
    checkedAt: now(),
    files: [],
    issues,
    preferenceConfig: config,
    normalizedChanges: hasErrors() ? [] : normalized,
    name,
    shortName,
  };
}

const setupConfigure: JobHandler = async ({ job, payload, emit, heartbeat }) => {
  const requestId = payload.requestId as string;
  const request = await getDb().get<{ instance_id: string; payload: string; validation_report: string | null }>(
    "SELECT * FROM setup_requests WHERE id = ?",
    requestId,
  );
  if (!request) throw new Error("Setup request not found");
  const instance = await getInstance(request.instance_id);
  if (!instance) throw new Error("This tournament no longer exists, so nothing was changed.");

  const report = parseJson<ValidationReport | null>(request.validation_report, null);
  if (!report?.ok) {
    throw new Error("These changes have not passed validation yet, so nothing was applied.");
  }

  // Apply exactly the values that validation approved, never a re-read of the
  // form, so what was checked is what gets written.
  const changes: NormalizedChange[] = report.normalizedChanges ?? [];
  const name = report.name ?? null;
  const shortName = report.shortName ?? null;

  await getDb().run("UPDATE setup_requests SET status = 'running', job_id = ? WHERE id = ?", job.id, requestId);

  try {
    if (changes.length > 0) {
      emit(`Saving ${changes.length} tournament setting(s)`, { step: "configure" });
    }
    if (name !== null) emit(`Renaming the tournament to "${name}"`, { step: "configure" });
    if (shortName !== null) emit(`Setting the short name to "${shortName}"`, { step: "configure" });
    heartbeat();

    const result = await applyTournamentChanges(instance, { changes, name, shortName });
    if (!result.ok) {
      throw new Error(summarizeIssues(result.issues));
    }

    // Keep Lintel's own list in step with the tournament's real name.
    if (name !== null && name !== instance.name) {
      await updateInstance(instance.id, { name });
    }

    await getDb().run(
      "UPDATE setup_requests SET status = 'succeeded', error = NULL, updated_at = ? WHERE id = ?",
      now(),
      requestId,
    );
    emit(
      `Saved and verified ${result.applied.length} setting(s)${name !== null ? " and the tournament name" : ""}`,
      { step: "configure" },
    );
    return { applied: result.applied, renamed: name };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    emit(`Nothing was changed: ${message}`, { level: "error", step: "configure" });
    await getDb().run(
      "UPDATE setup_requests SET status = 'failed', error = ?, updated_at = ? WHERE id = ?",
      message.slice(0, 4000),
      now(),
      requestId,
    );
    throw err;
  }
};

const setupImport: JobHandler = async ({ job, payload, emit, heartbeat }) => {
  const requestId = payload.requestId as string;
  const request = await getDb().get<{ instance_id: string; payload: string }>(
    "SELECT * FROM setup_requests WHERE id = ?",
    requestId,
  );
  if (!request) throw new Error("Setup request not found");
  const instance = (await getInstance(request.instance_id))!;
  const reqPayload = parseJson<{ uploads?: string[] }>(request.payload, {});
  await getDb().run("UPDATE setup_requests SET status = 'running', job_id = ? WHERE id = ?", job.id, requestId);

      try {
    const files = await Promise.all((reqPayload.uploads ?? []).map((uploadId) => readUploadedCsv(uploadId)));
    // Re-run the early check with the instance's version, so a queued import
    // cannot bypass the rules the validate step applied.
    const report = validateUploads(files, instance.tabbycat_version);
    if (!report.ok) {
      throw new Error(`Validation failed with ${report.issues.filter((i) => i.severity === "error").length} error(s)`);
    }
    heartbeat();

    const importFiles = files.map((file) => ({ kind: detectKind(file.filename)!, text: file.text })) as ImportFile[];
    const outcome = await runImport(instance, importFiles, emit);
    heartbeat();

    // Record what Tabbycat actually did. The request is only marked succeeded
    // when the instance's own command exited cleanly with no rejected rows.
    report.importRun = {
      authoritative: true,
      tabbycatOk: outcome.ok,
      finishedAt: now(),
      files: outcome.files,
      issues: outcome.issues,
    };
    if (!outcome.ok) {
      const message = outcome.error ?? "Tabbycat refused the import";
      await getDb().run(
        "UPDATE setup_requests SET status = 'failed', validation_report = ?, error = ?, updated_at = ? WHERE id = ?",
        json(report),
        message.slice(0, 4000),
        now(),
        requestId,
      );
      emit(`Import failed: ${message}`, { level: "error", step: "import" });
      throw new Error(message);
    }

    const created = outcome.files.reduce((total, file) => total + file.created, 0);
    const skipped = outcome.files.reduce((total, file) => total + file.skipped, 0);
    await getDb().run(
      "UPDATE setup_requests SET status = 'succeeded', validation_report = ?, error = NULL, updated_at = ? WHERE id = ?",
      json(report),
      now(),
      requestId,
    );
    emit(
      `Import complete: ${created} record(s) created` +
        (skipped > 0 ? `, ${skipped} already present and skipped` : ""),
      { step: "import" },
    );
    return { files: outcome.files, created, skipped };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await getDb().run(
      "UPDATE setup_requests SET status = 'failed', error = ?, updated_at = ? WHERE id = ?",
      message,
      now(),
      requestId,
    );
    throw err;
  }
};

export const handlers: Record<string, JobHandler> = {
  "instance.deploy": deploy,
  "instance.delete": remove,
  "instance.start": start,
  "instance.stop": stop,
  "instance.restart": restart,
  "instance.redeploy": async ({ job, emit, heartbeat }) => {
    const instance = await getInstance(job.instance_id!);
    if (!instance) throw new Error("Instance not found");
    if (instance.status === "running") {
      await stopRunningInstance(instance.id, emit);
      heartbeat();
    }
    if (instance.status === "deploying") {
      emit(`Instance is already deploying; restarting its deployment`, { step: "redeploy" });
    }
    const result = await deployInstance(instance.id, (m, o) => {
      heartbeat();
      emit(m, o);
    });
    await ensureSchedules(instance.id);
    return result;
  },
  "maintenance.health_check": healthCheck,
  "maintenance.backup": backup,
  "maintenance.restore": restore,
  "maintenance.update": update,
  "setup.validate": setupValidate,
  "setup.configure": setupConfigure,
  "setup.import": setupImport,
};

export { ensureSchedules };
