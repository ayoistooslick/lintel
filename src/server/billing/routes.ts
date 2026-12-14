import type { Hono } from "hono";
import { z } from "zod";
import { config } from "../config";
import { getDb, now } from "../db";
import { currentUser } from "../lib/guards";
import { clientIp, type AppEnv } from "../http/app";
import { rateLimit } from "../lib/ratelimit";
import { recordAudit } from "../lib/audit";
import {
  cancelSubscription,
  getBillingSnapshot,
  initializeCheckout,
  isSubscriptionActive,
  normalizeStatus,
  requireActiveSubscription,
  syncPlans,
  toSubscriptionDto,
  verifyCheckout,
  verifyLegacySignature,
  verifyPaystackSignature,
  handleWebhookEvent,
} from "./service";

const currencySchema = z.object({
  currency: z.enum(["USD", "NGN"]).optional(),
  plan: z.enum(["USD", "NGN"]).optional(),
});

function requestedCurrency(body: any): string {
  return (body?.currency ?? body?.plan ?? "USD").toUpperCase();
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
    available: Boolean(plan.paystack_plan_code),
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
    const result = await initializeCheckout(user, currency);
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "billing.checkout",
      targetType: "subscription",
      targetId: user.id,
      ip,
      meta: { currency },
    });
    return c.json({
      authorizationUrl: result.authorizationUrl,
      checkoutUrl: result.authorizationUrl,
      url: result.authorizationUrl,
      reference: result.reference,
      accessCode: result.accessCode,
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
