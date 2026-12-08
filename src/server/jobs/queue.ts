import { getDb, json, now, parseJson } from "../db";
import { config } from "../config";
import { newId } from "../lib/ids";
import { redact } from "../lib/logger";

export type JobStatus = "queued" | "running" | "succeeded" | "failed" | "canceled";

export interface JobRow {
  id: string;
  type: string;
  owner_id: string | null;
  instance_id: string | null;
  status: JobStatus;
  priority: number;
  attempts: number;
  max_attempts: number;
  run_at: number;
  started_at: number | null;
  finished_at: number | null;
  heartbeat_at: number | null;
  locked_by: string | null;
  error: string | null;
  payload: string;
  result: string | null;
  created_at: number;
  updated_at: number;
}

export interface JobEventRow {
  id: number;
  job_id: string;
  ts: number;
  level: "debug" | "info" | "warning" | "error";
  step: string;
  message: string;
}

export interface EnqueueOptions {
  type: string;
  ownerId?: string | null;
  instanceId?: string | null;
  payload?: Record<string, unknown>;
  priority?: number;
  runAt?: number;
  maxAttempts?: number;
}

export function enqueueJob(opts: EnqueueOptions): JobRow {
  const id = newId("job");
  const ts = now();
  getDb()
    .query(
      `INSERT INTO jobs (id, type, owner_id, instance_id, status, priority, attempts, max_attempts,
        run_at, started_at, finished_at, heartbeat_at, locked_by, error, payload, result, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'queued', ?, 0, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, NULL, ?, ?)`,
    )
    .run(
      id,
      opts.type,
      opts.ownerId ?? null,
      opts.instanceId ?? null,
      opts.priority ?? 100,
      Math.max(1, opts.maxAttempts ?? 1),
      opts.runAt ?? ts,
      json(opts.payload ?? {}),
      ts,
      ts,
    );
  return getJob(id)!;
}

export function getJob(id: string): JobRow | null {
  return (getDb().query("SELECT * FROM jobs WHERE id = ?").get(id) as JobRow | undefined) ?? null;
}

export function listJobsForInstance(instanceId: string, limit = 50): JobRow[] {
  return getDb()
    .query("SELECT * FROM jobs WHERE instance_id = ? ORDER BY created_at DESC LIMIT ?")
    .all(instanceId, limit) as JobRow[];
}

export function listEvents(jobId: string, afterId = 0, limit = 500): JobEventRow[] {
  return getDb()
    .query("SELECT * FROM job_events WHERE job_id = ? AND id > ? ORDER BY id ASC LIMIT ?")
    .all(jobId, afterId, limit) as JobEventRow[];
}

let eventCounts = new Map<string, number>();

export function appendEvent(
  jobId: string,
  message: string,
  opts: { level?: JobEventRow["level"]; step?: string } = {},
): void {
  const count = eventCounts.get(jobId) ?? 0;
  if (count === 0) {
    const row = getDb().query("SELECT COUNT(*) AS c FROM job_events WHERE job_id = ?").get(jobId) as { c: number };
    eventCounts.set(jobId, row.c);
  }
  const current = eventCounts.get(jobId)!;
  if (current >= config.logLineLimit) {
    if (current === config.logLineLimit) {
      getDb()
        .query("INSERT INTO job_events (job_id, ts, level, step, message) VALUES (?, ?, 'warning', ?, ?)")
        .run(jobId, now(), opts.step ?? "", "Output truncated: job log limit reached");
      eventCounts.set(jobId, current + 1);
    }
    return;
  }
  // Job logs are shown in the browser, so anything that looks like a secret is
  // removed before it is stored.
  const safe = String(redact(message.slice(0, 4000)));
  getDb()
    .query("INSERT INTO job_events (job_id, ts, level, step, message) VALUES (?, ?, ?, ?, ?)")
    .run(jobId, now(), opts.level ?? "info", opts.step ?? "", safe);
  eventCounts.set(jobId, current + 1);
}

export function clearEventCache(jobId: string): void {
  eventCounts.delete(jobId);
}

/**
 * Claim the next runnable job. Jobs for an instance are serialized: a job with
 * an instance_id is only claimed when no other job for that instance is
 * running. Global concurrency is capped by maxRunning.
 */
