import { config } from "../config";
import { createLogger } from "../lib/logger";
import { getDb, now } from "../db";
import { newId } from "../lib/ids";
import {
  appendEvent,
  claimNextJob,
  completeJob,
  enqueueJob,
  failJob,
  heartbeatJob,
  payloadOf,
  recoverInterruptedJobs,
  type JobRow,
} from "./queue";
import { handlers } from "./handlers";

const log = createLogger("worker");

let workerId = `w-${newId("w").slice(2)}`;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let schedulerTimer: ReturnType<typeof setInterval> | null = null;
let recoveryTimer: ReturnType<typeof setInterval> | null = null;
const inFlight = new Set<string>();

export function startWorker(): void {
  if (pollTimer) return;
  // Nothing of ours is running yet: every "running" job belongs to a previous
  // process and is recovered immediately.
  runRecovery(0);
  pollTimer = setInterval(() => {
    void tick();
  }, config.jobPollIntervalMs);
  pollTimer.unref?.();
  // Jobs orphaned by a restart stay "running" with a stale heartbeat. Recover
  // them periodically rather than waiting for the next boot, but never touch
  // jobs this process is still executing.
  recoveryTimer = setInterval(() => runRecovery(), 30_000);
  recoveryTimer.unref?.();
  if (config.schedulerEnabled) {
    schedulerTimer = setInterval(() => {
      runScheduler();
    }, 15_000);
    schedulerTimer.unref?.();
    runScheduler();
  }
  log.info("job worker started", { workerId, concurrency: config.jobConcurrency });
}

function runRecovery(staleMs?: number): void {
  try {
    const recovered = recoverInterruptedJobs({ excludeIds: new Set(inFlight), staleMs });
    if (recovered.requeued || recovered.failed) {
      log.info("recovered interrupted jobs", recovered);
    }
  } catch (err) {
    log.error("interrupted-job recovery failed", { message: err instanceof Error ? err.message : String(err) });
  }
}

export function stopWorker(): void {
  if (pollTimer) clearInterval(pollTimer);
  if (schedulerTimer) clearInterval(schedulerTimer);
  if (recoveryTimer) clearInterval(recoveryTimer);
  pollTimer = null;
  schedulerTimer = null;
  recoveryTimer = null;
}

/**
 * Stop taking new work and give running jobs a moment to finish.
 *
 * Render sends SIGTERM before it stops a service. Jobs are resumable records,
 * not in-memory work items, so anything still running when the time is up is
 * put back in the queue with its attempt count untouched — the next boot picks
 * it up. Work that was already done inside the job may run again (a deploy is
 * idempotent; an import is guarded by the setup request state), which is why
 * the queue also refuses to run two jobs for one tournament at once.
 */
export async function stopWorkerAndDrain(timeoutMs = 8000): Promise<{ waited: number; requeued: number }> {
  stopWorker();
  const start = Date.now();
  while (inFlight.size > 0 && Date.now() - start < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const requeued = requeueInFlightJobs();
  log.info("job worker stopped", { waitedMs: Date.now() - start, requeued });
  return { waited: Date.now() - start, requeued };
}

/** Put this process's unfinished jobs back for the next process. */
export function requeueInFlightJobs(): number {
  let requeued = 0;
  for (const id of inFlight) {
    const res = getDb()
      .query(
        "UPDATE jobs SET status = 'queued', run_at = ?, locked_by = NULL, updated_at = ?, error = ? WHERE id = ? AND status = 'running'",
      )
      .run(now(), now(), "Interrupted by a server restart; queued again", id);
    requeued += res.changes;
    inFlight.delete(id);
  }
  return requeued;
}

async function tick(): Promise<void> {
  try {
    while (inFlight.size < config.jobConcurrency) {
      const job = claimNextJob(workerId, config.jobConcurrency);
      if (!job) return;
      inFlight.add(job.id);
      void runJob(job).finally(() => inFlight.delete(job.id));
    }
  } catch (err) {
    log.error("worker tick failed", { message: err instanceof Error ? err.message : String(err) });
  }
}

async function runJob(job: JobRow): Promise<void> {
  const handler = handlers[job.type];
  if (!handler) {
    failJob(job.id, `No handler registered for job type ${job.type}`);
    return;
  }
  log.info("job started", { jobId: job.id, type: job.type, instanceId: job.instance_id, attempt: job.attempts });
  appendEvent(job.id, `Job ${job.type} started`, { step: "job" });
  const hb = setInterval(() => heartbeatJob(job.id), 10_000);
  hb.unref?.();
  try {
    const result = await handler({
      job,
      payload: payloadOf(job),
      emit: (message, opts) => appendEvent(job.id, message, opts),
      heartbeat: () => heartbeatJob(job.id),
    });
    completeJob(job.id, result ?? {});
    appendEvent(job.id, "Job completed successfully", { step: "job" });
    log.info("job succeeded", { jobId: job.id, type: job.type });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const outcome = failJob(job.id, message);
    appendEvent(job.id, outcome === "queued" ? `Attempt failed, will retry: ${message}` : `Job failed: ${message}`, {
      level: "error",
      step: "job",
    });
    log.error("job failed", { jobId: job.id, type: job.type, message, outcome });
  } finally {
    clearInterval(hb);
  }
}

/** Enqueue scheduled work that is due. */
export function runScheduler(): void {
  try {
    const due = getDb()
      .query(
        `SELECT s.*, i.user_id AS owner_user_id FROM schedules s
         LEFT JOIN instances i ON i.id = s.instance_id
         WHERE s.enabled = 1 AND s.next_run_at <= ?
           AND (s.instance_id IS NULL OR (i.deleted_at IS NULL AND i.status IN ('running','error')))
         ORDER BY s.next_run_at ASC LIMIT 25`,
      )
      .all(now()) as {
      id: string;
      instance_id: string | null;
      kind: "health_check" | "backup";
      interval_minutes: number;
      owner_user_id: string | null;
    }[];

    for (const schedule of due) {
      const type = schedule.kind === "health_check" ? "maintenance.health_check" : "maintenance.backup";
      // Global schedules (instance_id NULL) must dedupe on NULL too:
      // `instance_id = NULL` never matches in SQLite.
      const pending =
        schedule.instance_id === null
          ? getDb()
              .query("SELECT id FROM jobs WHERE instance_id IS NULL AND type = ? AND status IN ('queued','running')")
              .get(type)
          : getDb()
              .query("SELECT id FROM jobs WHERE instance_id = ? AND type = ? AND status IN ('queued','running')")
              .get(schedule.instance_id, type);
      if (!pending) {
        enqueueJob({
          type,
          instanceId: schedule.instance_id,
          ownerId: schedule.owner_user_id ?? null,
          payload: schedule.kind === "backup" ? { kind: "scheduled", label: "scheduled daily backup" } : {},
          priority: 200,
          maxAttempts: 2,
        });
      }
      getDb()
        .query("UPDATE schedules SET last_run_at = ?, next_run_at = ? WHERE id = ?")
        .run(now(), now() + schedule.interval_minutes * 60_000, schedule.id);
    }
  } catch (err) {
    log.error("scheduler failed", { message: err instanceof Error ? err.message : String(err) });
  }
}
