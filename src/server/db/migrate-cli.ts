import { runMigrations } from "./migrate";

const result = runMigrations();
if (result.applied.length === 0) {
  console.log(`Database up to date (${result.alreadyApplied.length} migrations applied).`);
} else {
  console.log(`Applied migrations: ${result.applied.join(", ")}`);
}
