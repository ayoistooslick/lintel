import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { config } from "../config";
import { directSql, toPlaceholders } from "./index";

/**
 * Import Lintel's old SQLite metadata into PostgreSQL.
 *
 * The import is additive and safe to run again:
 *   - rows are inserted with ON CONFLICT DO NOTHING, keyed by their primary key
 *   - ids, password hashes, timestamps, ownership and object keys are preserved
 *   - auto-increment sequences are moved past the imported ids
 *   - a report lists every table, how many rows were copied and how many were
 *     already present, plus relationship checks
 *
 * It never deletes or updates an existing PostgreSQL row. The old SQLite file is
 * left exactly as it was.
 */

export interface ImportReport {
  source: string;
  dryRun: boolean;
  tables: {
    table: string;
    sourceRows: number;
    imported: number;
    skipped: number;
    missingInSource: boolean;
  }[];
  relationships: { check: string; missing: number }[];
}

/** Insertion order respects foreign keys. */
const TABLES = [
  "users",
  "instances",
  "sessions",
  "jobs",
  "job_events",
  "setup_requests",
  "uploads",
  "backups",
  "maintenance_tasks",
  "audit_events",
  "schedules",
  "ai_usage",
  "ai_replies",
  "ai_operations",
  "ai_operation_calls",
] as const;

const CONFLICT_TARGET: Record<string, string> = {
  ai_usage: "(user_id, local_day)",
};

const SEQUENCED: Record<string, string> = {
  job_events: "id",
  audit_events: "id",
  ai_operation_calls: "id",
};

function sqliteColumns(source: Database, table: string): string[] {
  try {
    return (source.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  } catch {
    return [];
  }
}

export async function importSqlite(
  sourcePath: string = config.legacyDbPath,
  options: { dryRun?: boolean } = {},
): Promise<ImportReport> {
  const dryRun = options.dryRun ?? true;
  if (!existsSync(sourcePath)) {
    throw new Error(
      `No SQLite metadata file at ${sourcePath}. Set LINTEL_DB to the old database file, or pass a path.`,
    );
  }
  const source = new Database(sourcePath, { readonly: true });
  const db = await directSql();
  const report: ImportReport = { source: sourcePath, dryRun, tables: [], relationships: [] };

  const pgColumns = new Map<string, Set<string>>();
  for (const table of TABLES) {
    const rows = await db`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ${table}
    `;
    pgColumns.set(table, new Set(rows.map((r) => String(r.column_name))));
  }

  for (const table of TABLES) {
    const sourceCols = sqliteColumns(source, table);
    if (sourceCols.length === 0) {
      report.tables.push({ table, sourceRows: 0, imported: 0, skipped: 0, missingInSource: true });
      continue;
    }
    const columns = sourceCols.filter((col) => pgColumns.get(table)?.has(col));
    const all = source.query(`SELECT * FROM ${table}`).all() as Record<string, unknown>[];
    let imported = 0;
    let skipped = 0;
    if (dryRun) {
      imported = all.length;
    } else if (columns.length > 0) {
      const conflict = CONFLICT_TARGET[table] ?? "(id)";
      const columnList = columns.map((c) => `"${c}"`).join(", ");
      const placeholders = columns.map(() => "?").join(", ");
      for (const row of all) {
        const values = columns.map((col) => {
          const value = row[col];
          // SQLite booleans are 0/1 integers, which SMALLINT columns accept.
          return value === undefined ? null : value;
        });
        const result = await db.unsafe(
          toPlaceholders(
            `INSERT INTO ${table} (${columnList}) VALUES (${placeholders})
             ON CONFLICT ${conflict} DO NOTHING`,
          ),
          values as never[],
        );
        if (Number(result.count) > 0) imported++;
        else skipped++;
      }
    }
    report.tables.push({ table, sourceRows: all.length, imported, skipped, missingInSource: false });
  }

  if (!dryRun) {
    for (const [table, column] of Object.entries(SEQUENCED)) {
      const exists = pgColumns.get(table)?.has(column);
      if (!exists) continue;
      await db.unsafe(
        `SELECT setval(
           pg_get_serial_sequence('${table}', '${column}'),
           COALESCE((SELECT MAX(${column}) FROM ${table}), 1),
           (SELECT COUNT(*) FROM ${table}) > 0
         )`,
      );
    }
  }

  // Relationship checks: they prove the ids that were imported still join up.
  const checks: [string, string][] = [
    ["tournaments with an owner missing from users", "SELECT COUNT(*) AS c FROM instances i LEFT JOIN users u ON u.id = i.user_id WHERE u.id IS NULL"],
    ["sessions whose user is missing", "SELECT COUNT(*) AS c FROM sessions s LEFT JOIN users u ON u.id = s.user_id WHERE u.id IS NULL"],
    ["jobs whose tournament is missing", "SELECT COUNT(*) AS c FROM jobs j WHERE j.instance_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM instances i WHERE i.id = j.instance_id)"],
    ["uploads whose tournament is missing", "SELECT COUNT(*) AS c FROM uploads u WHERE NOT EXISTS (SELECT 1 FROM instances i WHERE i.id = u.instance_id)"],
    ["backups whose tournament is missing", "SELECT COUNT(*) AS c FROM backups b WHERE NOT EXISTS (SELECT 1 FROM instances i WHERE i.id = b.instance_id)"],
    ["assistant operations whose user is missing", "SELECT COUNT(*) AS c FROM ai_operations o WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = o.user_id)"],
  ];
  for (const [check, sql] of checks) {
    const row = await db.unsafe(sql);
    report.relationships.push({ check, missing: Number((row as unknown as { c: number }[])[0]?.c ?? 0) });
  }

  source.close();
  return report;
}

export function formatImportReport(report: ImportReport): string {
  const lines: string[] = [];
  lines.push(`SQLite import ${report.dryRun ? "(dry run, nothing written)" : "(applied)"}`);
  lines.push(`Source: ${report.source}`);
  lines.push("");
  lines.push("Table                     Source   Imported   Skipped");
  for (const t of report.tables) {
    const name = t.table.padEnd(25);
    if (t.missingInSource) {
      lines.push(`${name} ${"(no such table)".padStart(8)}`);
      continue;
    }
    lines.push(`${name} ${String(t.sourceRows).padStart(8)} ${String(t.imported).padStart(10)} ${String(t.skipped).padStart(9)}`);
  }
  lines.push("");
  lines.push("Relationship checks (0 means every reference resolves):");
  for (const r of report.relationships) lines.push(`  ${r.missing === 0 ? "ok" : "MISSING"}  ${r.check}: ${r.missing}`);
  lines.push("");
  const totalSource = report.tables.reduce((sum, t) => sum + t.sourceRows, 0);
  const totalImported = report.tables.reduce((sum, t) => sum + t.imported, 0);
  lines.push(`Source rows: ${totalSource}. ${report.dryRun ? "Would copy" : "Copied"}: ${totalImported}.`);
  if (report.dryRun) lines.push("Run again with --apply to write the rows.");
  return lines.join("\n");
}
