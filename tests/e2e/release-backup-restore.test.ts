import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import path from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

/**
 * Release end-to-end backup and restore against a real PostgreSQL instance
 * database, using real pg_dump, pg_restore, psql and tar. Only the Tabbycat
 * process launcher and health probe are replaced because this test isolates
 * the data-protection path; tests/integration/deploy.test.ts covers a full
 * real Tabbycat deployment when its version cache and toolchain are present.
 *
 * Requires LINTEL_PG_HOST and LINTEL_PG_ADMIN_USER plus psql/pg_dump/pg_restore
 * on PATH (see docs/deployment.md). Never points at production: it creates and
 * drops random lintel_ins_* databases on the configured test cluster.
 */

const ready = Boolean(process.env.LINTEL_PG_HOST && process.env.LINTEL_PG_ADMIN_USER);
const describeIfPg = ready ? describe : describe.skip;

let failNextHealth = false;
let helpers: typeof import("../server/helpers");
let service: typeof import("../../src/server/instances/service");
let configMod: typeof import("../../src/server/config");
let backups: typeof import("../../src/server/maintenance/backups");
let pg: typeof import("../../src/server/tabbycat/postgres");
let dbMod: typeof import("../../src/server/db");

const createdDbs: string[] = [];

beforeAll(async () => {
  const runtimePath = path.resolve(import.meta.dir, "../../src/server/tabbycat/runtime.ts");
  const actualRuntime = await import("../../src/server/tabbycat/runtime");
  mock.module(runtimePath, () => ({
    ...actualRuntime,
    stopInstanceProcess: async () => undefined,
    startInstanceProcess: async () => 4242,
    waitForHealthy: async () => {
      if (failNextHealth) {
        // Fail one probe only: the rollback restart that follows must succeed.
        failNextHealth = false;
        return { ok: false, httpStatus: 503, message: "simulated unhealthy restart" };
      }
      return { ok: true, httpStatus: 200, message: "healthy" };
    },
  }));
  helpers = await import("../server/helpers");
  service = await import("../../src/server/instances/service");
  configMod = await import("../../src/server/config");
  backups = await import("../../src/server/maintenance/backups");
  pg = await import("../../src/server/tabbycat/postgres");
  dbMod = await import("../../src/server/db");
});

beforeEach(async () => {
  failNextHealth = false;
  await helpers.freshDb();
});

