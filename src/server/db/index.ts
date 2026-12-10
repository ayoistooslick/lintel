import postgres from "postgres";
import { config } from "../config";

/**
 * The application data layer.
 *
 * Lintel's own metadata lives in PostgreSQL (Neon in production). There is no
 * SQLite fallback and no in-memory source of truth: if the database is not
 * reachable, queries fail and the API reports a service error instead of
 * pretending an account or tournament does not exist.
 *
 * Two connections are used deliberately:
 *   - `appDatabaseUrl` (pooled on Neon) for normal request queries.
 *   - `appDatabaseUrlDirect` (direct, session-level) for migrations, the SQLite
 *     importer and anything that needs advisory locks or session state.
 */

type Row = Record<string, unknown>;

let client: postgres.Sql | null = null;
let directClient: postgres.Sql | null = null;
let directReady: Promise<postgres.Sql> | null = null;

function connectionOptions(_connectionString: string, max: number) {
  const ssl =
    config.databaseSsl === "require"
      ? ("require" as const)
      : config.databaseSsl === "disable"
        ? false
        : undefined;
  return {
    max,
    idle_timeout: 20,
    connect_timeout: 15,
    // Neon's pooled endpoint is pgbouncer in transaction mode, which does not
    // support prepared statements. Disabling them costs little and works for
    // both pooled and direct connections.
    prepare: false,
    ...(ssl === undefined ? {} : { ssl }),
    // timestamps are stored as epoch milliseconds in BIGINT columns
    types: {
      bigint: {
        to: 20,
        from: [20],
        serialize: (value: number | bigint) => String(value),
        parse: (value: string) => Number(value),
      },
    },
  } as const;
}

function newClient(connectionString: string, max: number): postgres.Sql {
  if (!connectionString) {
    throw new Error(
      "LINTEL_APP_DATABASE_URL is not set. Lintel needs a PostgreSQL database for accounts, sessions, tournaments, jobs and file metadata.",
    );
  }
  return postgres(connectionString, connectionOptions(connectionString, max) as never);
}

/** The pooled client used by normal application queries. */
function sql(): postgres.Sql {
  if (client) return client;
  client = newClient(config.appDatabaseUrl, config.databasePoolSize);
  return client;
}

/** A direct (session-level) client for migrations and administrative work. */
export async function directSql(): Promise<postgres.Sql> {
  if (directClient) return directClient;
  if (!directReady) {
    directReady = (async () => {
      directClient = newClient(config.appDatabaseUrlDirect, 1);
      return directClient;
    })();
  }
  return directReady;
}

