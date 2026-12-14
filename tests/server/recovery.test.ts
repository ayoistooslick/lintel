import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { enqueueJob, getJob, recoverInterruptedJobs } from "../../src/server/jobs/queue";
import { getDb, now } from "../../src/server/db";
import { config } from "../../src/server/config";
import { createInstanceRow, getInstance } from "../../src/server/instances/service";
import { reconcileInstances, reconcileOne } from "../../src/server/boot";
import { freshDb, insertUserDirect } from "./helpers";

async function markRunning(jobId: string, attempts = 1): Promise<void> {
  await getDb().query("UPDATE jobs SET status = 'running', attempts = ?, heartbeat_at = ?, started_at = ? WHERE id = ?")
    .run(attempts, now(), now(), jobId);
}

describe("interrupted job recovery", () => {
  beforeEach(async () => await freshDb());

  test("a restart recovers a job that was interrupted a moment ago", async () => {
    // The periodic recovery only touches jobs whose heartbeat is 90s stale, so
    // a job cut off by a restart would sit as \"running\" until then. Boot
    // recovery asks for staleMs 0 and picks it up immediately.
    const job = await enqueueJob({ type: "maintenance.backup", maxAttempts: 2 });
    await markRunning(job.id);
    const recovered = await recoverInterruptedJobs({ staleMs: 0 });
    expect(recovered.requeued).toBe(1);
    expect((await getJob(job.id))?.status).toBe("queued");
    expect((await getJob(job.id))?.error).toContain("Recovered after application restart");
  });

  test("work still running in this process is never stolen", async () => {
    const job = await enqueueJob({ type: "maintenance.health_check" });
    await markRunning(job.id);
    const recovered = await recoverInterruptedJobs({ excludeIds: new Set([job.id]), staleMs: 0 });
    expect(recovered.requeued).toBe(0);
    expect((await getJob(job.id))?.status).toBe("running");
  });

  test("a job with no attempts left is failed with a reason instead of retrying forever", async () => {
    const job = await enqueueJob({ type: "instance.deploy", maxAttempts: 1 });
    await markRunning(job.id, 1);
    const recovered = await recoverInterruptedJobs({ staleMs: 0 });
    expect(recovered.failed).toBe(1);
    expect((await getJob(job.id))?.status).toBe("failed");
    expect((await getJob(job.id))?.error).toContain("Interrupted by application restart");
  });

  test("recovery is idempotent: a second pass finds nothing left to do", async () => {
    const job = await enqueueJob({ type: "maintenance.backup", maxAttempts: 3 });
    await markRunning(job.id);
    expect((await recoverInterruptedJobs({ staleMs: 0 })).requeued).toBe(1);
    expect(await recoverInterruptedJobs({ staleMs: 0 })).toEqual({ requeued: 0, failed: 0 });
  });
});

describe("tournament recovery after a host restart", () => {
  beforeEach(async () => await freshDb());

  async function instanceFor(userId: string, slug: string, dir: string) {
    return await createInstanceRow({
      userId,
      name: "Recovery",
      slug,
      version: config.defaultTabbycatVersion,
      rounds: 3,
      dir,
    });
  }

  test("a tournament record whose files vanished enters recovery instead of pretending to run", async () => {
    const userId = await insertUserDirect("recovery-missing@example.test");
    const dir = mkdtempSync(path.join(tmpdir(), "lintel-missing-"));
    const instance = await instanceFor(userId, "recovery-missing", dir);
    await getDb().query("UPDATE instances SET status = 'running', pid = 999999 WHERE id = ?").run(instance.id);

    await reconcileInstances();

    const row = await getDb().query("SELECT status, last_error, health_status, pid FROM instances WHERE id = ?")
      .get(instance.id) as { status: string; last_error: string | null; health_status: string; pid: number | null };
    expect(row.status).toBe("recovering");
    expect(row.pid).toBeNull();
    expect(row.health_status).toBe("unknown");
    expect(row.last_error).toBeNull();
    const job = await getDb().query(
      "SELECT type, status FROM jobs WHERE instance_id = ? ORDER BY created_at DESC LIMIT 1",
    ).get(instance.id) as { type: string; status: string } | null;
    expect(job?.type).toBe("instance.redeploy");
    expect(job?.status).toBe("queued");
  });

  test("a tournament deleted after it was listed is skipped without a foreign-key error", async () => {
    const userId = await insertUserDirect("recovery-gone@example.test");
    const dir = mkdtempSync(path.join(tmpdir(), "lintel-gone-"));
    const instance = await instanceFor(userId, "recovery-gone", dir);
    const stale = (await getInstance(instance.id))!;
    await getDb().query("DELETE FROM instances WHERE id = ?").run(instance.id);

    await reconcileOne(stale);

    const count = await getDb().query("SELECT COUNT(*) AS c FROM jobs").get() as { c: number };
    expect(count.c).toBe(0);
  });

  test("a later filesystem loss can queue recovery after an earlier recovery succeeded", async () => {
    const userId = await insertUserDirect("recovery-repeat@example.test");
    const dir = mkdtempSync(path.join(tmpdir(), "lintel-repeat-"));
    const instance = await instanceFor(userId, "recovery-repeat", dir);
    const previous = await enqueueJob({
      type: "instance.redeploy",
      instanceId: instance.id,
      idempotencyKey: `redeploy:${instance.id}:previous`,
    });
    await getDb().query("UPDATE jobs SET status = 'succeeded', finished_at = ?, updated_at = ? WHERE id = ?")
      .run(now(), now(), previous.id);
    await getDb().query("UPDATE instances SET status = 'running', pid = 999999 WHERE id = ?").run(instance.id);

    await reconcileInstances();

    const jobs = await getDb().query(
      "SELECT id, status, idempotency_key FROM jobs WHERE instance_id = ? ORDER BY created_at",
    ).all(instance.id) as { id: string; status: string; idempotency_key: string }[];
    expect(jobs).toHaveLength(2);
    expect(jobs[1]?.status).toBe("queued");
    expect(jobs[1]?.idempotency_key).not.toBe(jobs[0]?.idempotency_key);
  });

  test("a stopped tournament with its files intact is left stopped", async () => {
    const userId = await insertUserDirect("recovery-stopped@example.test");
    const dir = mkdtempSync(path.join(tmpdir(), "lintel-stopped-"));
    mkdirSync(path.join(dir, "code", "tabbycat"), { recursive: true });
    writeFileSync(path.join(dir, "code", "tabbycat", "manage.py"), "# placeholder\n");
    const instance = await instanceFor(userId, "recovery-stopped", dir);
    await getDb().query("UPDATE instances SET status = 'stopped', pid = NULL WHERE id = ?").run(instance.id);

    await reconcileInstances();

    const row = await getDb().query("SELECT status FROM instances WHERE id = ?").get(instance.id) as {
      status: string;
    };
    expect(row.status).toBe("stopped");
  });
});
