import { beforeEach, describe, expect, test } from "bun:test";
import {
  appendEvent,
  cancelJob,
  claimNextJob,
  completeJob,
  enqueueJob,
  failJob,
  getJob,
  listEvents,
  recoverInterruptedJobs,
} from "../../src/server/jobs/queue";
import { runScheduler } from "../../src/server/jobs/worker";
import { resolveJobOwner } from "../../src/server/jobs/handlers";
import { getDb, now } from "../../src/server/db";
import { config } from "../../src/server/config";
import { createInstanceRow, updateInstance } from "../../src/server/instances/service";
import { freshDb, insertUserDirect } from "./helpers";

describe("job queue", () => {
  beforeEach(() => freshDb());

  test("claiming respects priority and marks jobs running", () => {
    const low = enqueueJob({ type: "test.low", priority: 200 });
    const high = enqueueJob({ type: "test.high", priority: 10 });
    const claimed = claimNextJob("w1", 5);
    expect(claimed?.id).toBe(high.id);
    expect(claimed?.status).toBe("running");
    expect(claimed?.attempts).toBe(1);
    completeJob(high.id, { ok: true });
    const next = claimNextJob("w1", 5);
    expect(next?.id).toBe(low.id);
    expect(claimNextJob("w1", 5)).toBeNull();
    void low;
  });

  test("jobs for the same instance are serialized", () => {
    // jobs.instance_id is a real foreign key; enqueue against a live instance.
    const userId = insertUserDirect("jobs-serialize@example.test");
    const instance = createInstanceRow({
      userId,
      name: "Serialize",
      slug: "serialize-tourn",
      version: config.defaultTabbycatVersion,
      rounds: 4,
      dir: "/tmp/serialize-tourn",
    });
    const a = enqueueJob({ type: "test.a", instanceId: instance.id });
    enqueueJob({ type: "test.b", instanceId: instance.id });
    const first = claimNextJob("w1", 5);
    expect(first?.id).toBe(a.id);
    // Second job for the same instance must not be claimed while the first runs.
    expect(claimNextJob("w1", 5)).toBeNull();
    completeJob(a.id, {});
    const second = claimNextJob("w1", 5);
    expect(second).not.toBeNull();
  });

  test("global concurrency cap is enforced", () => {
    enqueueJob({ type: "t1" });
    enqueueJob({ type: "t2" });
    expect(claimNextJob("w1", 1)).not.toBeNull();
    expect(claimNextJob("w2", 1)).toBeNull();
  });

  test("failed jobs retry until max attempts, then fail permanently", () => {
    const job = enqueueJob({ type: "test.retry", maxAttempts: 2 });
    claimNextJob("w1", 5);
    expect(failJob(job.id, "first failure")).toBe("queued");
    const retried = getJob(job.id)!;
    expect(retried.status).toBe("queued");
    expect(retried.attempts).toBe(1);
    // Not yet runnable (backoff).
    expect(claimNextJob("w1", 5)).toBeNull();
    getDb().query("UPDATE jobs SET run_at = ? WHERE id = ?").run(now() - 1, job.id);
    claimNextJob("w1", 5);
    expect(failJob(job.id, "second failure")).toBe("failed");
    expect(getJob(job.id)!.status).toBe("failed");
    expect(getJob(job.id)!.error).toContain("second failure");
  });

  test("queued jobs can be canceled; running jobs cannot", () => {
    const job = enqueueJob({ type: "test.cancel" });
    expect(cancelJob(job.id)).toBe(true);
    expect(getJob(job.id)!.status).toBe("canceled");
    const running = enqueueJob({ type: "test.cancel2" });
    claimNextJob("w1", 5);
    expect(cancelJob(running.id)).toBe(false);
  });

  test("interrupted jobs are recovered after a restart", () => {
    const job = enqueueJob({ type: "test.recover", maxAttempts: 1 });
    claimNextJob("w1", 5);
    // Simulate a dead worker: stale heartbeat.
    getDb().query("UPDATE jobs SET heartbeat_at = ? WHERE id = ?").run(now() - 10 * 60_000, job.id);
    const result = recoverInterruptedJobs();
    expect(result.failed).toBe(1);
    const row = getJob(job.id)!;
    expect(row.status).toBe("failed");
    expect(row.error).toContain("restart");
  });

  test("job events are persisted and streamable by cursor", () => {
    const job = enqueueJob({ type: "test.events" });
    appendEvent(job.id, "first", { step: "one" });
    appendEvent(job.id, "second", { level: "error", step: "two" });
    const events = listEvents(job.id);
    expect(events.length).toBe(2);
    expect(events[0]!.message).toBe("first");
    expect(events[1]!.level).toBe("error");
    const after = listEvents(job.id, events[0]!.id);
    expect(after.length).toBe(1);
    expect(after[0]!.message).toBe("second");
  });

  test("scheduler enqueues health checks for due schedules and advances next run", () => {
    const nowMs = now();
    getDb()
      .query(
        `INSERT INTO schedules (id, instance_id, kind, enabled, interval_minutes, next_run_at, last_run_at, created_at)
         VALUES ('sch_test', NULL, 'health_check', 1, 5, ?, NULL, ?)`,
      )
      .run(nowMs - 1000, nowMs);
    runScheduler();
    const jobs = getDb().query("SELECT * FROM jobs WHERE type = 'maintenance.health_check'").all() as { id: string }[];
    expect(jobs.length).toBe(1);
    const schedule = getDb().query("SELECT * FROM schedules WHERE id = 'sch_test'").get() as { next_run_at: number };
    expect(schedule.next_run_at).toBeGreaterThan(nowMs);
    // Running again must not double-enqueue while the first is queued.
    getDb().query("UPDATE schedules SET next_run_at = ? WHERE id = 'sch_test'").run(nowMs - 1000);
    runScheduler();
    const still = getDb().query("SELECT COUNT(*) AS c FROM jobs WHERE type = 'maintenance.health_check'").get() as { c: number };
    expect(still.c).toBe(1);
  });

  test("scheduled backups are attributed to the instance owner, not to a blank user", () => {
    // Regression: the scheduler used to enqueue maintenance.backup jobs with
    // ownerId NULL, and the handler then wrote "" into backups.user_id (NOT
    // NULL, FK to users). Every scheduled backup failed with
    // "FOREIGN KEY constraint failed" on every run.
    const userId = insertUserDirect("scheduled-backup-owner@example.test");
    const instance = createInstanceRow({
      userId,
      name: "Scheduled",
      slug: "scheduled-tourn",
      version: config.defaultTabbycatVersion,
      rounds: 4,
      dir: "/tmp/scheduled-tourn",
    });
    updateInstance(instance.id, { status: "running" });
    getDb()
      .query(
        `INSERT INTO schedules (id, instance_id, kind, enabled, interval_minutes, next_run_at, last_run_at, created_at)
         VALUES ('sch_backup', ?, 'backup', 1, 1440, ?, NULL, ?)`,
      )
      .run(instance.id, now() - 1000, now());
    runScheduler();
    const job = getDb()
      .query("SELECT * FROM jobs WHERE type = 'maintenance.backup' AND instance_id = ?")
      .get(instance.id) as { owner_id: string | null } | undefined;
    expect(job).toBeDefined();
    expect(job!.owner_id).toBe(userId);
  });

  test("resolveJobOwner falls back to the instance owner for ownerless jobs", () => {
    const owner = { user_id: "usr_instance_owner" };
    expect(resolveJobOwner("usr_job", owner)).toBe("usr_job");
    // Ownerless scheduled jobs take the instance owner so FK-required rows
    // (backups.user_id) can be written.
    expect(resolveJobOwner(null, owner)).toBe("usr_instance_owner");
    expect(resolveJobOwner(undefined, owner)).toBe("usr_instance_owner");
    expect(resolveJobOwner(null, null)).toBe("");
  });
});
