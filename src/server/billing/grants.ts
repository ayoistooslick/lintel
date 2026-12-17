import { getDb, now, transaction, type DbClient } from "../db";
import { conflict, notFound } from "../lib/errors";
import { newId } from "../lib/ids";
import type { SubscriptionRow } from "./service";
import { isSubscriptionActive, subscriptionPlanId } from "./service";

export interface ComplimentaryGrantInput {
  userId: string;
  grantedBy: string | null;
  /** 0 or null means access does not expire. */
  days?: number | null;
  reason?: string;
  nowMs?: number;
}

export interface ComplimentaryGrantResult {
  granted: boolean;
  subscription: SubscriptionRow | null;
  expiresAt: number | null;
}

/**
 * Apply a complimentary entitlement inside an existing transaction. This uses
 * the same billing_subscriptions table and access rules as paid plans; it is
 * not a separate plan system.
 */
export async function applyComplimentaryGrant(
  tx: DbClient,
  input: ComplimentaryGrantInput,
): Promise<ComplimentaryGrantResult> {
  const ts = input.nowMs ?? now();
  await tx.run("SELECT pg_advisory_xact_lock(hashtext(?))", `lintel-billing:${input.userId}`);
  const existing = await tx.get<SubscriptionRow>(
    "SELECT * FROM billing_subscriptions WHERE user_id = ?",
    input.userId,
  );
  if (existing && existing.source !== "complimentary" && isSubscriptionActive(existing, ts)) {
    throw conflict("This account already has an active paid subscription");
  }
  const days = input.days === null || input.days === undefined ? 0 : Math.max(0, Math.floor(input.days));
  const expiresAt = days > 0 ? ts + days * 24 * 60 * 60 * 1000 : null;
  const id = existing?.id ?? newId("sub");
  const reason = (input.reason ?? "").trim() || "Complimentary access";
  if (existing) {
    await tx.run(
      `UPDATE billing_subscriptions
       SET plan_id = NULL, currency = 'NGN', amount_minor = 0, status = 'active',
           current_period_start = ?, current_period_end = ?, next_payment_date = ?,
           cancel_at_period_end = 0, canceled_at = NULL, grace_until = NULL,
           checkout_reference = NULL, checkout_authorization_url = NULL, checkout_expires_at = NULL,
           checkout_status = NULL, checkout_plan_interval = NULL,
           source = 'complimentary', granted_by = ?, granted_at = ?, grant_expires_at = ?, grant_reason = ?,
           updated_at = ?
       WHERE user_id = ?`,
      ts,
      expiresAt,
      expiresAt,
      input.grantedBy,
      ts,
      expiresAt,
      reason,
      ts,
      input.userId,
    );
  } else {
    await tx.run(
      `INSERT INTO billing_subscriptions
         (id, user_id, plan_id, currency, amount_minor, status, current_period_start, current_period_end,
          next_payment_date, cancel_at_period_end, created_at, updated_at, source, granted_by, granted_at,
          grant_expires_at, grant_reason)
       VALUES (?, ?, NULL, 'NGN', 0, 'active', ?, ?, ?, 0, ?, ?, 'complimentary', ?, ?, ?, ?)`,
      id,
      input.userId,
      ts,
      expiresAt,
      expiresAt,
      ts,
      ts,
      input.grantedBy,
      ts,
      expiresAt,
      reason,
    );
  }
  // A complimentary account has full access, so its existing tournaments lose
  // the Free-plan lifetime and pending expiry reminders are cancelled.
  await tx.run(
    "UPDATE instances SET expires_at = NULL, updated_at = ? WHERE user_id = ? AND deleted_at IS NULL AND expires_at IS NOT NULL",
    ts,
    input.userId,
  );
  await tx.run(
    "UPDATE instance_expiry_reminders SET status = 'cancelled', updated_at = ? WHERE user_id = ? AND status = 'pending'",
    ts,
    input.userId,
  );
  await tx.run(
    "UPDATE users SET plan = ?, updated_at = ? WHERE id = ?",
    "monthly",
    ts,
    input.userId,
  );
  const subscription = await tx.get<SubscriptionRow>(
    "SELECT * FROM billing_subscriptions WHERE user_id = ?",
    input.userId,
  );
  return { granted: true, subscription, expiresAt };
}

export async function grantComplimentaryAccess(input: ComplimentaryGrantInput): Promise<ComplimentaryGrantResult> {
  return transaction((tx) => applyComplimentaryGrant(tx, input));
}

export async function revokeComplimentaryAccess(
  userId: string,
  opts: { nowMs?: number } = {},
): Promise<{ revoked: boolean; subscription: SubscriptionRow | null }> {
  const ts = opts.nowMs ?? now();
  return transaction(async (tx) => {
    await tx.run("SELECT pg_advisory_xact_lock(hashtext(?))", `lintel-billing:${userId}`);
    const existing = await tx.get<SubscriptionRow>(
      "SELECT * FROM billing_subscriptions WHERE user_id = ?",
      userId,
    );
    if (!existing) throw notFound("This account has no complimentary access to revoke");
    if (existing.source !== "complimentary") {
      throw conflict("This account has a paid subscription, not a complimentary grant");
    }
    await tx.run(
      `UPDATE billing_subscriptions
       SET status = 'expired', grant_expires_at = ?, current_period_end = ?, next_payment_date = NULL,
           cancel_at_period_end = 1, canceled_at = ?, updated_at = ?
       WHERE user_id = ?`,
      ts,
      ts,
      ts,
      ts,
      userId,
    );
    await tx.run("UPDATE users SET plan = 'free', updated_at = ? WHERE id = ?", ts, userId);
    const subscription = await tx.get<SubscriptionRow>(
      "SELECT * FROM billing_subscriptions WHERE user_id = ?",
      userId,
    );
    return { revoked: true, subscription };
  });
}

/** Admin detail helper: effective plan/subscription state for a user row. */
export async function subscriptionSummary(userId: string): Promise<{
  status: string;
  planId: string;
  planName: string;
  active: boolean;
  source: string | null;
  currentPeriodEnd: number | null;
  grantExpiresAt: number | null;
  cancelAtPeriodEnd: boolean;
} | null> {
  const sub = await getDb().get<SubscriptionRow>(
    "SELECT * FROM billing_subscriptions WHERE user_id = ?",
    userId,
  );
  if (!sub) return null;
  const planId = subscriptionPlanId(sub);
  return {
    status: sub.status,
    planId,
    planName: planId === "complimentary" ? "Complimentary" : planId === "weekly" ? "Weekly" : planId === "monthly" ? "Monthly" : "Free",
    active: isSubscriptionActive(sub),
    source: sub.source ?? null,
    currentPeriodEnd: sub.current_period_end ?? null,
    grantExpiresAt: sub.grant_expires_at ?? null,
    cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
  };
}
