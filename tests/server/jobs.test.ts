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
  beforeEach(async () => await freshDb());

  test("claiming respects priority and marks jobs running", async () => {
    const low = await enqueueJob({ type: "test.low", priority: 200 });
    const high = await enqueueJob({ type: "test.high", priority: 10 });
    const claimed = await claimNextJob("w1", 5);
    expect(claimed?.id).toBe(high.id);
    expect(claimed?.status).toBe("running");
    expect(claimed?.attempts).toBe(1);
    await completeJob(high.id, { ok: true });
    const next = await claimNextJob("w1", 5);
    expect(next?.id).toBe(low.id);
    expect(await claimNextJob("w1", 5)).toBeNull();
    void low;
  });

  test("jobs for the same instance are serialized", async () => {
    // jobs.instance_id is a real foreign key; enqueue against a live instance.
    const userId = await insertUserDirect("jobs-serialize@example.test");
    const instance = await createInstanceRow({
      userId,
      name: "Serialize",
      slug: "serialize-tourn",
      version: config.defaultTabbycatVersion,
      rounds: 4,
      dir: "/tmp/serialize-tourn",
    });
    const a = await enqueueJob({ type: "test.a", instanceId: instance.id });
    await enqueueJob({ type: "test.b", instanceId: instance.id });
    const first = await claimNextJob("w1", 5);
    expect(first?.id).toBe(a.id);
    // Second job for the same instance must not be claimed while the first runs.
    expect(await claimNextJob("w1", 5)).toBeNull();
    await completeJob(a.id, {});
    const second = await claimNextJob("w1", 5);
    expect(second).not.toBeNull();
  });

  test("a job cannot reference an instance that does not exist", async () => {
    await expect(
      enqueueJob({ type: "instance.redeploy", instanceId: "ins_missing" }),
    ).rejects.toThrow("no longer exists");
    const count = await getDb().query("SELECT COUNT(*) AS c FROM jobs").get() as { c: number };
    expect(count.c).toBe(0);
  });

  test("global concurrency cap is enforced", async () => {
    await enqueueJob({ type: "t1" });
    await enqueueJob({ type: "t2" });
    expect(await claimNextJob("w1", 1)).not.toBeNull();
    expect(await claimNextJob("w2", 1)).toBeNull();
  });

  test("failed jobs retry until max attempts, then fail permanently", async () => {
    const job = await enqueueJob({ type: "test.retry", maxAttempts: 2 });
    await claimNextJob("w1", 5);
    expect(await failJob(job.id, "first failure")).toBe("queued");
    const retried = (await getJob(job.id))!;
    expect(retried.status).toBe("queued");
    expect(retried.attempts).toBe(1);
    // Not yet runnable (backoff).
    expect(await claimNextJob("w1", 5)).toBeNull();
    await getDb().query("UPDATE jobs SET run_at = ? WHERE id = ?").run(now() - 1, job.id);
    await claimNextJob("w1", 5);
    expect(await failJob(job.id, "second failure")).toBe("failed");
    expect((await getJob(job.id))!.status).toBe("failed");
    expect((await getJob(job.id))!.error).toContain("second failure");
  });

  test("queued jobs can be canceled; running jobs cannot", async () => {
    const job = await enqueueJob({ type: "test.cancel" });
    expect(await cancelJob(job.id)).toBe(true);
    expect((await getJob(job.id))!.status).toBe("canceled");
    const running = await enqueueJob({ type: "test.cancel2" });
    await claimNextJob("w1", 5);
    expect(await cancelJob(running.id)).toBe(false);
  });

  test("interrupted jobs are recovered after a restart", async () => {
    const job = await enqueueJob({ type: "test.recover", maxAttempts: 1 });
    await claimNextJob("w1", 5);
    // Simulate a dead worker: stale heartbeat.
    await getDb().query("UPDATE jobs SET heartbeat_at = ? WHERE id = ?").run(now() - 10 * 60_000, job.id);
    const result = await recoverInterruptedJobs();
    expect(result.failed).toBe(1);
    const row = (await getJob(job.id))!;
    expect(row.status).toBe("failed");
    expect(row.error).toContain("restart");
  });

  test("job events are persisted and streamable by cursor", async () => {
    const job = await enqueueJob({ type: "test.events" });
    await appendEvent(job.id, "first", { step: "one" });
    await appendEvent(job.id, "second", { level: "error", step: "two" });
    const events = await listEvents(job.id);
    expect(events.length).toBe(2);
    expect(events[0]!.message).toBe("first");
    expect(events[1]!.level).toBe("error");
    const after = await listEvents(job.id, events[0]!.id);
    expect(after.length).toBe(1);
    expect(after[0]!.message).toBe("second");
  });

  test("scheduler enqueues health checks for due schedules and advances next run", async () => {
    const nowMs = now();
    await getDb().query(
        `INSERT INTO schedules (id, instance_id, kind, enabled, interval_minutes, next_run_at, last_run_at, created_at)
         VALUES ('sch_test', NULL, 'health_check', 1, 5, ?, NULL, ?)`,
      )
      .run(nowMs - 1000, nowMs);
    await runScheduler();
    const jobs = await getDb().query("SELECT * FROM jobs WHERE type = 'maintenance.health_check'").all() as { id: string }[];
    expect(jobs.length).toBe(1);
    const schedule = await getDb().query("SELECT * FROM schedules WHERE id = 'sch_test'").get() as { next_run_at: number };
    expect(schedule.next_run_at).toBeGreaterThan(nowMs);
    // Running again must not double-enqueue while the first is queued.
    await getDb().query("UPDATE schedules SET next_run_at = ? WHERE id = 'sch_test'").run(nowMs - 1000);
    await runScheduler();
    const still = await getDb().query("SELECT COUNT(*) AS c FROM jobs WHERE type = 'maintenance.health_check'").get() as { c: number };
    expect(still.c).toBe(1);
  });

  test("scheduled backups are attributed to the instance owner, not to a blank user", async () => {
    // Regression: the scheduler used to enqueue maintenance.backup jobs with
    // ownerId NULL, and the handler then wrote "" into backups.user_id (NOT
    // NULL, FK to users). Every scheduled backup failed with
    // "FOREIGN KEY constraint failed" on every run.
    const userId = await insertUserDirect("scheduled-backup-owner@example.test");
    const instance = await createInstanceRow({
      userId,
      name: "Scheduled",
      slug: "scheduled-tourn",
      version: config.defaultTabbycatVersion,
      rounds: 4,
      dir: "/tmp/scheduled-tourn",
    });
    await updateInstance(instance.id, { status: "running" });
    await getDb().query(
        `INSERT INTO schedules (id, instance_id, kind, enabled, interval_minutes, next_run_at, last_run_at, created_at)
         VALUES ('sch_backup', ?, 'backup', 1, 1440, ?, NULL, ?)`,
      )
      .run(instance.id, now() - 1000, now());
    await runScheduler();
    const job = await getDb().query("SELECT * FROM jobs WHERE type = 'maintenance.backup' AND instance_id = ?")
      .get(instance.id) as { owner_id: string | null } | undefined;
    expect(job).toBeDefined();
    expect(job!.owner_id).toBe(userId);
  });

  test("resolveJobOwner falls back to the instance owner for ownerless jobs", async () => {
    const owner = { user_id: "usr_instance_owner" };
    expect(resolveJobOwner("usr_job", owner)).toBe("usr_job");
    // Ownerless scheduled jobs take the instance owner so FK-required rows
    // (backups.user_id) can be written.
    expect(resolveJobOwner(null, owner)).toBe("usr_instance_owner");
    expect(resolveJobOwner(undefined, owner)).toBe("usr_instance_owner");
    expect(resolveJobOwner(null, null)).toBe("");
  });
});
