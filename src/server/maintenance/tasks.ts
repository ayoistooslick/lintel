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

export async function startMaintenanceTask(input: {
  instanceId: string;
  userId: string | null;
  kind: string;
  jobId?: string | null;
  summary: string;
}): Promise<MaintenanceTaskRow> {
  const id = newId("mnt");
  const row = await getDb().get<MaintenanceTaskRow>(
    `INSERT INTO maintenance_tasks (id, instance_id, user_id, kind, status, job_id, summary, detail, created_at, finished_at)
     VALUES (?, ?, ?, ?, 'running', ?, ?, '{}', ?, NULL)
     RETURNING *`,
    id,
    input.instanceId,
    input.userId,
    input.kind,
    input.jobId ?? null,
    input.summary,
    now(),
  );
  return row!;
}

export async function finishMaintenanceTask(
  id: string,
  status: "succeeded" | "failed",
  summary?: string,
  detail?: Record<string, unknown>,
): Promise<void> {
  // Only a task that is still open is updated, so a late failure cannot
  // overwrite a result that already succeeded.
  await getDb().run(
    "UPDATE maintenance_tasks SET status = ?, summary = COALESCE(?, summary), detail = ?, finished_at = ? WHERE id = ? AND status = 'running'",
    status,
    summary ?? null,
    json(detail ?? {}),
    now(),
    id,
  );
}

/**
 * Close out in-progress maintenance tasks whose backing job is gone (for
 * example after an application restart). Without this, a task that lost its job
 * stays "running" forever and the Maintenance page shows work that is not
 * happening.
 */
export async function clearStaleMaintenanceTasks(instanceId: string, limit = 50): Promise<string[]> {
  const stale = await getDb().all<{ id: string; job_id: string | null }>(
    "SELECT id, job_id FROM maintenance_tasks WHERE instance_id = ? AND status = 'running' ORDER BY created_at ASC LIMIT ?",
    instanceId,
    limit,
  );
  const cleared: string[] = [];
  for (const row of stale) {
    // Compare against the job the task recorded; a missing job_id means the
    // task has no backer at all.
    const stillRunning = row.job_id
      ? await getDb().get<{ id: string }>(
          "SELECT id FROM jobs WHERE id = ? AND status IN ('queued','running')",
          row.job_id,
        )
      : null;
    if (!stillRunning) {
      await finishMaintenanceTask(row.id, "failed", "This operation was interrupted and did not finish", {
        note: "Its background job no longer exists",
      });
      cleared.push(row.id);
    }
  }
  return cleared;
}

/** Same as above for every instance; used once at startup. */
export async function clearAllStaleMaintenanceTasks(): Promise<string[]> {
  const ids = await getDb().all<{ instance_id: string }>(
    "SELECT DISTINCT instance_id FROM maintenance_tasks WHERE status = 'running'",
  );
  const cleared: string[] = [];
  for (const row of ids) cleared.push(...(await clearStaleMaintenanceTasks(row.instance_id)));
  return cleared;
}

export async function listMaintenanceTasks(instanceId: string, limit = 100): Promise<MaintenanceTaskRow[]> {
  return getDb().all<MaintenanceTaskRow>(
    "SELECT * FROM maintenance_tasks WHERE instance_id = ? ORDER BY created_at DESC LIMIT ?",
    instanceId,
    limit,
  );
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
