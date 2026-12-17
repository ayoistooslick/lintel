import { config } from "../config";
import { getDb, now, transaction } from "../db";
import { hashPassword } from "../lib/crypto";
import { newId } from "../lib/ids";
import { createLogger } from "../lib/logger";
import { recordAudit } from "../lib/audit";

const log = createLogger("admin-bootstrap");

export interface BootstrapResult {
  created: boolean;
  promoted: boolean;
  unchanged: boolean;
  skipped: boolean;
  reason?: string;
  userId?: string;
  email: string;
}

/**
 * Create or preserve the initial administrator. This is safe to run on every
 * deployment:
 * - creates the account with a hashed password when it does not exist;
 * - grants the administrator role to an existing non-admin account;
 * - never changes the role, password or state of an existing administrator.
 */
export async function bootstrapAdministrator(
  input: { email?: string; password?: string; name?: string } = {},
): Promise<BootstrapResult> {
  const email = (input.email ?? config.adminEmail).trim().toLowerCase();
  const password = input.password ?? config.adminPassword;
  const name = (input.name ?? config.adminName).trim() || "Administrator";
  if (!email || !email.includes("@")) {
    return { created: false, promoted: false, unchanged: false, skipped: true, reason: "invalid_email", email };
  }
  if (!password) {
    return { created: false, promoted: false, unchanged: false, skipped: true, reason: "no_password", email };
  }
  if (password.length < 8) {
    return { created: false, promoted: false, unchanged: false, skipped: true, reason: "weak_password", email };
  }

  return transaction(async (tx) => {
    // Serialize concurrent deployments/restarts so two runners cannot race.
    await tx.run("SELECT pg_advisory_xact_lock(hashtext(?))", "lintel-admin-bootstrap");
    const existing = await tx.get<{
      id: string;
      email: string;
      role: string;
      disabled: number;
      account_status: string;
    }>(
      "SELECT id, email, role, disabled, account_status FROM users WHERE lower(email) = ? ORDER BY created_at ASC LIMIT 1",
      email,
    );
    const ts = now();
    if (existing) {
      if (existing.role === "admin") {
        // Existing administrators are preserved exactly as they are.
        return { created: false, promoted: false, unchanged: true, skipped: false, userId: existing.id, email };
      }
      await tx.run(
        "UPDATE users SET role = 'admin', updated_at = ? WHERE id = ?",
        ts,
        existing.id,
      );
      recordAudit({
        actorId: null,
        actorEmail: email,
        action: "admin.bootstrap_promote",
        targetType: "user",
        targetId: existing.id,
        meta: { reason: "initial administrator bootstrap" },
      });
      return { created: false, promoted: true, unchanged: false, skipped: false, userId: existing.id, email };
    }

    const id = newId("usr");
    await tx.run(
      `INSERT INTO users
         (id, email, name, password_hash, role, disabled, created_at, updated_at, plan, email_verified_at, account_status, status_updated_at)
       VALUES (?, ?, ?, ?, 'admin', 0, ?, ?, 'free', ?, 'active', ?)`,
      id,
      email,
      name,
      hashPassword(password),
      ts,
      ts,
      ts,
      ts,
    );
    recordAudit({
      actorId: null,
      actorEmail: email,
      action: "admin.bootstrap_create",
      targetType: "user",
      targetId: id,
      meta: { reason: "initial administrator bootstrap" },
    });
    return { created: true, promoted: false, unchanged: false, skipped: false, userId: id, email };
  });
}

/** Called during server startup. Never throws because of missing config. */
export async function bootstrapAdministratorFromEnv(): Promise<void> {
  try {
    const result = await bootstrapAdministrator();
    if (result.skipped) {
      log.info("administrator bootstrap skipped", { reason: result.reason, email: result.email });
    } else if (result.created) {
      log.info("initial administrator created", { email: result.email });
    } else if (result.promoted) {
      log.info("existing account promoted to administrator", { email: result.email });
    } else {
      log.debug("administrator bootstrap found existing administrator", { email: result.email });
    }
  } catch (err) {
    log.warn("administrator bootstrap failed", { message: err instanceof Error ? err.message : String(err) });
  }
}

/** Test hook: run the bootstrap for a specific database row set. */
export async function bootstrapAdministratorForTests(opts: { email?: string; password?: string; name?: string } = {}) {
  return bootstrapAdministrator(opts);
}

export async function countActiveAdmins(): Promise<number> {
  const row = await getDb().get<{ c: number }>(
    `SELECT COUNT(*) AS c FROM users
     WHERE role = 'admin' AND disabled = 0
       AND COALESCE(account_status, 'active') = 'active'`,
  );
  return Number(row?.c ?? 0);
}
