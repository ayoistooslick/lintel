import { spawnSync } from "node:child_process";

export type Row = Record<string, unknown>;

type QueryResult = { changes: number };

function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  return `'${String(value).replaceAll("'", "''")}'`;
}

function bind(sql: string, params: unknown[]): string {
  let index = 0;
  return sql.replaceAll("?", () => sqlLiteral(params[index++]));
}

function postgresSql(sql: string): string {
  return sql
    .replace(/INTEGER PRIMARY KEY AUTOINCREMENT/gi, "BIGSERIAL PRIMARY KEY")
    .replace(/\bINTEGER\b/gi, "BIGINT")
    .replace(/CREATE TABLE(?! IF NOT EXISTS)/gi, "CREATE TABLE IF NOT EXISTS")
    .replace(/CREATE INDEX(?! IF NOT EXISTS)/gi, "CREATE INDEX IF NOT EXISTS")
    .replace(/ADD COLUMN(?! IF NOT EXISTS)/gi, "ADD COLUMN IF NOT EXISTS")
    .replace(/INSERT OR IGNORE INTO/gi, "INSERT INTO")
    .replace(/;\s*$/, "");
}

export class PostgresCompat {
  private readonly env: NodeJS.ProcessEnv;

  constructor(url: string) {
    const parsed = new URL(url);
    this.env = {
      ...process.env,
      PGHOST: parsed.hostname,
      PGPORT: parsed.port || "5432",
      PGUSER: decodeURIComponent(parsed.username),
      PGPASSWORD: decodeURIComponent(parsed.password),
      PGDATABASE: decodeURIComponent(parsed.pathname.replace(/^\//, "")),
      PGSSLMODE: parsed.searchParams.get("sslmode") ?? "require",
    };
  }

  private execute(sql: string): string {
    const result = spawnSync("psql", ["-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-c", sql], {
      env: this.env,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error((result.stderr || result.stdout || "PostgreSQL query failed").trim());
    return result.stdout.trim();
  }

  exec(sql: string): void {
    const translated = postgresSql(sql).replace(/(^|\n)\s*PRAGMA[^;]+;?/gi, "");
    if (translated.trim()) this.execute(translated);
  }

  repairIntegerColumns(): void {
    this.execute(`
      DO $$
      DECLARE item RECORD;
      BEGIN
        FOR item IN
          SELECT table_name, column_name
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name IN (SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE')
            AND data_type = 'integer'
        LOOP
          EXECUTE format('ALTER TABLE %I ALTER COLUMN %I TYPE BIGINT', item.table_name, item.column_name);
        END LOOP;
      END $$
    `);
  }

  query(sql: string) {
    const self = this;
    return {
      all(...params: unknown[]): Row[] {
        const statement = postgresSql(bind(sql, params)).trim();
        const wrapped = /^(UPDATE|INSERT|DELETE)\b/i.test(statement) && /\bRETURNING\b/i.test(statement)
          ? `WITH result AS (${statement}) SELECT COALESCE(json_agg(to_jsonb(result.*)), '[]'::json) FROM result`
          : `SELECT COALESCE(json_agg(to_jsonb(result.*)), '[]'::json) FROM (${statement}) AS result`;
        const output = self.execute(wrapped);
        const parsed = output ? (JSON.parse(output) as Array<Row | null>) : [];
        return parsed.filter((row): row is Row => row !== null);
      },
      get(...params: unknown[]): Row | undefined {
        return this.all(...params)[0];
      },
      run(...params: unknown[]): QueryResult {
        const output = self.execute(postgresSql(bind(sql, params)));
        const match = output.match(/(?:INSERT|UPDATE|DELETE|MERGE)\s+(?:\S+\s+)?(\d+)\s*$/i);
        return { changes: match ? Number(match[1]) : 0 };
      },
    };
  }

  transaction<T>(callback: () => T): () => T {
    // Each operation uses a short-lived psql connection. The migration runner
    // still gets its expected callable transaction shape, while PostgreSQL
    // keeps each individual DDL/DML statement atomic.
    return callback;
  }

  close(): void {
    // psql uses one short-lived connection per operation.
  }
}
