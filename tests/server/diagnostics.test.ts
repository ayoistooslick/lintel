import { beforeEach, describe, expect, test } from "bun:test";
import { freshDb, makeApp } from "./helpers";
import { config } from "../../src/server/config";
import { createInstanceRow, getInstance } from "../../src/server/instances/service";
import { getDb } from "../../src/server/db";
import { runInstanceDiagnostics } from "../../src/server/diagnostics/health";

beforeEach(async () => {
  await freshDb();
});

async function instance(status: "stopped" | "running", slug: string, pid: number | null = null) {
  const app = makeApp();
  void app;
  const user = await createUserRow();
  const row = await createInstanceRow({
    userId: user,
    name: "Diagnosed",
    slug,
    version: config.defaultTabbycatVersion,
    rounds: 4,
    dir: `/tmp/diag-${slug}`,
  });
  await getDb().query("UPDATE instances SET status = ?, pid = ? WHERE id = ?").run(status, pid, row.id);
  return (await getInstance(row.id))!;
}

async function createUserRow(): Promise<string> {
  const id = `usr_${Math.random().toString(36).slice(2)}`;
  await getDb().query(
      "INSERT INTO users (id, email, name, password_hash, role, disabled, created_at, updated_at, timezone) VALUES (?, ?, 'Test', 'x', 'user', 0, 1, 1, 'UTC')",
    )
    .run(id, `${id}@example.test`);
  return id;
}

describe("tournament diagnostics", () => {
  test("a stopped tournament is reported honestly, not as healthy", async () => {
    const report = await runInstanceDiagnostics(await instance("stopped", "diag-stopped"));
    expect(report.status).not.toBe("ok");
    expect(report.summary).not.toContain("Everything Lintel could check is working");
    const process = report.checks.find((c) => c.id === "process")!;
    expect(process.status).toBe("attention");
    const port = report.checks.find((c) => c.id === "port")!;
    expect(port.status).toBe("unknown");
    expect(port.detail).toContain("Skipped");
    // Every check says what it actually did.
    expect(report.checks.length).toBeGreaterThanOrEqual(8);
    for (const check of report.checks) expect(check.detail.length).toBeGreaterThan(5);
  });

  test("a recorded process that no longer exists is called not working", async () => {
    const running = await instance("running", "diag-dead-process", 999999);
    const report = await runInstanceDiagnostics(running);
    const process = report.checks.find((c) => c.id === "process")!;
    expect(process.status).toBe("failing");
    expect(process.nextStep).toBeTruthy();
    expect(report.counts.failing).toBeGreaterThanOrEqual(1);
  });

  test("the check is read-only and does not change the tournament", async () => {
    const stopped = await instance("stopped", "diag-readonly");
    const before = (await getInstance(stopped.id))!;
    await runInstanceDiagnostics(stopped);
    const after = (await getInstance(stopped.id))!;
    expect(after.status).toBe(before.status);
    expect(after.health_status).toBe(before.health_status);
    expect(after.health_checked_at).toBe(before.health_checked_at);
  });
});
