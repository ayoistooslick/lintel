import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { enqueueJob, getJob, recoverInterruptedJobs } from "../../src/server/jobs/queue";
import { getDb, now } from "../../src/server/db";
import { config } from "../../src/server/config";
import { createInstanceRow } from "../../src/server/instances/service";
import { reconcileInstances } from "../../src/server/boot";
import { freshDb, insertUserDirect } from "./helpers";

function markRunning(jobId: string, attempts = 1): void {
  getDb()
    .query("UPDATE jobs SET status = 'running', attempts = ?, heartbeat_at = ?, started_at = ? WHERE id = ?")
    .run(attempts, now(), now(), jobId);
}

describe("interrupted job recovery", () => {
  beforeEach(() => freshDb());

  test("a restart recovers a job that was interrupted a moment ago", () => {
    // The periodic recovery only touches jobs whose heartbeat is 90s stale, so
    // a job cut off by a restart would sit as \"running\" until then. Boot
    // recovery asks for staleMs 0 and picks it up immediately.
    const job = enqueueJob({ type: "maintenance.backup", maxAttempts: 2 });
    markRunning(job.id);
    const recovered = recoverInterruptedJobs({ staleMs: 0 });
    expect(recovered.requeued).toBe(1);
    expect(getJob(job.id)?.status).toBe("queued");
    expect(getJob(job.id)?.error).toContain("Recovered after application restart");
  });

  test("work still running in this process is never stolen", () => {
    const job = enqueueJob({ type: "maintenance.health_check" });
    markRunning(job.id);
    const recovered = recoverInterruptedJobs({ excludeIds: new Set([job.id]), staleMs: 0 });
    expect(recovered.requeued).toBe(0);
    expect(getJob(job.id)?.status).toBe("running");
  });

  test("a job with no attempts left is failed with a reason instead of retrying forever", () => {
    const job = enqueueJob({ type: "instance.deploy", maxAttempts: 1 });
    markRunning(job.id, 1);
    const recovered = recoverInterruptedJobs({ staleMs: 0 });
    expect(recovered.failed).toBe(1);
    expect(getJob(job.id)?.status).toBe("failed");
    expect(getJob(job.id)?.error).toContain("Interrupted by application restart");
  });

  test("recovery is idempotent: a second pass finds nothing left to do", () => {
    const job = enqueueJob({ type: "maintenance.backup", maxAttempts: 3 });
    markRunning(job.id);
    expect(recoverInterruptedJobs({ staleMs: 0 }).requeued).toBe(1);
    expect(recoverInterruptedJobs({ staleMs: 0 })).toEqual({ requeued: 0, failed: 0 });
  });
});

describe("tournament recovery after a host restart", () => {
  beforeEach(() => freshDb());

  function instanceFor(userId: string, slug: string, dir: string) {
    return createInstanceRow({
      userId,
      name: "Recovery",
      slug,
      version: config.defaultTabbycatVersion,
      rounds: 3,
      dir,
    });
  }

  test("a tournament record whose files vanished says so instead of pretending to run", async () => {
    const userId = insertUserDirect("recovery-missing@example.test");
    const dir = mkdtempSync(path.join(tmpdir(), "lintel-missing-"));
    const instance = instanceFor(userId, "recovery-missing", dir);
    getDb().query("UPDATE instances SET status = 'running', pid = 999999 WHERE id = ?").run(instance.id);

    await reconcileInstances();

    const row = getDb()
      .query("SELECT status, last_error, health_status, pid FROM instances WHERE id = ?")
      .get(instance.id) as { status: string; last_error: string; health_status: string; pid: number | null };
    expect(row.status).toBe("error");
    expect(row.pid).toBeNull();
    expect(row.health_status).toBe("unhealthy");
    expect(row.last_error).toMatch(/Redeploy/i);
    expect(row.last_error).toMatch(/database and backups were not touched/i);
  });

  test("a stopped tournament with its files intact is left stopped", async () => {
    const userId = insertUserDirect("recovery-stopped@example.test");
    const dir = mkdtempSync(path.join(tmpdir(), "lintel-stopped-"));
    mkdirSync(path.join(dir, "code", "tabbycat"), { recursive: true });
    writeFileSync(path.join(dir, "code", "tabbycat", "manage.py"), "# placeholder\n");
    const instance = instanceFor(userId, "recovery-stopped", dir);
    getDb().query("UPDATE instances SET status = 'stopped', pid = NULL WHERE id = ?").run(instance.id);

    await reconcileInstances();

    const row = getDb().query("SELECT status FROM instances WHERE id = ?").get(instance.id) as {
      status: string;
    };
    expect(row.status).toBe("stopped");
  });
});
