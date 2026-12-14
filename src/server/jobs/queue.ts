import { getDb, json, now, parseJson, transaction } from "../db";
import { config } from "../config";
import { newId } from "../lib/ids";
import { redact } from "../lib/logger";
import { notFound } from "../lib/errors";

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
  lease_expires_at: number | null;
  locked_by: string | null;
  idempotency_key: string | null;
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
  /**
   * A stable key for an action that must not happen twice (for example
   * "deploy:<instanceId>"). Repeating it returns the existing active job.
   */
  idempotencyKey?: string;
}

const LEASE_MS = 60_000;

export async function enqueueJob(opts: EnqueueOptions): Promise<JobRow> {
  const id = newId("job");
  const ts = now();
  try {
    return await transaction(async (tx) => {
      // A restart can reconcile a tournament that another request (or a test
      // cleanup) has just removed. Check the parent in the same transaction as
      // the insert, so the foreign key never fails with a raw 23503 error.
      if (opts.instanceId) {
        const instance = await tx.get<{ id: string }>(
          "SELECT id FROM instances WHERE id = ?",
          opts.instanceId,
        );
        if (!instance) throw notFound("The tournament for this job no longer exists");
      }
      const row = await tx.get<JobRow>(
        `INSERT INTO jobs (id, type, owner_id, instance_id, status, priority, attempts, max_attempts,
          run_at, started_at, finished_at, heartbeat_at, lease_expires_at, locked_by, idempotency_key,
          error, payload, result, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'queued', ?, 0, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, NULL, ?, NULL, ?, ?)
         ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
         RETURNING *`,
        id,
        opts.type,
        opts.ownerId ?? null,
        opts.instanceId ?? null,
        opts.priority ?? 100,
        Math.max(1, opts.maxAttempts ?? 1),
        opts.runAt ?? ts,
        opts.idempotencyKey ?? null,
        json(opts.payload ?? {}),
        ts,
        ts,
      );
      if (row) return row;

      // A duplicate was refused by the unique indexes. Return the active job
      // that already covers this action instead of creating a second one.
      const active = opts.idempotencyKey
        ? await tx.get<JobRow>(
            "SELECT * FROM jobs WHERE idempotency_key = ? AND status IN ('queued','running')",
            opts.idempotencyKey,
          )
        : await tx.get<JobRow>(
            `SELECT * FROM jobs WHERE instance_id = ? AND type = ? AND status IN ('queued','running')
             ORDER BY created_at LIMIT 1`,
            opts.instanceId ?? null,
            opts.type,
          );
      if (active) return active;
      throw new Error("Could not queue the job.");
    });
  } catch (err) {
    if ((err as { code?: string }).code !== "23505") throw err;
  }

  // Another request inserted the same idempotency key between our read and
  // insert. Return the active row it created.
  const active = opts.idempotencyKey
    ? await getDb().get<JobRow>(
        "SELECT * FROM jobs WHERE idempotency_key = ? AND status IN ('queued','running')",
        opts.idempotencyKey,
      )
    : await getDb().get<JobRow>(
        `SELECT * FROM jobs WHERE instance_id = ? AND type = ? AND status IN ('queued','running')
         ORDER BY created_at LIMIT 1`,
        opts.instanceId ?? null,
        opts.type,
      );
  if (active) return active;
  throw new Error("Could not queue the job.");
}

export async function getJob(id: string): Promise<JobRow | null> {
  return getDb().get<JobRow>("SELECT * FROM jobs WHERE id = ?", id);
}

export async function listJobsForInstance(instanceId: string, limit = 50): Promise<JobRow[]> {
  return getDb().all<JobRow>(
    "SELECT * FROM jobs WHERE instance_id = ? ORDER BY created_at DESC LIMIT ?",
    instanceId,
    limit,
  );
}

export async function listEvents(jobId: string, afterId = 0, limit = 500): Promise<JobEventRow[]> {
  return getDb().all<JobEventRow>(
    "SELECT * FROM job_events WHERE job_id = ? AND id > ? ORDER BY id ASC LIMIT ?",
    jobId,
    afterId,
    limit,
  );
}

// A per-process cache of how many lines a job has written. It is only an
// optimisation for the log limit; the database remains the record, and a
// restart recounts from it.
let eventCounts = new Map<string, number>();

export async function appendEvent(
  jobId: string,
  message: string,
  opts: { level?: JobEventRow["level"]; step?: string } = {},
): Promise<void> {
  const count = eventCounts.get(jobId) ?? 0;
  if (count === 0) {
    const row = await getDb().get<{ c: number }>("SELECT COUNT(*) AS c FROM job_events WHERE job_id = ?", jobId);
    eventCounts.set(jobId, Number(row?.c ?? 0));
  }
  const current = eventCounts.get(jobId)!;
  if (current >= config.logLineLimit) {
    if (current === config.logLineLimit) {
      await getDb().run(
        "INSERT INTO job_events (job_id, ts, level, step, message) VALUES (?, ?, 'warning', ?, ?)",
        jobId,
        now(),
        opts.step ?? "",
        "Output truncated: job log limit reached",
      );
      eventCounts.set(jobId, current + 1);
    }
    return;
  }
  // Job logs are shown in the browser, so anything that looks like a secret is
  // removed before it is stored.
  const safe = String(redact(message.slice(0, 4000)));
  await getDb().run(
    "INSERT INTO job_events (job_id, ts, level, step, message) VALUES (?, ?, ?, ?, ?)",
    jobId,
    now(),
    opts.level ?? "info",
    opts.step ?? "",
    safe,
  );
  eventCounts.set(jobId, current + 1);
}

