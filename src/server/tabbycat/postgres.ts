import { createHash } from "node:crypto";
import path from "node:path";
import { readdirSync } from "node:fs";
import { config } from "../config";
import { runCommand, runCommandOrThrow } from "./exec";

/**
 * Tabbycat officially requires PostgreSQL: its models use ArrayField/JSONB and
 * several migrations contain PostgreSQL-only SQL (DO $$ blocks), so SQLite is
 * not an option. Lintel runs every instance against a shared local PostgreSQL
 * cluster with one database per instance.
 *
 * Connection settings come from the environment:
 *   LINTEL_PG_HOST   (default 127.0.0.1)
 *   LINTEL_PG_PORT   (default 5432)
 *   LINTEL_PG_USER   (default lintel)
 *   LINTEL_PG_ADMIN_USER / _HOST / _PORT / _PASSWORD
 *     Optional superuser connection used for provisioning (role/database
 *     creation). When unset, provisioning runs over the local peer-auth socket
 *     as the `postgres` OS user via sudo.
 */
const configuredUrl = process.env.LINTEL_PG_DATABASE_URL ?? process.env.DATABASE_URL ?? "";
let parsedUrl: URL | null = null;
try {
  parsedUrl = configuredUrl ? new URL(configuredUrl) : null;
  if (parsedUrl && parsedUrl.protocol !== "postgres:" && parsedUrl.protocol !== "postgresql:") throw new Error("unsupported protocol");
} catch {
  throw new Error("LINTEL_PG_DATABASE_URL must be a valid postgres:// URL");
}

export const pgHost = process.env.LINTEL_PG_HOST ?? parsedUrl?.hostname ?? "127.0.0.1";
export const pgPort = process.env.LINTEL_PG_PORT ?? parsedUrl?.port ?? "5432";
export const pgUser = process.env.LINTEL_PG_USER ?? (parsedUrl?.username ? decodeURIComponent(parsedUrl.username) : "lintel");
const configuredPassword = process.env.LINTEL_PG_PASSWORD ?? (parsedUrl?.password ? decodeURIComponent(parsedUrl.password) : "");
export const pgBaseDatabase = process.env.LINTEL_PG_DATABASE ?? (parsedUrl?.pathname ? decodeURIComponent(parsedUrl.pathname.slice(1)) : "postgres");

/** Use the supplied URL password, or derive the local role password when no URL was supplied. */
export function pgPassword(): string {
  return configuredPassword || createHash("sha256").update(`${config.secretKey}|postgres|v1`).digest("base64url");
}

/** Database name for an instance (identifiers are sanitized, never quoted user input). */
export function instanceDbName(instance: { id: string }): string {
  return `lintel_${instance.id.toLowerCase().replace(/[^a-z0-9]/g, "_")}`;
}

/** Environment for any process that talks to an instance's database (Django, psql, pg_dump). */
export function pgEnv(dbName: string): Record<string, string> {
  return {
    LINTEL_DB_NAME: dbName,
    LINTEL_PG_HOST: pgHost,
    LINTEL_PG_PORT: pgPort,
    LINTEL_PG_USER: pgUser,
    LINTEL_PG_PASSWORD: pgPassword(),
    PGHOST: pgHost,
    PGPORT: pgPort,
    PGUSER: pgUser,
    PGPASSWORD: pgPassword(),
    PGDATABASE: dbName,
  };
}

/** Run SQL as the provisioning admin. Prefers an explicit admin connection, else local peer auth. */
async function adminPsql(sql: string): Promise<string> {
  const explicitUser = process.env.LINTEL_PG_ADMIN_USER ?? (configuredUrl ? pgUser : undefined);
  const args = ["-v", "ON_ERROR_STOP=1", "-tAc", sql];
  if (explicitUser) {
    const res = await runCommandOrThrow("psql", args, {
      cwd: "/tmp",
      timeoutMs: 60_000,
      env: {
        PGHOST: process.env.LINTEL_PG_ADMIN_HOST ?? pgHost,
        PGPORT: process.env.LINTEL_PG_ADMIN_PORT ?? pgPort,
        PGUSER: explicitUser,
        PGPASSWORD: process.env.LINTEL_PG_ADMIN_PASSWORD ?? configuredPassword,
        PGDATABASE: process.env.LINTEL_PG_ADMIN_DB ?? pgBaseDatabase,
      },
    });
    return res.stdout.trim();
  }
  const res = await runCommandOrThrow("sudo", ["-u", "postgres", "psql", ...args], {
    cwd: "/tmp",
    timeoutMs: 60_000,
  });
  return res.stdout.trim();
}

