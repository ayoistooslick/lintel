import { directSql, withAdvisoryLock } from "./index";
import { migrations } from "./migrations";

export interface MigrationResult {
  applied: number[];
  alreadyApplied: number[];
}

/**
 * Apply pending PostgreSQL migrations.
 *
 * - Runs on a direct connection, not the pooled one, because a transaction is
 *   session state.
 * - Takes an advisory lock, so two instances deploying at the same time cannot
 *   race the same migration.
 * - Each migration is a single transaction: a failure rolls it back and leaves
 *   the schema version untouched.
 */
export async function runMigrations(): Promise<MigrationResult> {
  return withAdvisoryLock("lintel-schema-migrations", async () => {
    const db = await directSql();
    await db`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL DEFAULT '',
        applied_at BIGINT NOT NULL
      )
    `;
    const appliedRows = await db`SELECT version FROM schema_migrations ORDER BY version`;
    const appliedSet = new Set(appliedRows.map((row) => Number(row.version)));
    const applied: number[] = [];
    const alreadyApplied: number[] = [];

    for (const migration of migrations) {
      if (appliedSet.has(migration.version)) {
        alreadyApplied.push(migration.version);
        continue;
      }
      await db.begin(async (tx) => {
        await tx.unsafe(migration.sql);
        await tx`
          INSERT INTO schema_migrations (version, name, applied_at)
          VALUES (${migration.version}, ${migration.name}, ${Date.now()})
        `;
      });
      applied.push(migration.version);
    }
    return { applied, alreadyApplied };
  });
}
