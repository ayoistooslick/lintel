import { getDb, json, now, parseJson } from "../db";
import { newId } from "../lib/ids";
import type { MaintenanceTaskDto } from "../../shared/types";

export interface MaintenanceTaskRow {
  id: string;
  instance_id: string;
  user_id: string | null;
  kind: string;
  status: "running" | "succeeded" | "failed";
  job_id: string | null;
  summary: string;
  detail: string;
  created_at: number;
  finished_at: number | null;
}

export function startMaintenanceTask(input: {
  instanceId: string;
  userId: string | null;
  kind: string;
  jobId?: string | null;
  summary: string;
}): MaintenanceTaskRow {
  const id = newId("mnt");
  getDb()
    .query(
      `INSERT INTO maintenance_tasks (id, instance_id, user_id, kind, status, job_id, summary, detail, created_at, finished_at)
       VALUES (?, ?, ?, ?, 'running', ?, ?, '{}', ?, NULL)`,
    )
    .run(id, input.instanceId, input.userId, input.kind, input.jobId ?? null, input.summary, now());
  return getDb().query("SELECT * FROM maintenance_tasks WHERE id = ?").get(id) as MaintenanceTaskRow;
}

export function finishMaintenanceTask(
  id: string,
  status: "succeeded" | "failed",
  summary?: string,
  detail?: Record<string, unknown>,
): void {
  // Only a task that is still open is updated, so a late failure cannot
  // overwrite a result that already succeeded.
  getDb()
    .query(
      "UPDATE maintenance_tasks SET status = ?, summary = COALESCE(?, summary), detail = ?, finished_at = ? WHERE id = ? AND status = 'running'",
    )
    .run(status, summary ?? null, json(detail ?? {}), now(), id);
}

/**
 * Close out in-progress maintenance tasks whose backing job is gone (for
 * example after an application restart). Without this, a task that lost its job
 * stays "running" forever and the Maintenance page shows work that is not
 * happening.
 */
export function clearStaleMaintenanceTasks(instanceId: string, limit = 50): string[] {
  const stale = getDb()
    .query(
      "SELECT id, job_id FROM maintenance_tasks WHERE instance_id = ? AND status = 'running' ORDER BY created_at ASC LIMIT ?",
    )
    .all(instanceId, limit) as { id: string; job_id: string | null }[];
  const cleared: string[] = [];
  for (const row of stale) {
    // Compare against the job the task recorded; a missing job_id means the
    // task has no backer at all.
    const stillRunning = row.job_id
      ? (getDb()
          .query("SELECT id FROM jobs WHERE id = ? AND status IN ('queued','running')")
          .get(row.job_id) as { id: string } | undefined)
      : undefined;
    if (!stillRunning) {
      finishMaintenanceTask(row.id, "failed", "This operation was interrupted and did not finish", {
        note: "Its background job no longer exists",
      });
      cleared.push(row.id);
    }
  }
  return cleared;
}

/** Same as above for every instance; used once at startup. */
export function clearAllStaleMaintenanceTasks(): string[] {
  const ids = getDb()
    .query("SELECT DISTINCT instance_id FROM maintenance_tasks WHERE status = 'running'")
    .all() as { instance_id: string }[];
  return ids.flatMap((row) => clearStaleMaintenanceTasks(row.instance_id));
}

export function listMaintenanceTasks(instanceId: string, limit = 100): MaintenanceTaskRow[] {
  return getDb()
    .query("SELECT * FROM maintenance_tasks WHERE instance_id = ? ORDER BY created_at DESC LIMIT ?")
    .all(instanceId, limit) as MaintenanceTaskRow[];
}

export function toMaintenanceTaskDto(row: MaintenanceTaskRow): MaintenanceTaskDto {
  return {
    id: row.id,
    instanceId: row.instance_id,
    kind: row.kind,
    status: row.status,
    jobId: row.job_id,
    summary: row.summary,
    detail: parseJson<Record<string, unknown>>(row.detail, {}),
    createdAt: row.created_at,
    finishedAt: row.finished_at,
  };
}
