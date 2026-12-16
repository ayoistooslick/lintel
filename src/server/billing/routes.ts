import type { Hono } from "hono";
import { z } from "zod";
import { config } from "../config";
import { getDb, now } from "../db";
import { currentUser } from "../lib/guards";
import { clientIp, type AppEnv } from "../http/app";
import { rateLimit } from "../lib/ratelimit";
import { recordAudit } from "../lib/audit";
import { getPlanDefinition } from "../../shared/plans";
import {
  cancelPendingCheckout,
  cancelSubscription,
  checkPendingPayment,
  entitlementsForSubscription,
  getBillingSnapshot,
  getSubscription,
  initializeCheckout,
  initializeDirectDebit,
  isPaidSubscription,
  isSubscriptionActive,
  normalizeStatus,
  requireActiveSubscription,
  resumePendingCheckout,
  subscriptionPlanId,
  syncPlans,
  toSubscriptionDto,
  verifyCheckout,
  verifyDirectDebit,
  verifyLegacySignature,
  verifyPaystackSignature,
  handleWebhookEvent,
} from "./service";

const currencySchema = z.object({
  currency: z.enum(["USD", "NGN"]).optional(),
  plan: z.enum(["USD", "NGN"]).optional(),
  method: z.enum(["card", "direct_debit"]).optional(),
  paymentMethod: z.enum(["card", "direct_debit"]).optional(),
});

function requestedCurrency(body: any): string {
  return (body?.currency ?? body?.plan ?? "USD").toUpperCase();
}

/** card is the default so existing clients keep working. */
function requestedMethod(body: any): "card" | "direct_debit" {
  const value = String(body?.method ?? body?.paymentMethod ?? "card").toLowerCase();
  return value === "direct_debit" || value === "direct-debit" ? "direct_debit" : "card";
}

function toPlanDto(plan: any) {
  return {
    currency: plan.currency,
    amountMinor: plan.amount_minor,
    amount: plan.amount_minor,
    monthlyPrice: plan.amount_minor,
    interval: plan.interval,
    name: plan.name,
    paystackPlanCode: plan.paystack_plan_code,
    // A plan Paystack rejected stays visible with its reason, and is never
    // reported as available.
    available: Boolean(plan.paystack_plan_code) && !plan.last_error,
    error: plan.last_error || null,
    errorAt: plan.last_error_at ?? null,
  };
}

