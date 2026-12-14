import crypto from "node:crypto";
import { config } from "../config";
import { getDb, now, transaction } from "../db";
import { newId } from "../lib/ids";
import { AppError, badRequest, conflict, forbidden, notFound, serviceUnavailable, validationFailed } from "../lib/errors";
import { createLogger } from "../lib/logger";
import type { UserRow } from "../auth/sessions";

const log = createLogger("billing");

export const BILLING_PLANS = [
  { currency: "USD", amountMinor: 1000, name: "Lintel Pro (USD)" },
  { currency: "NGN", amountMinor: 1500000, name: "Lintel Pro (NGN)" },
] as const;

const PAYSTACK_BASE = "https://api.paystack.co";
const GRACE_DAYS = 3;
const PERIOD_DAYS = 30;

export interface PlanRow {
  id: string;
  currency: string;
  amount_minor: number;
  interval: string;
  name: string;
  paystack_plan_code: string | null;
  paystack_plan_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface SubscriptionRow {
  id: string;
  user_id: string;
  plan_id: string | null;
  currency: string;
  amount_minor: number;
  checkout_reference: string | null;
  paystack_customer_code: string | null;
  paystack_subscription_code: string | null;
  paystack_email_token: string | null;
  status: string;
  current_period_start: number | null;
  current_period_end: number | null;
  next_payment_date: number | null;
  cancel_at_period_end: number;
  canceled_at: number | null;
  grace_until: number | null;
  created_at: number;
  updated_at: number;
}

export interface PaymentRow {
  id: string;
  user_id: string;
  subscription_id: string | null;
  paystack_reference: string;
  paystack_transaction_id: string | null;
  amount_minor: number;
  currency: string;
  status: string;
  failure_reason: string;
  paid_at: number | null;
  created_at: number;
}

function paystackSecret(): string {
  if (!config.paystackSecretKey) throw serviceUnavailable("Paystack is not configured");
  return config.paystackSecretKey;
}

async function paystackRequest<T = any>(path: string, method = "GET", body?: unknown): Promise<T> {
  const key = paystackSecret();
  const res = await fetch(`${PAYSTACK_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: any;
  try {
    json = await res.json();
  } catch {
    throw new AppError("service_unavailable", "Paystack returned an unreadable response");
  }
  if (!res.ok || json?.status === false) {
    const msg = json?.message || `Paystack request failed (${res.status})`;
    throw new AppError("service_unavailable", msg);
  }
  return json.data as T;
}

export interface PlanSyncError {
  currency: string;
  message: string;
}

export interface PlanSyncResult {
  plans: PlanRow[];
  errors: PlanSyncError[];
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Create or reconcile one local plan row and its Paystack plan.
 *
 * The local row is kept even when Paystack rejects the plan, so the status
 * endpoint can still show the price and report the provider problem. Each
 * currency is independent.
 */
async function syncPlan(def: (typeof BILLING_PLANS)[number]): Promise<PlanRow> {
  let row = await getDb().get<PlanRow>(
    "SELECT * FROM billing_plans WHERE currency = ? AND amount_minor = ? AND interval = 'monthly'",
    def.currency,
    def.amountMinor,
  );
  if (!row) {
    const id = newId("plan");
    const ts = now();
    await getDb().run(
      `INSERT INTO billing_plans (id, currency, amount_minor, interval, name, created_at, updated_at)
       VALUES (?, ?, ?, 'monthly', ?, ?, ?)`,
      id,
      def.currency,
      def.amountMinor,
      def.name,
      ts,
      ts,
    );
    row = await getDb().get<PlanRow>("SELECT * FROM billing_plans WHERE id = ?", id);
  }
  if (!row) throw new Error(`Could not record the ${def.currency} billing plan`);

  if (!row.paystack_plan_code && config.paystackSecretKey) {
    try {
      const data = await paystackRequest<any>("/plan", "POST", {
        name: def.name,
        interval: "monthly",
        amount: def.amountMinor,
        currency: def.currency,
      });
      const code = data?.plan_code ?? data?.planCode ?? null;
      if (!code) throw new Error(`Paystack did not return a plan code for ${def.currency}`);
      await getDb().run(
        "UPDATE billing_plans SET paystack_plan_code = ?, paystack_plan_id = ?, updated_at = ? WHERE id = ?",
        code,
        data?.id ?? null,
        now(),
        row.id,
      );
    } catch (createErr) {
      // A previous deployment may already have made the remote plan. Look for
      // it, but keep a combined error if that lookup also fails.
      let list: any[] | null = null;
      let lookupError: unknown = null;
      try {
        list = await paystackRequest<any[]>("/plan");
      } catch (err) {
        lookupError = err;
      }
      const match = (list || []).find(
        (p: any) =>
          String(p?.currency).toUpperCase() === def.currency &&
          Number(p?.amount) === def.amountMinor &&
          String(p?.interval).toLowerCase() === "monthly",
      );
      if (match) {
        await getDb().run(
          "UPDATE billing_plans SET paystack_plan_code = ?, paystack_plan_id = ?, updated_at = ? WHERE id = ?",
          match.plan_code ?? match.planCode ?? null,
          match.id ?? null,
          now(),
          row.id,
        );
      } else {
        const lookupNote = lookupError
          ? ` Existing-plan lookup also failed: ${errorMessage(lookupError)}`
          : "";
        throw new Error(
          `Paystack plan creation failed for ${def.currency}: ${errorMessage(createErr)}.${lookupNote}`,
        );
      }
    }
    row = await getDb().get<PlanRow>("SELECT * FROM billing_plans WHERE id = ?", row.id);
  }
  return row!;
}

/**
 * Reconcile both plans independently. A provider failure is recorded for that
 * currency and never prevents the other plan or the billing status response.
 */
export async function syncPlans(): Promise<PlanSyncResult> {
  const plans: PlanRow[] = [];
  const errors: PlanSyncError[] = [];
  for (const def of BILLING_PLANS) {
    try {
      plans.push(await syncPlan(def));
    } catch (err) {
      const message = errorMessage(err);
      log.error("billing plan sync failed", { currency: def.currency, message });
      errors.push({ currency: def.currency, message });
      // Show the local price even when the provider rejected the plan.
      const fallback = await getDb()
        .get<PlanRow>(
          "SELECT * FROM billing_plans WHERE currency = ? AND amount_minor = ? AND interval = 'monthly'",
          def.currency,
          def.amountMinor,
        )
        .catch(() => null);
      if (fallback) plans.push(fallback);
    }
  }
  return { plans, errors };
}

/** Keep the old call shape; provider failures are logged by syncPlans. */
export async function ensurePlans(): Promise<PlanRow[]> {
  return (await syncPlans()).plans;
}

export async function getPlan(currency: string): Promise<PlanRow> {
  // Read only. Plan reconciliation belongs to syncPlans, so a status request
  // cannot trigger a provider call or fail because Paystack is unavailable.
  const def = BILLING_PLANS.find((p) => p.currency === currency);
  if (!def) throw validationFailed("Unsupported currency");
  const precise = await getDb().get<PlanRow>(
    "SELECT * FROM billing_plans WHERE currency = ? AND amount_minor = ? AND interval = 'monthly'",
    currency,
    def.amountMinor,
  );
  if (!precise) throw serviceUnavailable("Billing plan is not available");
  return precise;
}

export async function getSubscription(userId: string): Promise<SubscriptionRow | null> {
  return getDb().get<SubscriptionRow>("SELECT * FROM billing_subscriptions WHERE user_id = ?", userId);
}

export function isSubscriptionActive(sub: SubscriptionRow | null, nowMs = Date.now()): boolean {
  if (!sub) return false;
  if (sub.status === "active") {
    return sub.current_period_end === null || nowMs <= sub.current_period_end;
  }
  if (sub.status === "cancelled") {
    return sub.current_period_end !== null && nowMs <= sub.current_period_end;
  }
  if (sub.status === "past_due") {
    return sub.grace_until !== null && nowMs <= sub.grace_until;
  }
  return false;
}

export async function requireActiveSubscription(user: UserRow): Promise<void> {
  const sub = await getSubscription(user.id);
  if (!isSubscriptionActive(sub)) {
    throw new AppError("forbidden", "An active subscription is required for this operation");
  }
}

export async function listPayments(userId: string): Promise<PaymentRow[]> {
  return getDb().all<PaymentRow>(
    "SELECT * FROM billing_payments WHERE user_id = ? ORDER BY created_at DESC LIMIT 50",
    userId,
  );
}

export async function initializeCheckout(user: UserRow, currency: string): Promise<{ authorizationUrl: string; reference: string; accessCode: string | null }> {
  if (!["USD", "NGN"].includes(currency)) throw validationFailed("Unsupported currency");
  const sync = await syncPlans();
  const plan = await getPlan(currency);
  if (!plan.paystack_plan_code) {
    const providerError = sync.errors.find((item) => item.currency === currency)?.message;
    throw serviceUnavailable(
      providerError ?? `${currency} payments are not available because the Paystack plan is not ready`,
    );
  }
  const existing = await getSubscription(user.id);
  if (existing && ["active", "past_due", "pending"].includes(existing.status)) {
    throw conflict("An active subscription already exists for this account");
  }
  const ts = now();
  const reference = `lintel_${crypto.randomUUID()}`;
  const subId = existing ? existing.id : newId("sub");
  if (existing) {
    await getDb().run(
      `UPDATE billing_subscriptions
       SET plan_id = ?, currency = ?, amount_minor = ?, checkout_reference = ?, status = 'pending', updated_at = ?
       WHERE id = ?`,
      plan.id,
      currency,
      plan.amount_minor,
      reference,
      ts,
      subId,
    );
  } else {
    await getDb().run(
      `INSERT INTO billing_subscriptions (id, user_id, plan_id, currency, amount_minor, checkout_reference, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      subId,
      user.id,
      plan.id,
      currency,
      plan.amount_minor,
      reference,
      ts,
      ts,
    );
  }
  await getDb().run(
    `INSERT INTO billing_payments (id, user_id, subscription_id, paystack_reference, amount_minor, currency, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
    newId("pay"),
    user.id,
    subId,
    reference,
    plan.amount_minor,
    currency,
    ts,
  );

  const callbackUrl = `${config.baseUrl}/billing`;
  const data = await paystackRequest<any>("/transaction/initialize", "POST", {
    email: user.email,
    amount: plan.amount_minor,
    currency,
    plan: plan.paystack_plan_code,
    reference,
    callback_url: callbackUrl,
    metadata: { userId: user.id, currency },
  });

  return {
    authorizationUrl: data.authorization_url,
    reference: data.reference ?? reference,
    accessCode: data.access_code ?? null,
  };
}

export async function verifyCheckout(user: UserRow, reference: string): Promise<SubscriptionRow> {
  const sub = await getDb().get<SubscriptionRow>(
    "SELECT * FROM billing_subscriptions WHERE checkout_reference = ?",
    reference,
  );
  const payment = await getDb().get<PaymentRow>(
    "SELECT * FROM billing_payments WHERE paystack_reference = ?",
    reference,
  );
  if (!sub || !payment) throw notFound("Payment not found");
  if (sub.user_id !== user.id || payment.user_id !== user.id) throw forbidden("This payment does not belong to your account");

  // Idempotent: already verified.
  if (payment.status === "success" && sub.status === "active") {
    return (await getSubscription(user.id))!;
  }

  const data = await paystackRequest<any>(`/transaction/verify/${encodeURIComponent(reference)}`, "GET");
  if (data.status !== "success") {
    await getDb().run(
      "UPDATE billing_payments SET status = 'failed', failure_reason = ? WHERE paystack_reference = ?",
      String(data.gateway_response ?? "verification failed"),
      reference,
    );
    throw badRequest("Payment was not successful");
  }
  if (Number(data.amount) !== sub.amount_minor || String(data.currency).toUpperCase() !== sub.currency) {
    throw badRequest("Payment amount or currency does not match");
  }

  const ts = now();
  const periodEnd = ts + PERIOD_DAYS * 24 * 60 * 60 * 1000;
  const customerCode =
    typeof data.customer === "string" ? data.customer : data.customer?.customer_code ?? data.customer?.code ?? sub.paystack_customer_code;
  const subscriptionCode = data.subscription_code ?? data.subscription?.subscription_code ?? sub.paystack_subscription_code;
  const emailToken = data.email_token ?? data.subscription?.email_token ?? sub.paystack_email_token;

  await transaction(async (tx) => {
    await tx.run(
      `UPDATE billing_subscriptions
       SET status = 'active', paystack_customer_code = ?, paystack_subscription_code = ?, paystack_email_token = ?,
           current_period_start = ?, current_period_end = ?, next_payment_date = ?, checkout_reference = NULL, updated_at = ?
       WHERE id = ?`,
      customerCode,
      subscriptionCode,
      emailToken,
      ts,
      periodEnd,
      periodEnd,
      ts,
      sub.id,
    );
    await tx.run(
      `UPDATE billing_payments SET status = 'success', paystack_transaction_id = ?, paid_at = ?, amount_minor = ?, currency = ? WHERE paystack_reference = ?`,
      data.id ?? null,
      ts,
      Number(data.amount),
      String(data.currency).toUpperCase(),
      reference,
    );
  });

  return (await getSubscription(user.id))!;
}

export async function cancelSubscription(user: UserRow): Promise<SubscriptionRow> {
  const sub = await getSubscription(user.id);
  if (!sub) throw notFound("No subscription found");
  if (sub.paystack_subscription_code && sub.paystack_email_token) {
    try {
      await paystackRequest<any>("/subscription/disable", "POST", {
        code: sub.paystack_subscription_code,
        token: sub.paystack_email_token,
      });
    } catch (err) {
      log.warn("paystack disable failed", { message: err instanceof Error ? err.message : String(err) });
    }
  }
  const ts = now();
  await getDb().run(
    `UPDATE billing_subscriptions SET status = 'cancelled', cancel_at_period_end = 1, canceled_at = ?, updated_at = ? WHERE user_id = ?`,
    ts,
    ts,
    user.id,
  );
  return (await getSubscription(user.id))!;
}

function customerCodeFrom(data: any): string | null {
  if (!data) return null;
  if (typeof data.customer === "string") return data.customer;
  return data.customer?.customer_code ?? data.customer?.code ?? data.customer_code ?? null;
}

async function findSubscriptionByCustomerOrCode(customerCode: string | null, subscriptionCode: string | null, userIdHint: string | null): Promise<SubscriptionRow | null> {
  if (subscriptionCode) {
    const byCode = await getDb().get<SubscriptionRow>(
      "SELECT * FROM billing_subscriptions WHERE paystack_subscription_code = ?",
      subscriptionCode,
    );
    if (byCode) return byCode;
  }
  if (customerCode) {
    const byCust = await getDb().get<SubscriptionRow>(
      "SELECT * FROM billing_subscriptions WHERE paystack_customer_code = ?",
      customerCode,
    );
    if (byCust) return byCust;
  }
  if (userIdHint) {
    return getSubscription(userIdHint);
  }
  return null;
}

export async function handleWebhookEvent(payload: any, raw: string): Promise<void> {
  const event = String(payload?.event ?? "");
  const data = payload?.data ?? {};
  const eventId = String(
    payload?.id ?? payload?.event_id ?? `${event}:${data?.id ?? data?.reference ?? data?.subscription_code ?? data?.transaction?.reference ?? crypto.createHash("sha256").update(raw).digest("hex")}`,
  );

  // Idempotency.
  const existing = await getDb().get<{ id: string }>("SELECT id FROM billing_webhook_events WHERE id = ?", eventId);
  if (existing) {
    log.info("duplicate webhook ignored", { eventId, event });
    return;
  }
  try {
    await getDb().run(
      "INSERT INTO billing_webhook_events (id, event_type, paystack_reference, processed_at, payload) VALUES (?, ?, ?, ?, ?)",
      eventId,
      event,
      data?.reference ?? data?.transaction?.reference ?? null,
      now(),
      JSON.stringify(payload ?? {}),
    );
  } catch {
    // Another worker inserted it; treat as duplicate.
    log.info("duplicate webhook ignored", { eventId, event });
    return;
  }

  const customerCode = customerCodeFrom(data);
  const subscriptionCode = data?.subscription_code ?? data?.subscription?.subscription_code ?? data?.code ?? null;
  const userIdHint = (data?.metadata?.userId ?? data?.metadata?.user_id ?? null) as string | null;

  try {
    switch (event) {
      case "subscription.create": {
        let sub = await findSubscriptionByCustomerOrCode(customerCode, subscriptionCode, userIdHint);
        if (!sub && data?.customer?.email) {
          const u = await getDb().get<{ id: string }>(
            "SELECT id FROM users WHERE lower(email) = ? ORDER BY created_at ASC LIMIT 1",
            String(data.customer.email).toLowerCase(),
          );
          if (u) sub = await getSubscription(u.id);
        }
        if (sub) {
          const ts = now();
          const nextPayment = data?.next_payment_date ? Date.parse(data.next_payment_date) : null;
          await getDb().run(
            `UPDATE billing_subscriptions
             SET paystack_customer_code = COALESCE(?, paystack_customer_code),
                 paystack_subscription_code = COALESCE(?, paystack_subscription_code),
                 paystack_email_token = COALESCE(?, paystack_email_token),
                 status = ?,
                 next_payment_date = COALESCE(?, next_payment_date),
                 current_period_end = COALESCE(?, current_period_end),
                 updated_at = ?
             WHERE id = ?`,
            customerCode,
            subscriptionCode,
            data?.email_token ?? null,
            String(data?.status ?? "active").toLowerCase() === "active" ? "active" : sub.status,
            nextPayment,
            nextPayment,
            ts,
            sub.id,
          );
        }
        break;
      }
      case "charge.success": {
        const reference = data?.reference ?? data?.transaction?.reference ?? null;
        // Find or create payment.
        let sub = await findSubscriptionByCustomerOrCode(customerCode, subscriptionCode, userIdHint);
        if (!sub && userIdHint) sub = await getSubscription(userIdHint);
        if (reference) {
          const existingPayment = await getDb().get<PaymentRow>(
            "SELECT * FROM billing_payments WHERE paystack_reference = ?",
            reference,
          );
          if (existingPayment) {
            // Already recorded; ensure subscription active.
            if (sub) {
              const ts = now();
              const periodEnd = (sub.current_period_end ?? ts) < ts ? ts + PERIOD_DAYS * 86400000 : (sub.current_period_end as number);
              // Extend if this is a new period.
              const newEnd = Math.max(periodEnd, ts + PERIOD_DAYS * 86400000);
              await getDb().run(
                `UPDATE billing_subscriptions SET status='active', current_period_start=COALESCE(current_period_start,current_period_start), current_period_end=?, next_payment_date=?, updated_at=? WHERE id=?`,
                newEnd,
                newEnd,
                ts,
                sub.id,
              );
            }
            break;
          }
        }
        if (sub) {
          const ts = now();
          const amount = Number(data?.amount ?? sub.amount_minor);
          const currency = String(data?.currency ?? sub.currency).toUpperCase();
          const periodEnd = ts + PERIOD_DAYS * 86400000;
          await transaction(async (tx) => {
            if (reference) {
              await tx.run(
                `INSERT INTO billing_payments (id, user_id, subscription_id, paystack_reference, paystack_transaction_id, amount_minor, currency, status, paid_at, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 'success', ?, ?)
                 ON CONFLICT (paystack_reference) DO NOTHING`,
                newId("pay"),
                sub!.user_id,
                sub!.id,
                reference,
                data?.id ?? null,
                amount,
                currency,
                ts,
                ts,
              );
            }
            await tx.run(
              `UPDATE billing_subscriptions SET status='active', paystack_customer_code=COALESCE(?,paystack_customer_code), paystack_subscription_code=COALESCE(?,paystack_subscription_code), current_period_start=?, current_period_end=?, next_payment_date=?, updated_at=? WHERE id=?`,
              customerCode,
              subscriptionCode,
              ts,
              periodEnd,
              periodEnd,
              ts,
              sub!.id,
            );
          });
        }
        break;
      }
      case "invoice.payment_failed": {
        const sub = await findSubscriptionByCustomerOrCode(customerCode, subscriptionCode, userIdHint);
        if (sub) {
          const ts = now();
          const grace = ts + GRACE_DAYS * 86400000;
          await getDb().run(
            `UPDATE billing_subscriptions SET status='past_due', grace_until=?, updated_at=? WHERE id=?`,
            grace,
            ts,
            sub.id,
          );
        }
        break;
      }
      case "invoice.create":
      case "invoice.update": {
        // Acknowledge; no state change required beyond logging.
        log.info("invoice event", { event, subscriptionCode, customerCode });
        break;
      }
      case "subscription.not_renew": {
        const sub = await findSubscriptionByCustomerOrCode(customerCode, subscriptionCode, userIdHint);
        if (sub) {
          const ts = now();
          await getDb().run(
            `UPDATE billing_subscriptions SET status='cancelled', cancel_at_period_end=1, canceled_at=COALESCE(canceled_at,?), updated_at=? WHERE id=?`,
            ts,
            ts,
            sub.id,
          );
        }
        break;
      }
      case "subscription.disable": {
        const sub = await findSubscriptionByCustomerOrCode(customerCode, subscriptionCode, userIdHint);
        if (sub) {
          const ts = now();
          const expired = sub.current_period_end !== null && ts > sub.current_period_end;
          await getDb().run(
            `UPDATE billing_subscriptions SET status=?, canceled_at=COALESCE(canceled_at,?), updated_at=? WHERE id=?`,
            expired ? "expired" : "cancelled",
            ts,
            ts,
            sub.id,
          );
        }
        break;
      }
      default: {
        log.info("unhandled paystack event", { event });
      }
    }
  } catch (err) {
    log.error("webhook processing failed", { event, message: err instanceof Error ? err.message : String(err) });
    throw err;
  }
}

// Normalize subscription status based on time (grace/expiry) without DB writes.
export function normalizeStatus(sub: SubscriptionRow | null): SubscriptionRow | null {
  if (!sub) return null;
  const ts = Date.now();
  if (sub.status === "past_due" && sub.grace_until !== null && ts > sub.grace_until) {
    return { ...sub, status: "expired" };
  }
  if (sub.status === "cancelled" && sub.current_period_end !== null && ts > sub.current_period_end) {
    return { ...sub, status: "expired" };
  }
  if (sub.status === "active" && sub.current_period_end !== null && ts > sub.current_period_end) {
    return { ...sub, status: "expired" };
  }
  return sub;
}

export async function getBillingSnapshot(userId: string) {
  const subRaw = await getSubscription(userId);
  const sub = normalizeStatus(subRaw);
  if (sub && sub.status !== subRaw?.status) {
    // Persist expiry lazily.
    await getDb().run("UPDATE billing_subscriptions SET status = ?, updated_at = ? WHERE id = ?", sub.status, now(), sub.id).catch(() => undefined);
  }
  const payments = await listPayments(userId);
  return { subscription: sub, payments };
}

export function toSubscriptionDto(sub: SubscriptionRow | null) {
  if (!sub) return null;
  return {
    id: sub.id,
    status: sub.status,
    currency: sub.currency,
    amountMinor: sub.amount_minor,
    amount: sub.amount_minor,
    currentPeriodStart: sub.current_period_start,
    currentPeriodEnd: sub.current_period_end,
    nextPaymentDate: sub.next_payment_date,
    nextRenewalDate: sub.next_payment_date ?? sub.current_period_end,
    cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
    canceledAt: sub.canceled_at,
    graceUntil: sub.grace_until,
    paystackSubscriptionCode: sub.paystack_subscription_code,
    paystackCustomerCode: sub.paystack_customer_code,
  };
}
export function verifyPaystackSignature(raw: string, header: string, secret: string): boolean {
  if (!secret || !header) return false;
  let t: number | null = null;
  const sigs: string[] = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i === -1) continue;
    const key = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (key === "t" && /^\d+$/.test(value)) t = Number(value);
    if (key === "v1") {
      const j = value.indexOf(":");
      if (j !== -1) sigs.push(value.slice(j + 1));
      else sigs.push(value);
    }
  }
  if (t === null || sigs.length === 0) return false;
  if (Math.abs(Date.now() / 1000 - t) > 300) return false;
  const expected = crypto.createHmac("sha512", secret).update(`${t}.${raw}`).digest();
  for (const sig of sigs) {
    if (!/^[0-9a-f]{128}$/i.test(sig)) continue;
    try {
      if (crypto.timingSafeEqual(expected, Buffer.from(sig, "hex"))) return true;
    } catch {
      /* ignore */
    }
  }
  return false;
}

export function verifyLegacySignature(raw: string, header: string, secret: string): boolean {
  if (!secret || !header) return false;
  const expected = crypto.createHmac("sha512", secret).update(raw).digest("hex");
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(header.trim()));
  } catch {
    return false;
  }
}
