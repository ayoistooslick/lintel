import { runMigrations } from "../src/server/db/migrate";
import { closeDb, getDb, now } from "../src/server/db";
import { hashPassword } from "../src/server/lib/crypto";
import { newId } from "../src/server/lib/ids";

/**
 * Create an administrator account. Credentials are supplied explicitly —
 * there is no default administrator password anywhere in Lintel.
 *
 *   bun scripts/create-admin.ts <email> <password> ["Display Name"]
 *
 * The LINTEL_ADMIN_EMAIL / LINTEL_ADMIN_PASSWORD environment variables are
 * also accepted instead of arguments.
 */
const email = (process.argv[2] ?? process.env.LINTEL_ADMIN_EMAIL ?? "").trim().toLowerCase();
const password = process.argv[3] ?? process.env.LINTEL_ADMIN_PASSWORD ?? "";
const name = process.argv[4] ?? "Administrator";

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
  const db = getDb();
  const existing = await db.get<{ id: string; role: string }>(
    "SELECT id, role FROM users WHERE lower(email) = ? ORDER BY created_at ASC LIMIT 1",
    email,
  );

  if (existing) {
    await db.run(
      "UPDATE users SET role = 'admin', password_hash = ?, disabled = 0, updated_at = ? WHERE id = ?",
      hashPassword(password),
      now(),
      existing.id,
    );
    console.log(`Updated ${email} to administrator with a new password.`);
  } else {
    const id = newId("usr");
    await db.run(
      `INSERT INTO users (id, email, name, password_hash, role, disabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'admin', 0, ?, ?)`,
      id,
      email,
      name,
      hashPassword(password),
      now(),
      now(),
    );
    console.log(`Created administrator ${email}.`);
  }
} finally {
  await closeDb();
}