export function registerBillingRoutes(app: Hono<AppEnv>) {
  async function billingStatus(c: any) {
    const user = currentUser(c);
    // Plan reconciliation is best effort. A Paystack failure for one currency
    // must not turn the whole status request into a 503.
    const sync = await syncPlans();
    const snapshot = await getBillingSnapshot(user.id);
    const sub = snapshot.subscription;
    return c.json({
      subscription: toSubscriptionDto(sub),
      status: sub?.status ?? "unpaid",
      active: isSubscriptionActive(sub),
      entitlements: entitlementsForSubscription(sub),
      plans: sync.plans.map(toPlanDto),
      billingPlans: sync.plans.map(toPlanDto),
      // One entry per provider failure, so the client can say which currency is
      // unavailable instead of hiding the problem.
      planErrors: sync.errors,
      payments: snapshot.payments.map((p: any) => ({
        id: p.id,
        reference: p.paystack_reference,
        amountMinor: p.amount_minor,
        amount: p.amount_minor,
        currency: p.currency,
        status: p.status,
        paidAt: p.paid_at,
        createdAt: p.created_at,
        failureReason: p.failure_reason,
      })),
      paymentHistory: snapshot.payments.map((p: any) => ({
        id: p.id,
        reference: p.paystack_reference,
        amountMinor: p.amount_minor,
        amount: p.amount_minor,
        currency: p.currency,
        status: p.status,
        paidAt: p.paid_at,
        createdAt: p.created_at,
      })),
    });
  }

  // GET
  for (const p of ["/api/billing", "/api/billing/status", "/api/subscription", "/api/subscriptions"]) {
    app.get(p, billingStatus);
  }

  /**
   * Subscription state for the app shell and the paywall.
   *
   * Read-only and provider-free: it never asks Paystack and never creates a
   * plan, so every page can load it without a side effect. Prices come from the
   * local plan row, with the published plan as the fallback.
   */
  app.get("/api/billing/access", async (c) => {
    const user = currentUser(c);
    const raw = await getSubscription(user.id);
    const sub = normalizeStatus(raw);
    const active = isPaidSubscription(sub);
    const entitlements = entitlementsForSubscription(sub);
    const planId = subscriptionPlanId(sub);
    // The user row mirrors the effective plan for display only. Access always
    // comes from the subscription record above.
    const mirror = planId === "weekly" ? "weekly" : entitlements.paid ? "monthly" : "free";
    if ((user.plan ?? "free") !== mirror) {
      await getDb()
        .run("UPDATE users SET plan = ?, updated_at = ? WHERE id = ?", mirror, now(), user.id)
        .catch(() => undefined);
    }
    const stored = sub?.status ?? "unpaid";
    // A cancelled subscription past its paid period reads as expired, which is
    // the state the person experiences.
    const status = stored === "cancelled" && !active ? "expired" : stored;
    // Offer the plan the account is asking for: the active interval, the plan
    // named in the query string (from signup), or Monthly as the default.
    const requested = String(c.req.query("plan") ?? "").toLowerCase();
    const interval = active ? (planId === "weekly" ? "weekly" : "monthly") : requested === "weekly" ? "weekly" : "monthly";
    const planDef = getPlanDefinition(interval) ?? getPlanDefinition("monthly")!;
    const planRow = await getDb().get<any>(
      "SELECT * FROM billing_plans WHERE currency = ? AND amount_minor = ? AND interval = ?",
      planDef.currency,
      planDef.amountMinor,
      planDef.interval,
    );
    return c.json({
      status,
      active,
      // `active` is the paid-tools entitlement. Free accounts still get all
      // tournament tools under their limits, shown explicitly here.
      entitlements,
      graceUntil: sub?.grace_until ?? null,
      currentPeriodEnd: sub?.current_period_end ?? null,
      cancelAtPeriodEnd: Boolean(sub?.cancel_at_period_end),
      planName: entitlements.planName,
      plan: {
        currency: planDef.currency,
        amountMinor: planDef.amountMinor,
        interval: planDef.interval,
        label: planDef.priceLabel,
        // A plan Paystack rejected is never offered.
        available: Boolean(planRow?.paystack_plan_code) && !planRow?.last_error,
        error: planRow?.last_error || null,
      },
    });
  });

  async function checkout(c: any) {
    const user = currentUser(c);
    const ip = clientIp(c);
    const rl = rateLimit(`billing-checkout:${user.id}:${ip}`, 10, 60_000);
    if (!rl.ok) {
      c.header("Retry-After", String(rl.retryAfterSeconds));
      return c.json({ error: { code: "rate_limited", message: "Too many checkout attempts" } }, 429);
    }
    const body = await c.req.json().catch(() => ({}));
    const parsed = currencySchema.safeParse(body ?? {});
    const currency = requestedCurrency(parsed.success ? parsed.data : body);
    const method = requestedMethod(parsed.success ? parsed.data : body);
    const interval = String(body?.interval ?? body?.planInterval ?? "monthly").toLowerCase();
    const result = await initializeCheckout(user, currency, method, interval);
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: method === "direct_debit" ? "billing.direct_debit" : "billing.checkout",
      targetType: "subscription",
      targetId: user.id,
      ip,
      meta: { currency, method },
    });
    return c.json({
      authorizationUrl: result.authorizationUrl,
      checkoutUrl: result.authorizationUrl,
      url: result.authorizationUrl,
      reference: result.reference,
      accessCode: result.accessCode,
      method: result.method,
      mandate: result.mandate,
    });
  }

  for (const p of ["/api/billing/checkout", "/api/billing/subscribe", "/api/billing/initialize", "/api/billing/start"]) {
    app.post(p, checkout);
  }

  async function verify(c: any) {
    const user = currentUser(c);
    const body = await c.req.json().catch(() => ({}));
    const reference = body?.reference ?? body?.trxref ?? body?.transactionReference ?? c.req.query("reference") ?? c.req.query("trxref");
    if (!reference) return c.json({ error: { code: "validation_failed", message: "reference is required" } }, 422);
    const sub = await verifyCheckout(user, String(reference));
    return c.json({
      ok: true,
      verified: true,
      subscription: toSubscriptionDto(sub),
      status: sub.status,
    });
  }

  for (const p of ["/api/billing/verify", "/api/billing/verify-transaction", "/api/billing/confirm", "/api/billing/callback"]) {
    app.post(p, verify);
    app.get(p, verify);
  }

  /** Re-open the original Paystack checkout after a closed tab or return visit. */
  app.post("/api/billing/checkout/resume", async (c) => {
    const user = currentUser(c);
    const pending = await resumePendingCheckout(user);
    if (pending.active) {
      return c.json({ ok: true, active: true, subscription: toSubscriptionDto(await getSubscription(user.id)) });
    }
    return c.json({
      ok: true,
      active: false,
      authorizationUrl: pending.authorizationUrl,
      checkoutUrl: pending.authorizationUrl,
      url: pending.authorizationUrl,
      reference: pending.reference,
      expiresAt: pending.expiresAt,
    });
  });

  /** Reconcile the pending payment with Paystack (delayed webhook recovery). */
  app.post("/api/billing/checkout/status", async (c) => {
    const user = currentUser(c);
    const result = await checkPendingPayment(user);
    return c.json({
      ok: true,
      ...result,
      subscription: toSubscriptionDto(await getSubscription(user.id)),
    });
  });
  app.get("/api/billing/checkout/status", async (c) => {
    const user = currentUser(c);
    const result = await checkPendingPayment(user);
    return c.json({
      ok: true,
      ...result,
      subscription: toSubscriptionDto(await getSubscription(user.id)),
    });
  });

  /** Abandon a pending attempt so a replacement checkout cannot double charge. */
  app.post("/api/billing/checkout/cancel", async (c) => {
    const user = currentUser(c);
    const sub = await cancelPendingCheckout(user);
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "billing.checkout_cancel",
      targetType: "subscription",
      targetId: user.id,
      ip: clientIp(c),
    });
    return c.json({ ok: true, subscription: toSubscriptionDto(sub), status: sub.status });
  });

  /** Start a Nigerian bank mandate. It is a separate Paystack flow, not a
   *  transaction channel on the card checkout. */
  async function startDirectDebit(c: any) {
    const user = currentUser(c);
    const ip = clientIp(c);
    const rl = rateLimit(`billing-mandate:${user.id}:${ip}`, 10, 60_000);
    if (!rl.ok) {
      c.header("Retry-After", String(rl.retryAfterSeconds));
      return c.json({ error: { code: "rate_limited", message: "Too many mandate attempts" } }, 429);
    }
    const body = await c.req.json().catch(() => ({}));
    const parsed = currencySchema.safeParse(body ?? {});
    const currency = requestedCurrency(parsed.success ? parsed.data : body);
    const result = await initializeDirectDebit(user, currency);
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "billing.direct_debit",
      targetType: "subscription",
      targetId: user.id,
      ip,
      meta: { currency: "NGN" },
    });
    return c.json({
      authorizationUrl: result.authorizationUrl,
      checkoutUrl: result.authorizationUrl,
      url: result.authorizationUrl,
      reference: result.reference,
      accessCode: result.accessCode,
      method: result.method,
      mandate: result.mandate,
    });
  }

  for (const p of ["/api/billing/direct-debit", "/api/billing/direct-debit/start", "/api/billing/mandate"]) {
    app.post(p, startDirectDebit);
  }

  /**
   * The customer returns from the bank approval page. The browser return is
   * not proof; this re-checks the mandate with Paystack and attaches the plan
   * only when Paystack says it is active.
   */
  async function verifyDirectDebitRoute(c: any) {
    const user = currentUser(c);
    const body = await c.req.json().catch(() => ({}));
    const reference =
      body?.reference ?? body?.trxref ?? c.req.query("reference") ?? c.req.query("trxref");
    if (!reference) {
      return c.json({ error: { code: "validation_failed", message: "reference is required" } }, 422);
    }
    const result = await verifyDirectDebit(user, String(reference));
    return c.json({
      ok: true,
      verified: result.mandateStatus === "active",
      mandateStatus: result.mandateStatus,
      paymentConfirmed: result.paymentConfirmed,
      subscription: toSubscriptionDto(result.subscription),
      status: result.subscription.status,
    });
  }

  for (const p of ["/api/billing/direct-debit/verify", "/api/billing/direct-debit/callback"]) {
    app.post(p, verifyDirectDebitRoute);
    app.get(p, verifyDirectDebitRoute);
  }

  async function cancel(c: any) {
    const user = currentUser(c);
    const sub = await cancelSubscription(user);
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "billing.cancel",
      targetType: "subscription",
      targetId: user.id,
      ip: clientIp(c),
    });
    return c.json({ ok: true, subscription: toSubscriptionDto(sub), status: sub.status });
  }

  for (const p of ["/api/billing/cancel", "/api/billing/cancel-subscription", "/api/billing/manage"]) {
    app.post(p, cancel);
  }

  // Webhook (public)
  async function webhook(c: any) {
    const raw = await c.req.text();
    const newHeader = c.req.header("paystack-signature") ?? c.req.header("Paystack-Signature");
    const oldHeader = c.req.header("x-paystack-signature") ?? c.req.header("X-Paystack-Signature");
    const secret = config.paystackWebhookSecret;
    const legacySecret = config.paystackSecretKey || config.paystackWebhookSecret;

    let verified = false;
    if (newHeader) {
      verified = verifyPaystackSignature(raw, newHeader, secret);
    } else if (oldHeader) {
      verified = verifyLegacySignature(raw, oldHeader, legacySecret);
    }
    if (!verified) {
      return c.json({ error: { code: "unauthorized", message: "Invalid signature" } }, 401);
    }
    let payload: any;
    try {
      payload = JSON.parse(raw);
    } catch {
      return c.json({ error: { code: "bad_request", message: "Invalid JSON" } }, 400);
    }
    await handleWebhookEvent(payload, raw);
    return c.json({ ok: true });
  }

  for (const p of ["/api/webhooks/paystack", "/api/billing/webhook", "/api/paystack/webhook"]) {
    app.post(p, webhook);
  }

  // Enforce active subscription on billing? no.
  void requireActiveSubscription;
  void normalizeStatus;
  void getDb;
  void now;
}