afterAll(async () => {
  for (const dbName of createdDbs) {
    await pg.runInstanceSql("postgres", `DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => undefined);
  }
});

const emit = () => undefined;

async function seedTournament(title: string, extraTeams = 0) {
  const app = helpers.makeApp();
  const user = await helpers.createUser(app, { email: `backup-${Date.now()}-${Math.random()}@release.test` });
  await helpers.activateSubscription(user, "NGN");
  const slug = `bk-${Date.now().toString(36)}-${Math.floor(Math.random() * 10000)}`;
  const instance = await service.createInstanceRow({
    userId: user.id,
    name: `Backup ${slug}`.slice(0, 25),
    slug,
    version: configMod.config.defaultTabbycatVersion,
    rounds: 3,
    dir: path.join(configMod.config.instancesDir, slug),
  });
  const paths = (await import("../../src/server/tabbycat/runtime")).instancePaths(instance);
  mkdirSync(paths.media, { recursive: true });
  writeFileSync(path.join(paths.media, "logo.txt"), "original media");
  const dbName = pg.instanceDbName(instance);
  createdDbs.push(dbName);
  await pg.runInstanceSql("postgres", `CREATE DATABASE ${dbName} OWNER ${pg.pgUser}`);
  await pg.runInstanceSql(
    dbName,
    `CREATE TABLE tournaments_tournament (name text primary key);
     CREATE TABLE participants_team (name text primary key);
     INSERT INTO tournaments_tournament (name) VALUES ('${title.replace(/'/g, "''")}');
     INSERT INTO participants_team (name) VALUES ('Team One');`,
  );
  for (let i = 0; i < extraTeams; i++) {
    await pg.runInstanceSql(dbName, `INSERT INTO participants_team (name) VALUES ('Extra Team ${i + 1}')`);
  }
  await dbMod.getDb().run(
    "UPDATE instances SET status='running', pid=4242, health_status='healthy' WHERE id=?",
    instance.id,
  );
  return { app, user, instance, paths, dbName };
}

describeIfPg("release e2e: backup creation, integrity verification and isolated restore", () => {
  test("creates a verified backup, preserves integrity, restores database and media, and proves the restored data is intact", async () => {
    const { app, user, instance, paths, dbName } = await seedTournament("Original Cup", 2);

    const backup = await backups.createBackup(instance.id, user.id, "manual", emit, "release pre-change");
    expect(backup.status).toBe("available");
    expect(backup.verified).toBe(1);
    expect(backup.sha256).toHaveLength(64);
    expect(backup.size_bytes).toBeGreaterThan(0);
    expect(backup.path && existsSync(backup.path)).toBe(true);
    const report = JSON.parse(backup.verification_report ?? "{}");
    expect(report.integrityCheck).toBe("ok");
    expect(report.tables.tournaments_tournament).toBe(1);
    expect(report.tables.participants_team).toBe(3);
    expect(report.mediaFiles).toBe(1);

    // The public verification endpoint extracts the archive and restores the
    // dump into a scratch database, independently of the creation report.
    const verify = await helpers.api(app, "POST", `/api/backups/${backup.id}/verify`, { user });
    expect(verify.status).toBe(200);
    expect(await verify.json()).toMatchObject({
      ok: true,
      integrity: "ok",
      tables: { tournaments_tournament: 1, participants_team: 3 },
    });

    // Mutate the live database and media after the snapshot.
    await pg.runInstanceSql(
      dbName,
      `DELETE FROM tournaments_tournament;
       INSERT INTO tournaments_tournament (name) VALUES ('Mutated After Backup');
       DELETE FROM participants_team WHERE name = 'Extra Team 2';`,
    );
    writeFileSync(path.join(paths.media, "logo.txt"), "mutated media");

    // Wrong confirmation phrase is rejected before any destructive work.
    await expect(backups.restoreBackup(backup.id, "wrong-slug", emit)).rejects.toThrow("Confirmation phrase did not match");
    expect(await pg.runInstanceSql(dbName, "SELECT name FROM tournaments_tournament")).toBe("Mutated After Backup");

    const result = await backups.restoreBackup(backup.id, instance.slug, emit);
    expect(result.restoredTables.tournaments_tournament).toBe(1);
    expect(result.restoredTables.participants_team).toBe(3);
    expect(await pg.runInstanceSql(dbName, "SELECT name FROM tournaments_tournament")).toBe("Original Cup");
    expect(await pg.runInstanceSql(dbName, "SELECT count(*) FROM participants_team")).toBe("3");
    expect(readFileSync(path.join(paths.media, "logo.txt"), "utf8")).toBe("original media");

    const row = await service.getInstance(instance.id);
    expect(row?.status).toBe("running");
    expect(row?.health_status).toBe("healthy");
    expect(row?.pid).toBe(4242);
  }, 120_000);

  test("rejects a corrupted archive without touching live data and rolls back after an unhealthy restart", async () => {
    const { user, instance, dbName } = await seedTournament("Safety Cup");
    const backup = await backups.createBackup(instance.id, user.id, "manual", emit);

    await pg.runInstanceSql(dbName, `UPDATE tournaments_tournament SET name = 'Live Before Corrupt Check'`);

    // A changed checksum is refused before stopping or restoring anything.
    await dbMod.getDb().run("UPDATE backups SET sha256 = ? WHERE id = ?", "0".repeat(64), backup.id);
    await expect(backups.restoreBackup(backup.id, instance.slug, emit)).rejects.toThrow("checksum mismatch");
    expect(await pg.runInstanceSql(dbName, "SELECT name FROM tournaments_tournament")).toBe("Live Before Corrupt Check");

    // Restore the checksum, then make the restarted instance fail health check.
    // The pre-restore safety copy must be reinstated.
    await dbMod.getDb().run("UPDATE backups SET sha256 = ? WHERE id = ?", backup.sha256, backup.id);
    await pg.runInstanceSql(dbName, `UPDATE tournaments_tournament SET name = 'Live Before Failed Restore'`);
    failNextHealth = true;
    await expect(backups.restoreBackup(backup.id, instance.slug, emit)).rejects.toThrow("unhealthy after restore");

    expect(await pg.runInstanceSql(dbName, "SELECT name FROM tournaments_tournament")).toBe("Live Before Failed Restore");
    const row = await service.getInstance(instance.id);
    expect(row?.status).toBe("running");
    expect(row?.health_status).toBe("healthy");
    expect(row?.last_error ?? "").toContain("Restore failed");
  }, 120_000);
});
