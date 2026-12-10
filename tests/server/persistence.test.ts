import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { getDb } from "../../src/server/db";
import { importSqlite } from "../../src/server/db/import-sqlite";
import { enqueueJob } from "../../src/server/jobs/queue";
import { api, freshDb, makeApp } from "./helpers";

describe("PostgreSQL persistence", () => {
  beforeEach(async () => await freshDb());

  test("two simultaneous registrations for one email create one account", async () => {
    const app = makeApp();
    const body = {
      email: "race@example.test",
      name: "Race",
      password: "longenoughpassword",
    };
    const responses = await Promise.all([
      api(app, "POST", "/api/auth/register", { body }),
      api(app, "POST", "/api/auth/register", { body }),
    ]);
    expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    const row = await getDb().get<{ c: number }>("SELECT COUNT(*) AS c FROM users WHERE email = ?", "race@example.test");
    expect(Number(row?.c)).toBe(1);
  });

  test("enqueueing the same action twice returns one job", async () => {
    const [first, second] = await Promise.all([
      enqueueJob({ type: "instance.deploy", idempotencyKey: "deploy:ins_1" }),
      enqueueJob({ type: "instance.deploy", idempotencyKey: "deploy:ins_1" }),
    ]);
    expect(second.id).toBe(first.id);
    const row = await getDb().get<{ c: number }>(
      "SELECT COUNT(*) AS c FROM jobs WHERE idempotency_key = ?",
      "deploy:ins_1",
    );
    expect(Number(row?.c)).toBe(1);
  });
});

describe("SQLite metadata import", () => {
  beforeEach(async () => await freshDb());

  test("preserves ids, hashes and timestamps, and can run again", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lintel-import-"));
    const source = path.join(dir, "lintel.sqlite3");
    const sqlite = new Database(source);
    sqlite.run(`CREATE TABLE users (
      id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      password_hash TEXT NOT NULL, role TEXT NOT NULL, disabled INTEGER NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, timezone TEXT
    )`);
    sqlite.run(
      `INSERT INTO users VALUES ('usr_legacy', 'legacy@example.test', 'Legacy', 'pbkdf2$hash', 'admin', 0, 1700000000000, 1700000001000, 'UTC')`,
    );
    sqlite.close();

    const dry = await importSqlite(source, { dryRun: true });
    expect(dry.tables.find((t) => t.table === "users")?.imported).toBe(1);
    expect(await getDb().get("SELECT id FROM users WHERE id = 'usr_legacy'")).toBeNull();

    const applied = await importSqlite(source, { dryRun: false });
    expect(applied.tables.find((t) => t.table === "users")?.imported).toBe(1);
    const row = (await getDb().get("SELECT * FROM users WHERE id = 'usr_legacy'")) as Record<string, unknown>;
    expect(row.email).toBe("legacy@example.test");
    expect(row.password_hash).toBe("pbkdf2$hash");
    expect(Number(row.created_at)).toBe(1700000000000);
    expect(row.role).toBe("admin");

    const again = await importSqlite(source, { dryRun: false });
    expect(again.tables.find((t) => t.table === "users")?.skipped).toBe(1);
    expect(again.tables.find((t) => t.table === "users")?.imported).toBe(0);
    const count = await getDb().get<{ c: number }>("SELECT COUNT(*) AS c FROM users WHERE id = 'usr_legacy'");
    expect(Number(count?.c)).toBe(1);
  });
});
