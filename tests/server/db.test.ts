import { beforeEach, describe, expect, test } from "bun:test";
import { getDb } from "../../src/server/db";
import { runMigrations } from "../../src/server/db/migrate";
import { migrations } from "../../src/server/db/migrations";
import { freshDb, insertUserDirect } from "./helpers";

describe("database", () => {
  beforeEach(async () => await freshDb());

  test("migrations are idempotent and ordered", async () => {
    const again = await runMigrations();
    expect(again.applied.length).toBe(0);
    expect(again.alreadyApplied.length).toBe(migrations.length);
    const rows = await getDb().query("SELECT version FROM schema_migrations ORDER BY version").all() as { version: number }[];
    expect(rows.map((r) => r.version)).toEqual(migrations.map((m) => m.version));
  });

  test("expected tables exist with core columns", async () => {
    const db = getDb();
    const tables = (
      await db.query("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public'").all() as { name: string }[]
    ).map((r) => r.name);
    for (const table of [
      "users",
      "sessions",
      "instances",
      "jobs",
      "job_events",
      "setup_requests",
      "uploads",
      "backups",
      "maintenance_tasks",
      "audit_events",
      "schedules",
    ]) {
      expect(tables).toContain(table);
    }
  });

  test("email uniqueness is enforced", async () => {
    await insertUserDirect("unique@example.test");
    await expect(insertUserDirect("unique@example.test")).rejects.toThrow();
  });

  test("instance slug uniqueness is enforced and ports are unique", async () => {
    const db = getDb();
    const userId = await insertUserDirect("owner@example.test");
    const now = Date.now();
    await db.query(
      `INSERT INTO instances (id, user_id, name, slug, tabbycat_version, rounds, port, status, dir, health_status, health_message, created_at, updated_at, access_token)
       VALUES ('ins_a', ?, 'A', 'slug-a', 'v2.11.0', 5, 8100, 'stopped', '/tmp/a', 'unknown', '', ?, ?, 'atk1')`,
    ).run(userId, now, now);
    await expect(
      db
        .query(
          `INSERT INTO instances (id, user_id, name, slug, tabbycat_version, rounds, port, status, dir, health_status, health_message, created_at, updated_at, access_token)
           VALUES ('ins_b', ?, 'B', 'slug-a', 'v2.11.0', 5, 8101, 'stopped', '/tmp/b', 'unknown', '', ?, ?, 'atk2')`,
        )
        .run(userId, now, now),
    ).rejects.toThrow();
    await expect(
      db
        .query(
          `INSERT INTO instances (id, user_id, name, slug, tabbycat_version, rounds, port, status, dir, health_status, health_message, created_at, updated_at, access_token)
           VALUES ('ins_c', ?, 'C', 'slug-c', 'v2.11.0', 5, 8100, 'stopped', '/tmp/c', 'unknown', '', ?, ?, 'atk3')`,
        )
        .run(userId, now, now),
    ).rejects.toThrow();
  });

  test("deleting a user cascades to their instances and sessions", async () => {
    const db = getDb();
    const userId = await insertUserDirect("cascade@example.test");
    const now = Date.now();
    await db.query(
      `INSERT INTO instances (id, user_id, name, slug, tabbycat_version, rounds, port, status, dir, health_status, health_message, created_at, updated_at, access_token)
       VALUES ('ins_cas', ?, 'Cas', 'cas-tourn', 'v2.11.0', 5, 8150, 'stopped', '/tmp/cas', 'unknown', '', ?, ?, 'atk')`,
    ).run(userId, now, now);
    await db.query(
      `INSERT INTO sessions (id, token_hash, user_id, created_at, expires_at, last_seen_at, user_agent)
       VALUES ('ses_1', 'hash1', ?, ?, ?, ?, '')`,
    ).run(userId, now, now + 100000, now);
    await db.query("DELETE FROM users WHERE id = ?").run(userId);
    expect((await db.query("SELECT COUNT(*) AS c FROM instances WHERE id = 'ins_cas'").get() as { c: number }).c).toBe(0);
    expect((await db.query("SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?").get(userId) as { c: number }).c).toBe(0);
  });

  test("job status values are constrained", async () => {
    const db = getDb();
    expect(() =>
      db
        .query(
          `INSERT INTO jobs (id, type, status, priority, attempts, max_attempts, run_at, payload, created_at, updated_at)
           VALUES ('job_x', 'test', 'not-a-status', 100, 0, 1, ?, '{}', ?, ?)`,
        )
        .run(Date.now(), Date.now(), Date.now()),
    ).toThrow();
  });
});