async function postgresAcceptingConnections(): Promise<boolean> {
  try {
    const res = await runCommand("pg_isready", ["-q", "-h", pgHost, "-p", pgPort], { timeoutMs: 10_000 });
    return res.code === 0;
  } catch {
    return false;
  }
}

/** Best-effort start of a local PostgreSQL cluster (containers have no systemd). */
async function startLocalCluster(): Promise<void> {
  for (const version of postgresVersions()) {
    try {
      await runCommand("pg_ctlcluster", [version, "main", "start"], { timeoutMs: 30_000, cwd: "/tmp" });
    } catch {
      /* try the next mechanism */
    }
    if (await postgresAcceptingConnections()) return;
  }
  try {
    await runCommand("service", ["postgresql", "start"], { timeoutMs: 30_000, cwd: "/tmp" });
  } catch {
    /* nothing else to try */
  }
}

function postgresVersions(): string[] {
  try {
    return readdirSync("/usr/lib/postgresql").filter((d) => /^\d+$/.test(d));
  } catch {
    return [];
  }
}

/**
 * Ensure the cluster is reachable and the shared application role exists.
 * Called at boot and before every deploy; idempotent and cheap once warm.
 */
export async function ensurePostgresReady(): Promise<void> {
  if (!(await postgresAcceptingConnections())) {
    await startLocalCluster();
  }
  if (!(await postgresAcceptingConnections())) {
    throw new Error(
      `PostgreSQL is not accepting connections on ${pgHost}:${pgPort}. ` +
        `Install PostgreSQL and start the cluster (e.g. \`pg_ctlcluster <version> main start\`).`,
    );
  }
  // A managed connection URL already supplies an existing role. Do not try to
  // alter it, since hosted providers commonly deny role administration.
  if (configuredUrl && !process.env.LINTEL_PG_ADMIN_USER) return;
  // The local role is SUPERUSER so Tabbycat migrations may create extensions.
  await adminPsql(
    `DO $$ BEGIN
       IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${pgUser}') THEN
         CREATE ROLE ${pgUser} LOGIN SUPERUSER PASSWORD '${pgPassword()}';
       ELSE
         ALTER ROLE ${pgUser} LOGIN SUPERUSER PASSWORD '${pgPassword()}';
       END IF;
     END $$;`,
  );
}

/** Create the instance database if it does not exist. When `recreate` is set, start clean. */
export async function ensureInstanceDatabase(
  instance: { id: string },
  opts: { recreate?: boolean } = {},
): Promise<string> {
  const name = instanceDbName(instance);
  if (opts.recreate) {
    await adminPsql(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined);
  }
  const exists = await adminPsql(`SELECT 1 FROM pg_database WHERE datname = '${name}'`);
  if (exists !== "1") {
    await adminPsql(`CREATE DATABASE ${name} OWNER ${pgUser}`);
  }
  return name;
}

