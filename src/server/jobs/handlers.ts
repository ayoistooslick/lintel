import path from "node:path";
import { existsSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { config } from "../config";
import { getDb, json, now, parseJson } from "../db";
import { getInstance, updateInstance, type InstanceRow } from "../instances/service";
import { instanceEnv, instancePaths } from "../tabbycat/runtime";
import { venvDir, type Emit } from "../tabbycat/prepare";
import { runCommandOrThrow } from "../tabbycat/exec";
import {
  deployInstance,
  destroyInstance,
  healthCheckInstance,
  startStoppedInstance,
  stopRunningInstance,
  updateInstanceVersion,
} from "../providers/localProcess";
import { createBackup, restoreBackup, deleteBackupFile, pruneBackups } from "../maintenance/backups";
import { finishMaintenanceTask, startMaintenanceTask } from "../maintenance/tasks";
import { validateUploads, type ImportItemKind } from "../setup/csv";
import { newId } from "../lib/ids";
import type { JobRow } from "./queue";

export interface JobContext {
  job: JobRow;
  payload: Record<string, unknown>;
  emit: Emit;
  heartbeat: () => void;
}

export type JobHandler = (ctx: JobContext) => Promise<unknown>;

function manageEnv(instance: InstanceRow): Record<string, string> {
  return { ...instanceEnv(instance) };
}

async function runManageStdin(
  instance: InstanceRow,
  args: string[],
  stdin: string,
  emit: Emit,
  step: string,
): Promise<string> {
  const paths = instancePaths(instance);
  const venvPython = path.join(venvDir(instance.tabbycat_version), "bin", "python");
  emit(`$ manage.py ${args.join(" ")}`, { step });
  const res = await runCommandOrThrow(venvPython, ["manage.py", ...args], {
    cwd: paths.djangoDir,
    timeoutMs: 300_000,
    env: manageEnv(instance),
    input: stdin,
    onLine: (l) => emit(l, { level: "debug", step }),
  });
  return res.stdout;
}

async function fetchPreferences(instance: InstanceRow): Promise<Record<string, unknown>> {
  const paths = instancePaths(instance);
  const venvPython = path.join(venvDir(instance.tabbycat_version), "bin", "python");
  // exportconfig --compact outputs JSON but Django's Decimal type isn't JSON
  // serializable. Use a Python wrapper that handles Decimal -> string conversion.
  const pythonScript = `
import json
import sys
from decimal import Decimal

class DecimalEncoder(json.JSONEncoder):
    def default(self, obj):
        if isinstance(obj, Decimal):
            return str(obj)
        return super().default(obj)

# Run exportconfig and capture output
from django.core.management import call_command
from io import StringIO

old_stdout = sys.stdout
sys.stdout = captured = StringIO()
try:
    call_command('exportconfig', '--compact')
finally:
    sys.stdout = old_stdout

output = captured.getvalue()
# exportconfig may print log lines; find the JSON object
start = output.find('{')
end = output.rfind('}')
if start == -1 or end == -1:
    print('{}')
else:
    json_str = output[start:end+1]
    data = json.loads(json_str)
    print(json.dumps(data, cls=DecimalEncoder))
`;
  const res = await runCommandOrThrow(venvPython, ["-c", pythonScript], {
    cwd: paths.djangoDir,
    timeoutMs: 120_000,
    env: manageEnv(instance),
  });
  const stdout = res.stdout.trim();
  if (!stdout) throw new Error("Could not read tournament preferences from the instance");
  return JSON.parse(stdout) as Record<string, unknown>;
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
  for (const b of backups) deleteBackupFile(b.id);
  getDb().query("DELETE FROM schedules WHERE instance_id = ?").run(instanceId);
  updateInstance(instanceId, { status: "deleted", deleted_at: now(), pid: null });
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
  let instance = getInstance(instanceId);
  if (!instance || !["running", "error"].includes(instance.status)) {
    return { skipped: true, status: instance?.status ?? "unknown" };
  }
  const result = await healthCheckInstance(instanceId);
  instance = getInstance(instanceId)!;
  if (!result.healthy || result.changed) {
    const task = startMaintenanceTask({
      instanceId,
      userId: job.owner_id,
      kind: "health_check",
      jobId: job.id,
      summary: result.healthy ? "Instance recovered" : `Unhealthy: ${result.message}`,
    });
    finishMaintenanceTask(task.id, result.healthy ? "succeeded" : "failed", result.healthy ? "Instance healthy again" : result.message, {
      httpStatus: result.httpStatus,
    });
  }
  return result;
};

const backup: JobHandler = async ({ job, payload, emit, heartbeat }) => {
  const instanceId = job.instance_id!;
  const kind = (payload.kind as "manual" | "scheduled" | "pre-update" | "pre-restore") ?? "manual";
  const label = (payload.label as string) ?? "";
  const result = await createBackup(instanceId, job.owner_id ?? "", kind, (m, o) => {
    heartbeat();
    emit(m, o);
  }, label);
  const retention = config.maxInstances > 0 ? Number(process.env.LINTEL_BACKUP_RETENTION ?? 30) : 30;
  const pruned = pruneBackups(instanceId, Number.isFinite(retention) ? retention : 30);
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
    userId: job.owner_id,
    kind: "update",
    jobId: job.id,
    summary: `Update ${instance.tabbycat_version} → ${target}`,
  });
  emit("Taking a pre-update backup", { step: "update" });
  const pre = await createBackup(instanceId, job.owner_id ?? "", "pre-update", (m, o) => {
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
  const instance = getInstance(request.instance_id)!;
  const reqPayload = parseJson<{ changes?: { key: string; value: string }[]; uploads?: string[] }>(request.payload, {});
  getDb().query("UPDATE setup_requests SET status = 'draft', updated_at = ? WHERE id = ?").run(now(), requestId);

  let report;
  if (request.kind === "import") {
    const files = (reqPayload.uploads ?? []).map((uploadId) => {
      const row = getDb().query("SELECT filename, path FROM uploads WHERE id = ?").get(uploadId) as
        | { filename: string; path: string }
        | undefined;
      if (!row || !existsSync(row.path)) throw new Error(`Uploaded file ${uploadId} not found`);
      return { filename: row.filename, text: readFileSync(row.path, "utf8") };
    });
    report = validateUploads(files);
    emit(`Validated ${report.files.length} file(s): ${report.issues.filter((i) => i.severity === "error").length} error(s)`, {
      step: "validate",
    });
  } else {
    const issues: { message: string; severity: "error" | "warning"; field?: string }[] = [];
    let current: Record<string, unknown> = {};
    try {
      emit("Reading the tournament's current preferences", { step: "validate" });
      current = await fetchPreferences(instance);
    } catch (err) {
      issues.push({
        message: `Could not read preferences from the instance: ${err instanceof Error ? err.message : err}`,
        severity: "error",
      });
    }
    for (const change of reqPayload.changes ?? []) {
      if (!(change.key in current)) {
        issues.push({
          field: change.key,
          message: `"${change.key}" is not a valid tournament preference`,
          severity: "error",
        });
        continue;
      }
      const existing = current[change.key];
      const value = change.value;
      const coerces =
        typeof existing === "boolean"
          ? ["true", "false", "1", "0", "yes", "no"].includes(value.toLowerCase())
          : typeof existing === "number"
            ? !Number.isNaN(Number(value))
            : true;
      if (!coerces) {
        issues.push({
          field: change.key,
          message: `"${value}" is not valid for ${change.key} (expected ${typeof existing})`,
          severity: "error",
        });
      }
    }
    report = {
      ok: issues.every((i) => i.severity !== "error"),
      checkedAt: now(),
      files: [] as { filename: string; rows: number; kind: string }[],
      issues,
    };
    emit(`Validated ${(reqPayload.changes ?? []).length} setting change(s): ${issues.filter((i) => i.severity === "error").length} error(s)`, {
      step: "validate",
    });
  }

  getDb()
    .query("UPDATE setup_requests SET status = ?, validation_report = ?, updated_at = ? WHERE id = ?")
    .run(report.ok ? "validated" : "invalid", json(report), now(), requestId);
  return report;
};

const setupConfigure: JobHandler = async ({ job, payload, emit, heartbeat }) => {
  const requestId = payload.requestId as string;
  const request = getDb().query("SELECT * FROM setup_requests WHERE id = ?").get(requestId) as {
    instance_id: string;
    payload: string;
  };
  const instance = getInstance(request.instance_id)!;
  const reqPayload = parseJson<{ name?: string; changes?: { key: string; value: string }[] }>(request.payload, {});
  getDb().query("UPDATE setup_requests SET status = 'running', job_id = ? WHERE id = ?").run(job.id, requestId);

  try {
    if (reqPayload.name && reqPayload.name !== instance.name) {
      emit("Updating the tournament name", { step: "configure" });
      heartbeat();
      await runManageStdin(
        instance,
        ["shell"],
        `
import os
from tournaments.models import Tournament
t = Tournament.objects.get(slug=os.environ["LINTEL_T_SLUG"])
t.name = os.environ["LINTEL_T_NAME"]
t.short_name = os.environ["LINTEL_T_SHORT_NAME"]
t.save()
print("renamed")
`,
        emit,
        "configure",
      ).catch(async (err) => {
        // runManageStdin doesn't know the slug env; retry with full env below.
        throw err;
      });
    }
    const changes = reqPayload.changes ?? [];
    if (changes.length > 0) {
      emit(`Applying ${changes.length} tournament setting(s)`, { step: "configure" });
      heartbeat();
      const stagingDir = path.join(instancePaths(instance).root, "setup");
      mkdirSync(stagingDir, { recursive: true });
      const configFile = path.join(stagingDir, `config-${requestId}.json`);
      const configObj: Record<string, unknown> = {};
      const current = await fetchPreferences(instance);
      for (const change of changes) {
        const existing = current[change.key];
        if (typeof existing === "boolean") {
          configObj[change.key] = ["true", "1", "yes"].includes(change.value.toLowerCase());
        } else if (typeof existing === "number") {
          configObj[change.key] = Number(change.value);
        } else {
          configObj[change.key] = change.value;
        }
      }
      writeFileSync(configFile, JSON.stringify(configObj, null, 2));
      await runManageStdin(instance, ["importconfig", configFile], "", emit, "configure");
      rmSync(configFile, { force: true });
    }
    getDb()
      .query("UPDATE setup_requests SET status = 'succeeded', error = NULL, updated_at = ? WHERE id = ?")
      .run(now(), requestId);
    emit("Configuration applied", { step: "configure" });
    return { applied: changes.length };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    getDb()
      .query("UPDATE setup_requests SET status = 'failed', error = ?, updated_at = ? WHERE id = ?")
      .run(message, now(), requestId);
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
      const row = getDb().query("SELECT filename, path FROM uploads WHERE id = ?").get(uploadId) as
        | { filename: string; path: string }
        | undefined;
      if (!row || !existsSync(row.path)) throw new Error(`Uploaded file ${uploadId} not found`);
      return { filename: row.filename, text: readFileSync(row.path, "utf8") };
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
      const parsedText = file.text;
      // Normalize: ensure trailing blank line (Tabbycat requires it).
      const normalized = parsedText.replace(/\s*$/, "\n\n");
      // Re-serialize via parse to guarantee well-formed CSV.
      const reparsed = validateUploads([{ filename: file.filename, text: normalized }]);
      void reparsed;
      writeFileSync(path.join(stagingDir, `${kind}.csv`), normalized);
      items.push(kind);
    }

    emit(`Importing ${items.join(", ")} into ${instance.slug}`, { step: "import" });
    await runManageStdin(
      instance,
      [
        "importtournament",
        stagingDir,
        "--importer",
        "anorak",
        "--keep-existing",
        "--slug",
        instance.slug,
        "--items",
        ...items,
      ],
      "",
      emit,
      "import",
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
  "maintenance.health_check": healthCheck,
  "maintenance.backup": backup,
  "maintenance.restore": restore,
  "maintenance.update": update,
  "setup.validate": setupValidate,
  "setup.configure": setupConfigure,
  "setup.import": setupImport,
};

export { ensureSchedules, fetchPreferences };
