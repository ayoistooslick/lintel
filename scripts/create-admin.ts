import { runMigrations } from "../src/server/db/migrate";
import { closeDb } from "../src/server/db";
import { bootstrapAdministrator } from "../src/server/admin/bootstrap";

/**
 * Create or promote an administrator account. Credentials are supplied
 * explicitly — there is no default administrator password in source control.
 *
 *   bun scripts/create-admin.ts <email> <password> ["Display Name"]
 *
 * The LINTEL_ADMIN_EMAIL / LINTEL_ADMIN_PASSWORD environment variables are
 * also accepted. Re-running the script never overwrites an existing
 * administrator's password or role.
 */
const email = (process.argv[2] ?? process.env.LINTEL_ADMIN_EMAIL ?? "").trim().toLowerCase();
const password = process.argv[3] ?? process.env.LINTEL_ADMIN_PASSWORD ?? "";
const name = process.argv[4] ?? process.env.LINTEL_ADMIN_NAME ?? "Administrator";

if (!email || !email.includes("@")) {
  console.error("Usage: bun scripts/create-admin.ts <email> <password> [name]");
  process.exit(1);
}
if (!password || password.length < 8) {
  console.error("Password must be at least 8 characters.");
  process.exit(1);
}

try {
  await runMigrations();
  const result = await bootstrapAdministrator({ email, password, name });
  if (result.created) {
    console.log(`Created administrator ${email}.`);
  } else if (result.promoted) {
    console.log(`Promoted existing account ${email} to administrator; its password was not changed.`);
  } else if (result.unchanged) {
    console.log(`${email} is already an administrator. Nothing was changed.`);
  } else {
    console.error(`Administrator bootstrap skipped: ${result.reason ?? "unknown"}.`);
    process.exitCode = 1;
  }
} finally {
  await closeDb();
}