export function clearEventCache(jobId: string): void {
  eventCounts.delete(jobId);
}

/**
 * Claim the next runnable job atomically.
 *
 * `FOR UPDATE SKIP LOCKED` lets several workers (even in different processes)
 * race for work without blocking or taking the same row. Jobs for one instance
 * are serialized, and the global running count is capped. The claim also sets a
 * lease, so a worker that dies leaves the job recoverable.
 */
export async function claimNextJob(workerId: string, maxRunning: number): Promise<JobRow | null> {
  return transaction(async (tx) => {
    return tx.get<JobRow>(
      `WITH candidate AS (
         SELECT j.id FROM jobs j
         WHERE j.status = 'queued' AND j.run_at <= ?
           AND (j.instance_id IS NULL OR NOT EXISTS (
             SELECT 1 FROM jobs r WHERE r.instance_id = j.instance_id AND r.status = 'running'
           ))
           AND (SELECT COUNT(*) FROM jobs WHERE status = 'running') < ?
         ORDER BY j.priority ASC, j.run_at ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       UPDATE jobs SET status = 'running', locked_by = ?, attempts = attempts + 1,
         started_at = COALESCE(started_at, ?), heartbeat_at = ?, lease_expires_at = ?, updated_at = ?
       WHERE id = (SELECT id FROM candidate)
       RETURNING *`,
      now(),
      maxRunning,
      workerId,
      now(),
      now(),
      now() + LEASE_MS,
      now(),
    );
  });
}

export async function heartbeatJob(id: string): Promise<void> {
  await getDb().run(
    "UPDATE jobs SET heartbeat_at = ?, lease_expires_at = ?, updated_at = ? WHERE id = ? AND status = 'running'",
    now(),
    now() + LEASE_MS,
    now(),
    id,
  );
}

export async function completeJob(id: string, result: unknown): Promise<void> {
  await getDb().run(
    `UPDATE jobs SET status = 'succeeded', finished_at = ?, updated_at = ?, result = ?,
       error = NULL, locked_by = NULL, lease_expires_at = NULL WHERE id = ?`,
    now(),
    now(),
    json(result ?? null),
    id,
  );
  clearEventCache(id);
}

export async function failJob(
  id: string,
  error: string,
  opts: { retryDelayMs?: number } = {},
): Promise<"failed" | "queued"> {
  const job = await getJob(id);
  if (!job) return "failed";
  const canRetry = job.attempts < job.max_attempts;
  if (canRetry) {
    await getDb().run(
      `UPDATE jobs SET status = 'queued', run_at = ?, error = ?, locked_by = NULL,
         lease_expires_at = NULL, updated_at = ? WHERE id = ?`,
      now() + (opts.retryDelayMs ?? 30_000),
      error.slice(0, 4000),
      now(),
      id,
    );
    clearEventCache(id);
    return "queued";
  }
  await getDb().run(
    `UPDATE jobs SET status = 'failed', finished_at = ?, updated_at = ?, error = ?,
       locked_by = NULL, lease_expires_at = NULL WHERE id = ?`,
    now(),
    now(),
    error.slice(0, 4000),
    id,
  );
  clearEventCache(id);
  return "failed";
}

export async function cancelJob(id: string): Promise<boolean> {
  const changed = await getDb().run(
    "UPDATE jobs SET status = 'canceled', finished_at = ?, updated_at = ? WHERE id = ? AND status = 'queued'",
    now(),
    now(),
    id,
  );
  if (changed > 0) {
    clearEventCache(id);
    return true;
  }
  return false;
}

/**
 * Requeue or fail jobs whose lease expired, for example after a crash.
 *
 * The update is conditional on the job still being running with the same stale
 * heartbeat, so two recovering processes cannot both change it. Jobs this
 * process still owns are excluded and never touched.
 */
export async function recoverInterruptedJobs(opts: { excludeIds?: Set<string>; staleMs?: number } = {}): Promise<{
  requeued: number;
  failed: number;
}> {
  // At boot nothing can still be in flight in this process, so the caller asks
  // for 0 and a job interrupted a second before the restart is recovered at
  // once instead of waiting out the heartbeat window.
  const staleMs = opts.staleMs ?? 90_000;
  const cutoff = now() - staleMs;
  const excluded = [...(opts.excludeIds ?? [])];
  const stale = await getDb().all<JobRow>(
    `SELECT * FROM jobs
     WHERE status = 'running'
       AND (heartbeat_at IS NULL OR heartbeat_at <= ? OR lease_expires_at IS NULL OR lease_expires_at <= ?)
       AND NOT (id = ANY(?::text[]))
     ORDER BY created_at`,
    cutoff,
    now(),
    excluded,
  );
  let requeued = 0;
  let failed = 0;
  for (const job of stale) {
    if (job.attempts < job.max_attempts) {
      const changed = await getDb().run(
        `UPDATE jobs SET status = 'queued', run_at = ?, locked_by = NULL, lease_expires_at = NULL,
           updated_at = ?, error = ?
         WHERE id = ? AND status = 'running' AND (heartbeat_at IS NULL OR heartbeat_at <= ?)`,
        now(),
        now(),
        "Recovered after application restart",
        job.id,
        cutoff,
      );
      if (changed > 0) requeued++;
    } else {
      const changed = await getDb().run(
        `UPDATE jobs SET status = 'failed', finished_at = ?, locked_by = NULL, lease_expires_at = NULL,
           updated_at = ?, error = ?
         WHERE id = ? AND status = 'running' AND (heartbeat_at IS NULL OR heartbeat_at <= ?)`,
        now(),
        now(),
        "Interrupted by application restart",
        job.id,
        cutoff,
      );
      if (changed > 0) failed++;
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