/** PostgreSQL placeholders are $1..$n; existing queries use `?`. */
export function toPlaceholders(text: string): string {
  let index = 0;
  let out = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "'" && !inDouble) {
      // A doubled quote inside a string literal is an escaped quote.
      if (inSingle && text[i + 1] === "'") {
        out += "''";
        i++;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    }
    if (ch === "?" && !inSingle && !inDouble) {
      out += `$${++index}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function isTransient(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code ?? "";
  const message = err instanceof Error ? err.message : String(err);
  return (
    code.startsWith("08") ||
    ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "57P01", "57P03", "53300"].includes(code) ||
    /connection terminated|connection closed|timeout expired|fetch failed|socket hang up|ECONNRESET/i.test(
      message,
    )
  );
}

async function withRetry<T>(run: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  const attempts = Math.max(1, config.databaseQueryAttempts);
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await run();
    } catch (err) {
      lastError = err;
      if (!isTransient(err) || attempt === attempts - 1) throw err;
      await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)));
    }
  }
  throw lastError;
}

async function rows(text: string, params: unknown[]): Promise<Row[]> {
  const db = sql();
  return withRetry(
    () => db.unsafe(toPlaceholders(text), params as never[]) as unknown as Promise<Row[]>,
  );
}

export interface DbClient {
  /** Run a SELECT and return its first row, or null. */
  get<T = Row>(text: string, ...params: unknown[]): Promise<T | null>;
  /** Run a SELECT and return every row. */
  all<T = Row>(text: string, ...params: unknown[]): Promise<T[]>;
  /** Run a statement and return the number of affected rows. */
  run(text: string, ...params: unknown[]): Promise<number>;
  /** Run a statement and return its rows (for INSERT/UPDATE ... RETURNING). */
  returning<T = Row>(text: string, ...params: unknown[]): Promise<T[]>;
  /**
   * Build one statement and choose get/all/run afterwards. This is still
   * asynchronous; it exists so a call site can keep the SQL and its parameters
   * together.
   */
  query(text: string): {
    get<T = Row>(...params: unknown[]): Promise<T | null>;
    all<T = Row>(...params: unknown[]): Promise<T[]>;
    run(...params: unknown[]): Promise<number>;
  };
}

const pooled: DbClient = {
  async get<T>(text: string, ...params: unknown[]): Promise<T | null> {
    const result = await rows(text, params);
    return (result[0] as T | undefined) ?? null;
  },
  async all<T>(text: string, ...params: unknown[]): Promise<T[]> {
    return (await rows(text, params)) as T[];
  },
  async run(text: string, ...params: unknown[]): Promise<number> {
    const db = sql();
    return withRetry(async () => {
      const result = await db.unsafe(toPlaceholders(text), params as never[]);
      return Number(result.count ?? 0);
    });
  },
  async returning<T>(text: string, ...params: unknown[]): Promise<T[]> {
    return (await rows(text, params)) as T[];
  },
  query(text: string) {
    return {
      get: <T>(...params: unknown[]) => pooled.get<T>(text, ...params),
      all: <T>(...params: unknown[]) => pooled.all<T>(text, ...params),
      run: (...params: unknown[]) => pooled.run(text, ...params),
    };
  },
};

/**
 * A transaction-scoped client. `BEGIN`/`COMMIT`/`ROLLBACK` are handled by the
 * driver, and every query in the callback uses the same connection.
 */
export async function transaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
  const db = sql();
  return db.begin(async (tx) => {
    const scoped: DbClient = {
      async get<R>(text: string, ...params: unknown[]) {
        const result = await tx.unsafe(toPlaceholders(text), params as never[]);
        return ((result as unknown as Row[])[0] as R | undefined) ?? null;
      },
      async all<R>(text: string, ...params: unknown[]) {
        return (await tx.unsafe(toPlaceholders(text), params as never[])) as unknown as R[];
      },
      async run(text: string, ...params: unknown[]) {
        const result = await tx.unsafe(toPlaceholders(text), params as never[]);
        return Number(result.count ?? 0);
      },
      async returning<R>(text: string, ...params: unknown[]) {
        return (await tx.unsafe(toPlaceholders(text), params as never[])) as unknown as R[];
      },
      query(statement: string) {
        return {
          get: <R>(...params: unknown[]) => scoped.get<R>(statement, ...params),
          all: <R>(...params: unknown[]) => scoped.all<R>(statement, ...params),
          run: (...params: unknown[]) => scoped.run(statement, ...params),
        };
      },
    };
    return fn(scoped);
  }) as Promise<T>;
}

/** The application query client. Never null: a missing URL is a startup error. */
export function getDb(): DbClient {
  return pooled;
}

export async function checkDatabase(): Promise<{ ok: boolean; message: string }> {
  try {
    await pooled.get("SELECT 1 AS ok");
    return { ok: true, message: "The application database answered a test query." };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

export async function closeDb(): Promise<void> {
  const clients = [client, directClient].filter(Boolean) as postgres.Sql[];
  client = null;
  directClient = null;
  directReady = null;
  await Promise.all(clients.map((c) => c.end({ timeout: 5 }).catch(() => undefined)));
}

/** A database-level advisory lock, used to make migrations safe in parallel. */
export async function withAdvisoryLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const db = await directSql();
  const key = advisoryKey(name);
  await db`SELECT pg_advisory_lock(${key})`;
  try {
    return await fn();
  } finally {
    await db`SELECT pg_advisory_unlock(${key})`.catch(() => undefined);
  }
}

function advisoryKey(name: string): number {
  let hash = 0;
  for (const ch of name) hash = (Math.imul(31, hash) + ch.charCodeAt(0)) | 0;
  return hash;
}

export function now(): number {
  return Date.now();
}

export function json(value: unknown): string {
  return JSON.stringify(value ?? null);
}

export function parseJson<T>(value: string | null | undefined, fallback: T): T {
  if (value === null || value === undefined || value === "") return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

/** Test hook: close a cached client so new settings apply. */
export async function resetDbForTests(): Promise<void> {
  await closeDb();
}