export function claimNextJob(workerId: string, maxRunning: number): JobRow | null {
  const db = getDb();
  const claim = db.query(
    `UPDATE jobs SET status = 'running', locked_by = ?, attempts = attempts + 1,
       started_at = COALESCE(started_at, ?), heartbeat_at = ?, updated_at = ?
     WHERE id = (
       SELECT j.id FROM jobs j
       WHERE j.status = 'queued' AND j.run_at <= ?
         AND (j.instance_id IS NULL OR NOT EXISTS (
           SELECT 1 FROM jobs r WHERE r.instance_id = j.instance_id AND r.status = 'running'
         ))
         AND (SELECT COUNT(*) FROM jobs WHERE status = 'running') < ?
       ORDER BY j.priority ASC, j.run_at ASC
       LIMIT 1
     )
     RETURNING *`,
  );
  const row = claim.get(workerId, now(), now(), now(), now(), maxRunning) as JobRow | undefined;
  return row ?? null;
}

export function heartbeatJob(id: string): void {
  getDb().query("UPDATE jobs SET heartbeat_at = ?, updated_at = ? WHERE id = ?").run(now(), now(), id);
}

export function completeJob(id: string, result: unknown): void {
  getDb()
    .query("UPDATE jobs SET status = 'succeeded', finished_at = ?, updated_at = ?, result = ?, error = NULL, locked_by = NULL WHERE id = ?")
    .run(now(), now(), json(result ?? null), id);
  clearEventCache(id);
}

export function failJob(id: string, error: string, opts: { retryDelayMs?: number } = {}): "failed" | "queued" {
  const job = getJob(id);
  if (!job) return "failed";
  const canRetry = job.attempts < job.max_attempts;
  if (canRetry) {
    getDb()
      .query("UPDATE jobs SET status = 'queued', run_at = ?, error = ?, locked_by = NULL, updated_at = ? WHERE id = ?")
      .run(now() + (opts.retryDelayMs ?? 30_000), error.slice(0, 4000), now(), id);
    clearEventCache(id);
    return "queued";
  }
  getDb()
    .query("UPDATE jobs SET status = 'failed', finished_at = ?, updated_at = ?, error = ?, locked_by = NULL WHERE id = ?")
    .run(now(), now(), error.slice(0, 4000), id);
  clearEventCache(id);
  return "failed";
}

export function cancelJob(id: string): boolean {
  const res = getDb()
    .query("UPDATE jobs SET status = 'canceled', finished_at = ?, updated_at = ? WHERE id = ? AND status = 'queued'")
    .run(now(), now(), id);
  if (res.changes > 0) {
    clearEventCache(id);
    return true;
  }
  return false;
}

/**
 * Requeue or fail jobs that were left running by a previous process.
 *
 * Runs both at boot and periodically, so a job orphaned by a crash or restart
 * is recovered within a minute instead of staying "running" until the next
 * boot. `running` lists job ids owned by this process and still in flight; they
 * are never touched even if their heartbeat lags during a long quiet step.
 */
export function recoverInterruptedJobs(opts: { excludeIds?: Set<string>; staleMs?: number } = {}): {
  requeued: number;
  failed: number;
} {
  // At boot nothing can still be in flight in this process, so the caller asks
  // for 0 and a job interrupted a second before the restart is recovered at
  // once instead of waiting out the heartbeat window.
  const staleMs = opts.staleMs ?? 90_000;
  const cutoff = now() - staleMs;
  const db = getDb();
  const rows = db
    .query("SELECT * FROM jobs WHERE status = 'running' AND (heartbeat_at IS NULL OR heartbeat_at <= ?)")
    .all(cutoff) as JobRow[];
  let requeued = 0;
  let failed = 0;
  for (const job of rows) {
    if (opts.excludeIds?.has(job.id)) continue;
    if (job.attempts < job.max_attempts) {
      db.query("UPDATE jobs SET status = 'queued', run_at = ?, locked_by = NULL, updated_at = ?, error = ? WHERE id = ?")
        .run(now(), now(), "Recovered after application restart", job.id);
      requeued++;
    } else {
      db.query("UPDATE jobs SET status = 'failed', finished_at = ?, locked_by = NULL, updated_at = ?, error = ? WHERE id = ?")
        .run(now(), now(), "Interrupted by application restart", job.id);
      failed++;
    }
    clearEventCache(job.id);
  }
  return { requeued, failed };
}

export function payloadOf<P = Record<string, unknown>>(job: JobRow): P {
  return parseJson<P>(job.payload, {} as P);
}

export function toJobDto(job: JobRow) {
  return {
    id: job.id,
    type: job.type,
    ownerId: job.owner_id,
    instanceId: job.instance_id,
    status: job.status,
    attempts: job.attempts,
    maxAttempts: job.max_attempts,
    runAt: job.run_at,
    startedAt: job.started_at,
    finishedAt: job.finished_at,
    error: job.error,
    result: job.result ? parseJson<unknown>(job.result, null) : null,
    createdAt: job.created_at,
    updatedAt: job.updated_at,
  };
}
