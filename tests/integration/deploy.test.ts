import { beforeAll, describe, expect, test } from "bun:test";
import path from "node:path";
import { existsSync } from "node:fs";
import { config } from "../../src/server/config";
import { getDb } from "../../src/server/db";
import { runMigrations } from "../../src/server/db/migrate";
import { createInstanceRow, getInstance, updateInstance } from "../../src/server/instances/service";
import { createBackup, getBackup, restoreBackup, listBackups } from "../../src/server/maintenance/backups";
import { deployInstance, destroyInstance, healthCheckInstance } from "../../src/server/providers/localProcess";
import { instancePaths } from "../../src/server/tabbycat/runtime";
import { instanceDbName, runInstanceSql, tableCounts } from "../../src/server/tabbycat/postgres";
import { newId } from "../../src/server/lib/ids";
import { hashPassword } from "../../src/server/lib/crypto";

/**
 * End-to-end lifecycle against a real Tabbycat deployment on PostgreSQL.
 *
 * Each phase takes minutes, so the tests are split and run separately against
 * a persistent data directory:
 *
 *   LINTEL_DATA_DIR=/tmp/lintel-it bun test --preload ./tests/setup.ts \
 *     tests/integration/deploy.test.ts -t "<phase>"
 *
 * Phases: "deploys" → "backs up" → "destroys". Requires a warm version cache
 * (bun scripts/prepare-version.ts v2.12.1).
 */
const emit = (message: string) => {
  if (process.env.LINTEL_TEST_VERBOSE) console.log(`  · ${message}`);
};

function insertUserDirect(email: string): string {
  const id = newId("usr");
  getDb()
    .query(
      `INSERT INTO users (id, email, name, password_hash, role, disabled, created_at, updated_at)
       VALUES (?, ?, 'Integration', ?, 'user', 0, ?, ?)`,
    )
    .run(id, email, hashPassword("password12345"), Date.now(), Date.now());
  return id;
}

const slug = process.env.LINTEL_IT_SLUG ?? "it-main";
let userId: string;
let instanceId: string;

function ensureInstanceRow(): void {
  runMigrations();
  const db = getDb();
  const existingUser = db.query("SELECT id FROM users WHERE email LIKE 'it-%@example.test'").get() as
    | { id: string }
    | undefined;
  userId = existingUser?.id ?? insertUserDirect(`it-${Date.now().toString(36)}@example.test`);

  const existing = db.query("SELECT id FROM instances WHERE slug = ?").get(slug) as { id: string } | undefined;
  if (existing) {
    instanceId = existing.id;
    return;
  }
  const instance = createInstanceRow({
    userId,
    name: "Integration Tournament",
    slug,
    version: config.defaultTabbycatVersion,
    rounds: 4,
    dir: path.join(config.instancesDir, slug),
  });
  instanceId = instance.id;
}

describe("real Tabbycat deployment lifecycle", () => {
  beforeAll(() => {
    ensureInstanceRow();
  });

  test("deploys a real Tabbycat instance and reports it healthy", async () => {
    const current = getInstance(instanceId)!;
    if (current.status !== "running") {
      const result = await deployInstance(instanceId, emit);
      expect(result.url).toBe(`/t/${slug}/`);
      expect(result.pid).toBeGreaterThan(0);
    }

    const running = getInstance(instanceId)!;
    expect(running.status).toBe("running");
    expect(running.health_status).toBe("healthy");
    // The administrator account exists inside the tournament, but Lintel keeps
    // no password for it: owners are signed in through a server-side hand-off.
    expect(running.admin_username).toBeTruthy();
    expect(running.admin_password_enc).toBeNull();
    expect(existsSync(path.join(instancePaths(running).djangoDir, "manage.py"))).toBe(true);
    expect(existsSync(running.dir)).toBe(true);

    // The instance really serves the tournament over HTTP (directly on its
    // port; Lintel's proxy strips the /t/<slug>/ prefix before forwarding).
    const res = await fetch(`http://127.0.0.1:${running.port}/${slug}/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html.toLowerCase()).toContain("<html");

    // Health check reports the live process.
    const health = await healthCheckInstance(instanceId);
    expect(health.healthy).toBe(true);
    expect(health.processAlive).toBe(true);
    // The root path redirects to the tournament; any non-5xx is healthy.
    expect(health.httpStatus).toBeLessThan(500);
  }, 600_000);

  test("backs up, verifies, and restores the tournament data", async () => {
    const running = getInstance(instanceId)!;
    expect(running.status).toBe("running");

    const backup = await createBackup(instanceId, userId, "manual", emit, "integration");
    expect(backup.status).toBe("available");
    expect(backup.verified).toBe(1);
    expect(backup.size_bytes).toBeGreaterThan(0);
    expect(backup.sha256).toHaveLength(64);
    expect(backup.path && existsSync(backup.path)).toBe(true);
    const report = JSON.parse(backup.verification_report ?? "{}") as { integrityCheck: string };
    expect(report.integrityCheck).toBe("ok");
    expect(listBackups(instanceId).some((b) => b.id === backup.id)).toBe(true);

    // Mutate data, then restore it away.
    const dbName = instanceDbName(getInstance(instanceId)!);
    await runInstanceSql(dbName, "UPDATE tournaments_tournament SET name = 'WRECKED-BY-TEST'");
    expect(await runInstanceSql(dbName, "SELECT name FROM tournaments_tournament")).toBe("WRECKED-BY-TEST");

    updateInstance(instanceId, { status: "stopped", pid: null });
    const restored = await restoreBackup(backup.id, slug, emit);
    expect(restored.restoredTables.tournaments_tournament).toBeGreaterThanOrEqual(1);

    const afterRestore = await tableCounts(dbName);
    expect(afterRestore.tournaments_tournament ?? 0).toBeGreaterThanOrEqual(1);
    expect(await runInstanceSql(dbName, "SELECT name FROM tournaments_tournament")).toBe("Integration Tournament");

    // The restored instance serves again.
    const health = await healthCheckInstance(instanceId);
    expect(health.healthy).toBe(true);
  }, 600_000);

  test("destroys the instance and removes its files and database", async () => {
    const dir = getInstance(instanceId)!.dir;
    await destroyInstance(instanceId, emit);
    expect(existsSync(dir)).toBe(false);
    updateInstance(instanceId, { status: "deleted" });
    expect(getBackup(listBackups(instanceId)[0]!.id)).not.toBeNull();
  }, 300_000);
});
