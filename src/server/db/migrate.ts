import { getDb } from "./index";
import { migrations } from "./migrations";

export interface MigrationResult {
  applied: number[];
  alreadyApplied: number[];
}

/** Apply pending migrations. Safe to call on every boot. */
export function runMigrations(): MigrationResult {
  const db = getDb();
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    applied_at INTEGER NOT NULL
  );`);
  const appliedRows = db
    .query("SELECT version FROM schema_migrations ORDER BY version")
    .all() as { version: number }[];
  const appliedSet = new Set(appliedRows.map((r) => r.version));
  const applied: number[] = [];
  const alreadyApplied: number[] = [];

  for (const migration of migrations) {
    if (appliedSet.has(migration.version)) {
      alreadyApplied.push(migration.version);
      continue;
    }
    (db as { transaction: (callback: () => void) => () => void }).transaction(() => {
      db.exec(migration.sql);
      db.query("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(
        migration.version,
        migration.name,
        Date.now(),
      );
    })();
    applied.push(migration.version);
  }
  return { applied, alreadyApplied };
}
