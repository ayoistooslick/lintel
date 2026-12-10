import { closeDb } from "../src/server/db";
import { formatImportReport, importSqlite } from "../src/server/db/import-sqlite";

/**
 * Copy Lintel's old SQLite metadata into PostgreSQL.
 *
 *   bun scripts/import-sqlite.ts [path/to/lintel.sqlite3] [--apply]
 *
 * Without --apply it prints what it would copy and changes nothing. With
 * --apply it inserts missing rows, preserves ids and timestamps, and is safe to
 * run again. The SQLite file is never modified or deleted.
 */
const args = process.argv.slice(2);
const apply = args.includes("--apply");
const path = args.find((arg) => !arg.startsWith("--"));

try {
  const report = await importSqlite(path, { dryRun: !apply });
  console.log(formatImportReport(report));
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
} finally {
  await closeDb();
}