/** Drop an instance's database (used when an instance is destroyed). */
export async function dropInstanceDatabase(instance: { id: string }): Promise<void> {
  const name = instanceDbName(instance);
  await adminPsql(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
}

/**
 * Row counts for the tables that matter in a database, via psql.
 * Used by backup verification (source vs restored copy).
 */
export async function tableCounts(dbName: string): Promise<Record<string, number>> {
  const tablesRes = await runCommandOrThrow(
    "psql",
    ["-tAc", "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename"],
    { cwd: "/tmp", timeoutMs: 60_000, env: pgEnv(dbName) },
  );
  const tables = tablesRes.stdout.split("\n").map((t) => t.trim()).filter(Boolean);
  const out: Record<string, number> = {};
  const counted = tables.filter((t) => COUNTED_TABLES.includes(t));
  if (counted.length === 0) return out;
  const query = counted.map((t) => `SELECT '${t}', count(*) FROM "${t}"`).join(" UNION ALL ");
  const countsRes = await runCommandOrThrow("psql", ["-tAF", " ", "-c", query], {
    cwd: "/tmp",
    timeoutMs: 60_000,
    env: pgEnv(dbName),
  });
  for (const line of countsRes.stdout.split("\n")) {
    const [table, count] = line.trim().split(/\s+/);
    if (table && count !== undefined) out[table] = Number.parseInt(count, 10);
  }
  return out;
}

const COUNTED_TABLES = [
  "tournaments_tournament",
  "participants_team",
  "participants_adjudicator",
  "venues_venue",
  "motions_motion",
  "auth_user",
];

/** Run SQL against a database as the application role; returns trimmed stdout. */
export async function runInstanceSql(dbName: string, sql: string): Promise<string> {
  const res = await runCommandOrThrow("psql", ["-tAc", sql], {
    cwd: "/tmp",
    timeoutMs: 120_000,
    env: pgEnv(dbName),
  });
  return res.stdout.trim();
}

/** Whether a database exists on the cluster (connects to the maintenance database). */
export async function databaseExists(dbName: string): Promise<boolean> {
  const res = await runCommand(
    "psql",
    ["-tAc", `SELECT 1 FROM pg_database WHERE datname = '${dbName}'`],
    { cwd: "/tmp", timeoutMs: 30_000, env: pgEnv("postgres") },
  );
  return res.code === 0 && res.stdout.trim() === "1";
}

/** Structural check of a pg_dump custom-format archive (`pg_restore --list`). */
export async function verifyDumpArchive(dumpPath: string): Promise<{ integrity: string }> {
  const res = await runCommand("pg_restore", ["--list", dumpPath], { cwd: "/tmp", timeoutMs: 120_000 });
  if (res.code !== 0) {
    return { integrity: `unreadable archive: ${res.stderr.slice(-300) || `exit ${res.code}`}` };
  }
  return { integrity: "ok" };
}

/** Create a scratch database, restore a dump into it, count tables, then drop it. */
export async function verifyDumpAgainstSource(
  dumpPath: string,
  sourceCounts: Record<string, number>,
): Promise<{ integrity: string; tables: Record<string, number> }> {
  const archive = await verifyDumpArchive(dumpPath);
  if (archive.integrity !== "ok") return { integrity: archive.integrity, tables: {} };

  const scratch = `lintel_verify_${createHash("sha256").update(dumpPath + Date.now()).digest("hex").slice(0, 12)}`;
  await adminPsql(`CREATE DATABASE ${scratch} OWNER ${pgUser}`);
  try {
    await runCommandOrThrow("pg_restore", ["-d", scratch, "--no-owner", "--no-privileges", dumpPath], {
      cwd: "/tmp",
      timeoutMs: 600_000,
      env: pgEnv(scratch),
    });
    const tables = await tableCounts(scratch);
    for (const [table, count] of Object.entries(sourceCounts)) {
      const restored = tables[table] ?? 0;
      if (restored !== count) {
        return {
          integrity: `row count mismatch for ${table}: source=${count} restored=${restored}`,
          tables,
        };
      }
    }
    return { integrity: "ok", tables };
  } finally {
    await adminPsql(`DROP DATABASE IF EXISTS ${scratch} WITH (FORCE)`).catch(() => undefined);
  }
}

/** Dump an instance database to a file (`pg_dump -Fc`). */
export async function dumpDatabase(dbName: string, outFile: string): Promise<void> {
  await runCommandOrThrow("pg_dump", ["-Fc", "-f", outFile, "--no-owner", "--no-privileges", dbName], {
    cwd: "/tmp",
    timeoutMs: 600_000,
    env: pgEnv(dbName),
  });
}

/** Replace a database's entire contents with a dump file (drop/create/restore). */
export async function restoreDatabaseDump(dbName: string, dumpPath: string): Promise<void> {
  await adminPsql(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await adminPsql(`CREATE DATABASE ${dbName} OWNER ${pgUser}`);
  await runCommandOrThrow("pg_restore", ["-d", dbName, "--no-owner", "--no-privileges", dumpPath], {
    cwd: "/tmp",
    timeoutMs: 600_000,
    env: pgEnv(dbName),
  });
}

export function instancePgEnv(instance: { id: string }): Record<string, string> {
  return pgEnv(instanceDbName(instance));
}

/** Path helper kept next to the other instance path logic. */
export function dumpFileName(backupId: string): string {
  return path.join(`${backupId}.dump`);
}
