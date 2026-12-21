import { getDb, now, transaction } from "../db";
import { verifyPassword } from "../lib/crypto";
import { conflict, forbidden, validationFailed } from "../lib/errors";
import { recordAudit } from "../lib/audit";
import { getObjectStore } from "../storage";
import { cancelSubscriptionForAccountDeletion, getSubscription, isPaidSubscription } from "../billing/service";
import { deleteInstanceMedia } from "../storage/media";
import type { UserRow } from "../auth/sessions";

export interface AccountDeletionResult {
  deleted: true;
  mediaObjectsRemoved: number;
  retainedPayments: number;
  anonymizedAuditEvents: number;
  deletedJobs: number;
  webhookEventsDeleted: number;
}

/**
 * Delete the signed-in account and all data that belongs to it.
 *
 * The caller must prove ownership with the current password and by typing the
 * account email. Live tournaments block deletion so a running tournament can
 * never be removed by accident. An active paid subscription is stopped at
 * Paystack first; if the provider refuses, nothing local is deleted.
 *
 * Only the given user id is touched. Financial payment records are kept for
 * accounting with the account link cleared, and security audit rows are
 * anonymized rather than erased. Stored media, upload and backup objects are
 * removed before their database rows disappear so no private file is orphaned.
 */
export async function deleteAccount(
  user: UserRow,
  input: { password: string; confirm: string },
): Promise<AccountDeletionResult> {
  if (!verifyPassword(input.password, user.password_hash)) {
    throw validationFailed("Current password is incorrect.");
  }
  const confirmedEmail = input.confirm.trim().toLowerCase();
  if (confirmedEmail === "" || confirmedEmail !== user.email.trim().toLowerCase()) {
    throw validationFailed("Type your account email address to confirm deletion.");
  }

  const db = getDb();

  if (user.role === "admin") {
    const admins = await db.get<{ c: number }>(
      `SELECT COUNT(*) AS c FROM users
       WHERE role = 'admin' AND disabled = 0 AND COALESCE(account_status, 'active') = 'active'`,
    );
    if (Number(admins?.c ?? 0) <= 1) {
      throw forbidden("The last active administrator cannot delete their own account. Add or promote another administrator first.");
    }
  }

  const live = await db.all<{ slug: string }>(
    "SELECT slug FROM instances WHERE user_id = ? AND deleted_at IS NULL ORDER BY created_at ASC LIMIT 5",
    user.id,
  );
  if (live.length > 0) {
    const names = live.map((row) => row.slug).join(", ");
    throw conflict(
      `Delete your live tournaments before deleting your account${names ? `: ${names}` : ""}.`,
    );
  }

  const pendingJob = await db.get<{ id: string }>(
    `SELECT id FROM jobs
     WHERE status IN ('queued','running')
       AND (owner_id = ? OR instance_id IN (SELECT id FROM instances WHERE user_id = ?))
     LIMIT 1`,
    user.id,
    user.id,
  );
  if (pendingJob) {
    throw conflict("Wait for current operations to finish before deleting your account.");
  }

  const subscription = await getSubscription(user.id);
  if (subscription) {
    await cancelSubscriptionForAccountDeletion(subscription);
  }

  const instances = await db.all<{ id: string }>("SELECT id FROM instances WHERE user_id = ?", user.id);
  let mediaObjectsRemoved = 0;
  for (const instance of instances) {
    mediaObjectsRemoved += await deleteInstanceMedia(instance.id);
  }

  // Remove stored objects before the database cascade drops the rows that
  // point at them. Deleting an object twice is safe, so a retry after a partial
  // failure completes cleanly.
  const store = getObjectStore();
  const backupObjects = await db.all<{ storage_key: string | null; storage_driver: string | null }>(
    "SELECT storage_key, storage_driver FROM backups WHERE user_id = ?",
    user.id,
  );
  for (const row of backupObjects) {
    if (row.storage_key && (!row.storage_driver || row.storage_driver === store.driver)) {
      await store.delete(row.storage_key);
    }
  }
  const uploadObjects = await db.all<{ storage_key: string | null; storage_driver: string | null }>(
    "SELECT storage_key, storage_driver FROM uploads WHERE user_id = ?",
    user.id,
  );
  for (const row of uploadObjects) {
    if (row.storage_key && (!row.storage_driver || row.storage_driver === store.driver)) {
      await store.delete(row.storage_key);
    }
  }

  const identities = [user.id, user.email.trim().toLowerCase()];
  if (subscription?.paystack_customer_code) identities.push(subscription.paystack_customer_code);

  const outcome = await transaction(async (tx) => {
    const ts = now();
    // Keep payment history for accounting, without the account link.
    const retainedPayments = await tx.run("UPDATE billing_payments SET user_id = NULL WHERE user_id = ?", user.id);

    // Raw provider webhook bodies can include the account email and customer
    // code, so purge every stored body that references this account.
    let webhookEventsDeleted = 0;
    for (const identity of identities) {
      if (!identity) continue;
      webhookEventsDeleted += await tx.run(
        "DELETE FROM billing_webhook_events WHERE strpos(lower(payload), lower(?)) > 0",
        identity,
      );
    }

    // Jobs and their event logs are removed with the account. Instance and
    // notice rows cascade when the user row is deleted below.
    const deletedJobs = await tx.run(
      `DELETE FROM jobs
       WHERE owner_id = ? OR instance_id IN (SELECT id FROM instances WHERE user_id = ?)`,
      user.id,
      user.id,
    );

    // Security audit rows are kept for abuse investigation, but the identity
    // linked to them is removed.
    const anonymizedAuditEvents = await tx.run(
      "UPDATE audit_events SET actor_id = NULL, actor_email = '' WHERE actor_id = ? OR lower(actor_email) = lower(?)",
      user.id,
      user.email,
    );
    await tx.run(
      "UPDATE audit_events SET target_id = '' WHERE target_type = 'user' AND target_id = ?",
      user.id,
    );

    // Invitations addressed to this email must not keep the address.
    await tx.run("UPDATE invitations SET email = '' WHERE lower(email) = lower(?)", user.email);

    await tx.run("DELETE FROM users WHERE id = ?", user.id);
    return { ts, retainedPayments, anonymizedAuditEvents, deletedJobs, webhookEventsDeleted };
  });

  recordAudit({
    actorId: null,
    action: "account.delete",
    targetType: "account",
    targetId: "deleted",
    meta: {
      retainedPayments: outcome.retainedPayments,
      anonymizedAuditEvents: outcome.anonymizedAuditEvents,
      deletedJobs: outcome.deletedJobs,
      webhookEventsDeleted: outcome.webhookEventsDeleted,
      mediaObjectsRemoved,
    },
  });

  return {
    deleted: true,
    mediaObjectsRemoved,
    retainedPayments: outcome.retainedPayments,
    anonymizedAuditEvents: outcome.anonymizedAuditEvents,
    deletedJobs: outcome.deletedJobs,
    webhookEventsDeleted: outcome.webhookEventsDeleted,
  };
}

/** Whether a subscription would still be charged (used by the UI wording). */
export function hasBillableSubscription(userId: string): Promise<boolean> {
  return getSubscription(userId).then((sub) => Boolean(sub && isPaidSubscription(sub)));
}
