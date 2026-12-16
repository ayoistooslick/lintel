import { config } from "../config";
import { getDb, now, type DbClient } from "../db";
import { newId } from "../lib/ids";
import { createLogger } from "../lib/logger";
import { getSubscription, isPaidSubscription } from "../billing/service";
import { notify } from "./service";

const log = createLogger("expiry-reminders");

export const REMINDER_OFFSETS_MS: Record<"12h" | "1h", number> = {
  "12h": 12 * 60 * 60 * 1000,
  "1h": 60 * 60 * 1000,
};

/**
 * Create the two reminders for a Free tournament from its authoritative
 * server expiry. Existing rows (for example after a retry) are left untouched.
 */
export async function scheduleExpiryReminders(
  instanceId: string,
  userId: string,
  expiresAt: number,
  db: DbClient = getDb(),
): Promise<void> {
  const ts = now();
  for (const kind of ["12h", "1h"] as const) {
    const dueAt = Number(expiresAt) - REMINDER_OFFSETS_MS[kind];
    // A reminder whose moment already passed is never sent late: it is stored
    // as skipped so the record is honest and no reminder arrives after expiry.
    const status = dueAt <= ts ? "skipped" : "pending";
    await db.run(
      `INSERT INTO instance_expiry_reminders
         (id, instance_id, user_id, kind, due_at, status, sent_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)
       ON CONFLICT (instance_id, kind) DO NOTHING`,
      newId("rem"),
      instanceId,
      userId,
      kind,
      dueAt,
      status,
      ts,
      ts,
    );
  }
}

/** Cancel every pending Free-expiry reminder when an account upgrades. */
export async function cancelExpiryReminders(userId: string, db: DbClient = getDb()): Promise<void> {
  await db.run(
    `UPDATE instance_expiry_reminders
     SET status = 'cancelled', updated_at = ?
     WHERE user_id = ? AND status = 'pending'`,
    now(),
    userId,
  );
}

/**
 * Deliver due reminders. Each row is claimed with a conditional update, so two
 * workers or a restart cannot send the same reminder twice. Timezone is not
 * involved: due_at is an epoch instant derived from the server expiry.
 */
export async function processDueExpiryReminders(): Promise<{ processed: number; sent: number }> {
  const ts = now();
  const due = await getDb().all<{
    id: string;
    instance_id: string;
    user_id: string;
    kind: "12h" | "1h";
    due_at: number;
  }>(
    `SELECT id, instance_id, user_id, kind, due_at FROM instance_expiry_reminders
     WHERE status = 'pending' AND due_at <= ?
     ORDER BY due_at ASC LIMIT 50`,
    ts,
  );
  let processed = 0;
  let sent = 0;
  for (const reminder of due) {
    // Claim atomically. If another worker claimed it, changed = 0.
    const claimed = await getDb().run(
      `UPDATE instance_expiry_reminders
       SET status = 'sent', sent_at = ?, updated_at = ?
       WHERE id = ? AND status = 'pending'`,
      ts,
      ts,
      reminder.id,
    );
    if (claimed === 0) continue;
    processed += 1;

    const instance = await getDb().get<{ id: string; user_id: string; deleted_at: number | null; expires_at: number | null }>(
      "SELECT id, user_id, deleted_at, expires_at FROM instances WHERE id = ?",
      reminder.instance_id,
    );
    const sub = await getSubscription(reminder.user_id).catch(() => null);
    const upgraded = isPaidSubscription(sub, ts);
    const live = Boolean(instance && instance.deleted_at === null && instance.expires_at !== null && Number(instance.expires_at) > ts);
    if (!live || upgraded || instance?.user_id !== reminder.user_id) {
      // Expired, deleted or upgraded accounts never receive a reminder.
      await getDb().run(
        `UPDATE instance_expiry_reminders SET status = ?, updated_at = ? WHERE id = ?`,
        upgraded ? "cancelled" : "skipped",
        now(),
        reminder.id,
      );
      continue;
    }

    const hours = reminder.kind === "12h" ? 12 : 1;
    const label = reminder.kind === "12h" ? "12 hours" : "1 hour";
    const result = await notify({
      userId: reminder.user_id,
      eventKey: `free-expiry:${reminder.instance_id}:${reminder.kind}`,
      category: "expiry_reminder",
      title: `Free tournament expires in ${label}`,
      body: `Your Free tournament expires in ${hours === 1 ? "1 hour" : "12 hours"}. Upgrade to keep it running.`,
      url: `${config.baseUrl}/billing?instance=${encodeURIComponent(reminder.instance_id)}`,
    });
    if (result.status === "suppressed") {
      // Preference disabled: record as skipped, not repeatedly attempted.
      await getDb().run(
        "UPDATE instance_expiry_reminders SET status = 'skipped', updated_at = ? WHERE id = ?",
        now(),
        reminder.id,
      );
    } else {
      sent += 1;
      log.info("free expiry reminder dispatched", {
        instanceId: reminder.instance_id,
        kind: reminder.kind,
        status: result.status,
      });
    }
  }
  return { processed, sent };
}
