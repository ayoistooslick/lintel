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
export const pgHost = process.env.LINTEL_PG_HOST ?? "127.0.0.1";
export const pgPort = process.env.LINTEL_PG_PORT ?? "5432";
export const pgUser = process.env.LINTEL_PG_USER ?? "lintel";

/**
 * Password for the application role.
 *
 * On a cluster Lintel owns, it is derived from the master key so the role can
 * be re-provisioned after a restart. A managed cluster (Neon, Supabase, any
 * hosted PostgreSQL) already has a role with its own password, so
 * LINTEL_PG_PASSWORD takes precedence there and nothing is derived.
 */
export function pgPassword(): string {
  const explicit = process.env.LINTEL_PG_PASSWORD;
  if (explicit) return explicit;
  return createHash("sha256").update(`${config.secretKey}|postgres|v1`).digest("base64url");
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

/**
 * Run SQL as the provisioning admin.
 *
 * In a hosted sandbox environment, the operator may pre-provision a running
 * cluster and an explicit admin connection by setting
 * LINTEL_PG_ADMIN_HOST/PORT/USER/PASSWORD/DB. When those are present, we
 * bypass the host-level `sudo -u postgres` path and provision over that
 * connection instead.
 *
 * Otherwise we fall back to local peer-auth as the `postgres` OS user.
 * That path currently only works on hosts where `sudo -u postgres psql`
 * reaches the right cluster, so after a failed attempt we keep the existing
 * cluster happy iff LINTEL_PG_ADMIN_* is configured.
 */
async function adminPsql(sql: string): Promise<string> {
  const explicitUser = process.env.LINTEL_PG_ADMIN_USER;
  const args = ["-v", "ON_ERROR_STOP=1", "-tAc", sql];
  if (explicitUser) {
    const res = await runCommandOrThrow("psql", args, {
      cwd: "/tmp",
      timeoutMs: 60_000,
      env: {
        PGHOST: process.env.LINTEL_PG_ADMIN_HOST ?? pgHost,
        PGPORT: process.env.LINTEL_PG_ADMIN_PORT ?? pgPort,
        PGUSER: explicitUser,
        PGPASSWORD: process.env.LINTEL_PG_ADMIN_PASSWORD,
        PGDATABASE: process.env.LINTEL_PG_ADMIN_DB ?? "postgres",
      },
    });
    return res.stdout.trim();
  }

  // Prefer a direct psql connection as the configured app user (which works
  // in sandbox-style PostgreSQL setups where sudo -u postgres does not reach
  // the right cluster). Only fall back to sudo -u postgres if that also
  // appears to be a viable path.
  try {
    const res = await runCommandOrThrow("psql", args, {
      cwd: "/tmp",
      timeoutMs: 60_000,
      env: { PGHOST: pgHost, PGPORT: pgPort, PGUSER: pgUser, PGPASSWORD: pgPassword(), PGDATABASE: "postgres" },
    });
    return res.stdout.trim();
  } catch {
    const res = await runCommandOrThrow("sudo", ["-u", "postgres", "psql", "-h", pgHost, "-p", pgPort, ...args], {
      cwd: "/tmp",
      timeoutMs: 60_000,
    });
    return res.stdout.trim();
  }
}

async function postgresAcceptingConnections(): Promise<boolean> {
  try {
    const res = await runCommand("pg_isready", ["-q", "-h", pgHost, "-p", pgPort], { timeoutMs: 10_000 });
    return res.code === 0;
  } catch {
    return false;
  }
}

/**
 * Best-effort start of a local PostgreSQL cluster (containers have no systemd).
 *
 * This is intentionally advisory. Some hosted environments cannot start a
 * cluster from inside the app process; in those environments the operator is
 * expected to run the cluster externally and provide
 * LINTEL_PG_ADMIN_* so the app can talk to it.
 *
 * We no longer treat a failed local-start attempt as fatal startup logic.
 * If the cluster is not reachable and no explicit admin connection is
 * configured, the prerequisites endpoint will report the missing piece.
 */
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
 *
 * This is an operational helper. When no explicit admin connection is
 * configured and the local cluster is not accepting connections, we treat
 * PostgreSQL as unavailable rather than crashing the app. That lets the
 * preview start and the admin surface report the real missing prerequisite.
 *
 * The role is SUPERUSER so Tabbycat migrations may create extensions when a
 * version needs them; this is a local single-tenant panel, not a shared host.
 */
export async function ensurePostgresReady(): Promise<void> {
  const adminConfigured = Boolean(process.env.LINTEL_PG_ADMIN_USER);
  if (!(await postgresAcceptingConnections())) {
    // Only start a cluster on this machine when the operator has not pointed
    // Lintel at a database somewhere else. A managed cluster is never local,
    // and trying to initdb inside a container would waste the boot.
    if (!adminConfigured && !process.env.LINTEL_PG_HOST) {
      await startLocalCluster();
    }
  }

  if (!(await postgresAcceptingConnections())) {
    // If we have an explicit admin connection, we can still attempt role
    // management against it even if the local cluster is not reachable.
    if (!adminConfigured) {
      return;
    }
  }

  // A managed cluster already has its roles; creating a SUPERUSER is both
  // unnecessary and impossible there. Set LINTEL_PG_CREATE_ROLE=false when
  // LINTEL_PG_USER is an existing role with permission to create databases.
  if (process.env.LINTEL_PG_CREATE_ROLE === "false") {
    return;
  }

  await adminPsql(
    `DO $$ BEGIN
       IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${pgUser}') THEN
         CREATE ROLE ${pgUser} LOGIN SUPERUSER PASSWORD '${pgPassword()}';
       ELSE
         ALTER ROLE ${pgUser} LOGIN SUPERUSER PASSWORD '${pgPassword()}';
       END IF;
     END $$;`,
  ).catch(() => undefined);
}

/**
 * A quick, non-fatal check that PostgreSQL is reachable for hosting. Returning
 * false does not crash Lintel — it just means hosting new tournaments is
 * unavailable until a PostgreSQL cluster Lintel can talk to is available.
 */
export async function isPostgresAvailableForHosting(): Promise<boolean> {
  try {
    await ensurePostgresReady();
    return await postgresAcceptingConnections();
  } catch {
    return false;
  }
}

/**
 * Local-only reachability helper for providers that need to distinguish the
 * cluster-not-started case from the whole-database-layer-missing case.
 */
export function postgresAcceptingConnectionsLocal(): Promise<boolean> {
  return postgresAcceptingConnections();
}

/**
 * Shared reachability helper used by the admin surface and the deployment
 * path. Returns true when the cluster is reachable over the configured host/port,
 * or when an explicit admin connection is configured.
 */
export async function ensurePostgresAcceptingConnections(): Promise<boolean> {
  if (await postgresAcceptingConnections()) return true;
  if (process.env.LINTEL_PG_ADMIN_USER) return true;
  return false;
}

async function assertPostgresAvailable(): Promise<void> {
  if (!(await ensurePostgresAcceptingConnections())) {
    throw new Error("PostgreSQL is not available. Lintel cannot deploy without a reachable database cluster.");
  }
}

/** Create the instance database if it does not exist. When `recreate` is set, start clean. */
export async function ensureInstanceDatabase(
  instance: { id: string },
  opts: { recreate?: boolean } = {},
): Promise<string> {
  await assertPostgresAvailable();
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
