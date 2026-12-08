import path from "node:path";
import { existsSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { config } from "../config";
import { getDb, json, now, parseJson } from "../db";
import { getInstance, releaseInstancePort, updateInstance, type InstanceRow } from "../instances/service";
import { instanceEnv, instancePaths } from "../tabbycat/runtime";
import { venvDir, type Emit } from "../tabbycat/prepare";
import { runCommandOrThrow } from "../tabbycat/exec";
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
import { deleteUploadObject } from "../storage/uploads";
import { runInstanceDiagnostics } from "../diagnostics/health";
import { finishMaintenanceTask, startMaintenanceTask } from "../maintenance/tasks";
import { IMPORT_ITEM_KINDS, validateUploads, type ImportItemKind } from "../setup/csv";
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


function ensureSchedules(instanceId: string): void {
  const db = getDb();
  const existing = db
    .query("SELECT id FROM schedules WHERE instance_id = ? AND kind = 'health_check'")
    .get(instanceId);
  if (!existing) {
    db.query(
      `INSERT INTO schedules (id, instance_id, kind, enabled, interval_minutes, next_run_at, last_run_at, created_at)
       VALUES (?, ?, 'health_check', 1, 5, ?, NULL, ?)`,
    ).run(newId("sch"), instanceId, now() + 5 * 60_000, now());
  }
  const existingBackup = db.query("SELECT id FROM schedules WHERE instance_id = ? AND kind = 'backup'").get(instanceId);
  if (!existingBackup) {
    db.query(
      `INSERT INTO schedules (id, instance_id, kind, enabled, interval_minutes, next_run_at, last_run_at, created_at)
       VALUES (?, ?, 'backup', 1, 1440, ?, NULL, ?)`,
    ).run(newId("sch"), instanceId, now() + 24 * 60 * 60_000, now());
  }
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
  ensureSchedules(instanceId);
  return result;
};

const remove: JobHandler = async ({ job, emit }) => {
  const instanceId = job.instance_id!;
  const instance = getInstance(instanceId);
  if (!instance) return { ok: true, note: "already deleted" };
  updateInstance(instanceId, { status: "deleting" });
  await destroyInstance(instanceId, emit);
  // Remove backups and scheduled work tied to the instance.
  const backups = getDb()
    .query("SELECT id FROM backups WHERE instance_id = ? AND deleted_at IS NULL")
    .all(instanceId) as { id: string }[];
  for (const b of backups) await deleteBackupFile(b.id);
  getDb().query("DELETE FROM schedules WHERE instance_id = ?").run(instanceId);
  // Remove stored files too, so deleting a tournament does not leave its CSVs
  // behind in the object store.
  const uploads = getDb()
    .query("SELECT * FROM uploads WHERE instance_id = ?")
    .all(instanceId) as Parameters<typeof deleteUploadObject>[0][];
  for (const upload of uploads) await deleteUploadObject(upload);
  getDb().query("DELETE FROM uploads WHERE instance_id = ?").run(instanceId);
  updateInstance(instanceId, { status: "deleted", deleted_at: now(), pid: null });
  // Give the port back to the pool so a future tournament can use it.
  releaseInstancePort(instanceId);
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
  const instance = getInstance(job.instance_id!)!;
  emit(`Restarting ${instance.slug}`, { step: "restart" });
  await stopRunningInstance(instance.id, emit);
  heartbeat();
  await startStoppedInstance(instance.id, emit);
  return { restarted: true };
};

const healthCheck: JobHandler = async ({ job }) => {
  const instanceId = job.instance_id!;
  const instance = getInstance(instanceId);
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
  updateInstance(instanceId, {
    health_status: healthStatus,
    health_message: report.summary,
    health_checked_at: Date.now(),
    ...(healthy ? { last_error: null } : {}),
  });
  if (!healthy || changed) {
    const task = startMaintenanceTask({
      instanceId,
      userId: job.owner_id,
      kind: "health_check",
      jobId: job.id,
      summary: report.summary,
    });
    finishMaintenanceTask(task.id, healthy ? "succeeded" : "failed", report.summary, {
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
  const instance = getInstance(instanceId);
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
  const backupOwner = getDb().query("SELECT user_id FROM backups WHERE id = ?").get(backupId) as
    | { user_id: string }
    | undefined;
  const task = startMaintenanceTask({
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
    finishMaintenanceTask(task.id, "succeeded", "Backup restored", result as unknown as Record<string, unknown>);
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    finishMaintenanceTask(task.id, "failed", message);
    throw err;
  }
};

const update: JobHandler = async ({ job, payload, emit, heartbeat }) => {
  const instanceId = job.instance_id!;
  const target = payload.targetVersion as string;
  const instance = getInstance(instanceId)!;
  const task = startMaintenanceTask({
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
    finishMaintenanceTask(task.id, "succeeded", `Updated to ${target}`, {
      ...result,
      preUpdateBackupId: pre.id,
    });
    return { ...result, preUpdateBackupId: pre.id };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    finishMaintenanceTask(task.id, "failed", message, { preUpdateBackupId: pre.id });
    throw err;
  }
};

const setupValidate: JobHandler = async ({ payload, emit }) => {
  const requestId = payload.requestId as string;
  const request = getDb().query("SELECT * FROM setup_requests WHERE id = ?").get(requestId) as
    | { id: string; instance_id: string; kind: string; payload: string }
    | undefined;
  if (!request) throw new Error("Setup request not found");
  const reqPayload = parseJson<{
    name?: string;
    shortName?: string;
    changes?: { key: string; value: unknown }[];
    uploads?: string[];
  }>(request.payload, {});
  getDb().query("UPDATE setup_requests SET status = 'draft', updated_at = ? WHERE id = ?").run(now(), requestId);

  const instance = getInstance(request.instance_id);
  if (!instance) {
    const report: ValidationReport = {
      ok: false,
      checkedAt: now(),
      files: [],
      issues: [{ severity: "error", message: "This tournament no longer exists, so there is nothing to change." }],
    };
    getDb()
      .query("UPDATE setup_requests SET status = 'invalid', validation_report = ?, updated_at = ? WHERE id = ?")
      .run(json(report), now(), requestId);
    return report;
  }

  let report: ValidationReport;
  if (request.kind === "import") {
    const files = (reqPayload.uploads ?? []).map((uploadId) => {
      const row = getDb().query("SELECT filename, path, kind FROM uploads WHERE id = ?").get(uploadId) as
        | { filename: string; path: string; kind: string }
        | undefined;
      if (!row || !existsSync(row.path)) throw new Error(`Uploaded file ${uploadId} not found`);
      // The stored kind is authoritative: chat attachments keep their original
      // file name, which may not end in ".csv" or match the data inside.
      const named = (IMPORT_ITEM_KINDS as string[]).includes(row.kind) ? `${row.kind}.csv` : row.filename;
      return { filename: named, text: readFileSync(row.path, "utf8") };
    });
    report = validateUploads(files);
    emit(`Validated ${report.files.length} file(s): ${report.issues.filter((i) => i.severity === "error").length} error(s)`, {
      step: "validate",
    });
  } else {
    report = await validateConfigureRequest(instance, reqPayload, emit);
  }

  getDb()
    .query("UPDATE setup_requests SET status = ?, validation_report = ?, updated_at = ? WHERE id = ?")
    .run(report.ok ? "validated" : "invalid", json(report), now(), requestId);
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
  const request = getDb().query("SELECT * FROM setup_requests WHERE id = ?").get(requestId) as
    | { instance_id: string; payload: string; validation_report: string | null }
    | undefined;
  if (!request) throw new Error("Setup request not found");
  const instance = getInstance(request.instance_id);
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

  getDb().query("UPDATE setup_requests SET status = 'running', job_id = ? WHERE id = ?").run(job.id, requestId);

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
      updateInstance(instance.id, { name });
    }

    getDb()
      .query("UPDATE setup_requests SET status = 'succeeded', error = NULL, updated_at = ? WHERE id = ?")
      .run(now(), requestId);
    emit(
      `Saved and verified ${result.applied.length} setting(s)${name !== null ? " and the tournament name" : ""}`,
      { step: "configure" },
    );
    return { applied: result.applied, renamed: name };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    emit(`Nothing was changed: ${message}`, { level: "error", step: "configure" });
    getDb()
      .query("UPDATE setup_requests SET status = 'failed', error = ?, updated_at = ? WHERE id = ?")
      .run(message.slice(0, 4000), now(), requestId);
    throw err;
  }
};

const setupImport: JobHandler = async ({ job, payload, emit, heartbeat }) => {
  const requestId = payload.requestId as string;
  const request = getDb().query("SELECT * FROM setup_requests WHERE id = ?").get(requestId) as {
    instance_id: string;
    payload: string;
  };
  const instance = getInstance(request.instance_id)!;
  const reqPayload = parseJson<{ uploads?: string[] }>(request.payload, {});
  getDb().query("UPDATE setup_requests SET status = 'running', job_id = ? WHERE id = ?").run(job.id, requestId);

  try {
    const files = (reqPayload.uploads ?? []).map((uploadId) => {
      const row = getDb().query("SELECT filename, path, kind FROM uploads WHERE id = ?").get(uploadId) as
        | { filename: string; path: string; kind: string }
        | undefined;
      if (!row || !existsSync(row.path)) throw new Error(`Uploaded file ${uploadId} not found`);
      const named = (IMPORT_ITEM_KINDS as string[]).includes(row.kind) ? `${row.kind}.csv` : row.filename;
      return { filename: named, text: readFileSync(row.path, "utf8") };
    });
    const report = validateUploads(files);
    if (!report.ok) {
      throw new Error(`Validation failed with ${report.issues.filter((i) => i.severity === "error").length} error(s)`);
    }
    heartbeat();

    const stagingDir = path.join(instancePaths(instance).importDir, requestId);
    rmSync(stagingDir, { recursive: true, force: true });
    mkdirSync(stagingDir, { recursive: true });
    writeFileSync(path.join(stagingDir, ".importer"), "anorak\n");

    const items: string[] = [];
    for (const file of files) {
      const kind = file.filename.toLowerCase().replace(/\.csv$/, "") as ImportItemKind;
      // Tabbycat's anorak importer requires the file to end with a blank line;
      // everything else is written through exactly as uploaded, so what was
      // validated is precisely what gets imported.
      const normalized = file.text.replace(/\s*$/, "\n\n");
      writeFileSync(path.join(stagingDir, `${kind}.csv`), normalized);
      items.push(kind);
    }

    emit(`Importing ${items.join(", ")} into ${instance.slug}`, { step: "import" });
    const venvPython = path.join(venvDir(instance.tabbycat_version), "bin", "python");

    // Tabbycat's importtournament recreates its default permission groups every
    // time it runs, even with --keep-existing, so re-importing into an existing
    // tournament fails on the unique (name, tournament) constraint. Remove just
    // the default groups first (the import recreates them); custom groups are
    // left untouched.
    await runCommandOrThrow(
      venvPython,
      [
        "manage.py",
        "shell",
        "-c",
        [
          "from django.utils.translation import gettext as _t",
          "from users.groups import all_groups",
          "from users.models import Group",
          `names = [_t(g.name) for g in all_groups()]`,
          `Group.objects.filter(tournament__slug=${JSON.stringify(instance.slug)}, name__in=names).delete()`,
        ].join("\n"),
      ],
      {
        cwd: instancePaths(instance).djangoDir,
        timeoutMs: 60_000,
        env: instanceEnv(instance),
      },
    );
    await runCommandOrThrow(
      venvPython,
      [
        "manage.py",
        "importtournament",
        // Tabbycat takes the list of items to import as positional arguments
        // (there is no --items flag). Options must come before the positional
        // path and items, or argparse rejects the trailing names.
        "--importer",
        "anorak",
        "--keep-existing",
        "--slug",
        instance.slug,
        stagingDir,
        ...items,
      ],
      {
        cwd: instancePaths(instance).djangoDir,
        timeoutMs: 600_000,
        env: instanceEnv(instance),
        onLine: (line) => emit(line, { level: "debug", step: "import" }),
      },
    );
    heartbeat();

    getDb()
      .query("UPDATE setup_requests SET status = 'succeeded', error = NULL, updated_at = ? WHERE id = ?")
      .run(now(), requestId);
    emit("Data import complete", { step: "import" });
    return { items };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    getDb()
      .query("UPDATE setup_requests SET status = 'failed', error = ?, updated_at = ? WHERE id = ?")
      .run(message, now(), requestId);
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
    const instance = getInstance(job.instance_id!);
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
    ensureSchedules(instance.id);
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
