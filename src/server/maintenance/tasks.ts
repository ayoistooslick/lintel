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
  getDb()
    .query("UPDATE maintenance_tasks SET status = ?, summary = COALESCE(?, summary), detail = ?, finished_at = ? WHERE id = ?")
    .run(status, summary ?? null, json(detail ?? {}), now(), id);
}

/** Clear stale in-progress maintenance tasks whose backing job no longer exists. */
export function clearStaleMaintenanceTasks(instanceId: string, limit = 50): string[] {
  const stale = getDb()
    .query("SELECT id FROM maintenance_tasks WHERE instance_id = ? AND status = 'running' ORDER BY created_at ASC LIMIT ?")
    .all(instanceId, limit) as { id: string }[];
  const cleared: string[] = [];
  for (const row of stale) {
    const stillRunning = getDb()
      .query("SELECT id FROM jobs WHERE id = ? AND status IN ('queued','running')").get(row.id) as { id: string } | undefined;
    if (!stillRunning) {
      finishMaintenanceTask(row.id, "failed", undefined, { note: "Backing job no longer exists; dropped" });
      cleared.push(row.id);
    }
  }
  return cleared;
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
