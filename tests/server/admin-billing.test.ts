import { beforeEach, describe, expect, test } from "bun:test";
import { getDb } from "../../src/server/db";
import { api, createUser, freshDb, makeApp } from "./helpers";

describe("admin billing visibility", () => {
  beforeEach(async () => {
    await freshDb();
  });

  test("ordinary users cannot read the admin billing view", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "billing-plain@example.test", role: "user" });
    const res = await api(app, "GET", "/api/admin/billing", { user });
    expect(res.status).toBe(403);
  });

  test("admins see subscription state, payments, webhook summaries and plan errors without secrets", async () => {
    const app = makeApp();
    const admin = await createUser(app, { email: "billing-admin@example.test", role: "admin" });
    const member = await createUser(app, { email: "billing-member@example.test", role: "user" });
    const db = getDb();
    const ts = Date.now();

    await db.run(
      `INSERT INTO billing_plans (id, currency, amount_minor, interval, name, paystack_plan_code, last_error, last_error_at, created_at, updated_at)
       VALUES ('plan_monthly', 'NGN', 1500000, 'monthly', 'Lintel Monthly (NGN)', 'PLN_live', '', NULL, ?, ?),
              ('plan_weekly', 'NGN', 500000, 'weekly', 'Lintel Weekly (NGN)', NULL, 'Weekly plan not enabled', ?, ?, ?)`,
      ts,
      ts,
      ts,
      ts,
      ts,
    );
    await db.run(
      `INSERT INTO billing_subscriptions
         (id, user_id, plan_id, currency, amount_minor, status, payment_method, mandate_status, source,
          paystack_customer_code, paystack_subscription_code, paystack_email_token, paystack_authorization_code,
          current_period_start, current_period_end, created_at, updated_at)
       VALUES ('sub_member', ?, 'plan_monthly', 'NGN', 1500000, 'active', 'card', NULL, 'paid',
               'CUS_secret', 'SUB_secret', 'TOKEN_secret', 'AUTH_secret', ?, ?, ?, ?)`,
      member.id,
      ts,
      ts + 30 * 86400000,
      ts,
      ts,
    );
    await db.run(
      `INSERT INTO billing_payments (id, user_id, subscription_id, paystack_reference, amount_minor, currency, status, paid_at, created_at)
       VALUES ('pay_member', ?, 'sub_member', 'ref-member', 1500000, 'NGN', 'success', ?, ?),
              ('pay_deleted', NULL, NULL, 'ref-deleted', 500000, 'NGN', 'success', ?, ?)`,
      member.id,
      ts,
      ts,
      ts,
      ts,
    );
    await db.run(
      `INSERT INTO billing_webhook_events (id, event_type, paystack_reference, processed_at, payload)
       VALUES ('evt_1', 'charge.success', 'ref-member', ?, '{"data":{"customer":{"email":"billing-member@example.test"},"secret":"raw-payload-secret"}}')`,
      ts,
    );

    const res = await api(app, "GET", "/api/admin/billing", { user: admin });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      counts: {
        subscriptionsByStatus: Record<string, number>;
        paymentsByStatus: Record<string, number>;
        webhookEvents: number;
      };
      plans: { interval: string; available: boolean; error: string | null }[];
      subscriptions: { email: string; status: string; amountMinor: number; source: string }[];
      payments: { reference: string; email: string | null; amountMinor: number }[];
      webhookEvents: { id: string; eventType: string; reference: string | null }[];
    };
    expect(body.counts.subscriptionsByStatus.active).toBe(1);
    expect(body.counts.paymentsByStatus.success).toBe(2);
    expect(body.counts.webhookEvents).toBe(1);
    expect(body.subscriptions).toEqual([
      expect.objectContaining({
        email: member.email,
        status: "active",
        amountMinor: 1500000,
        source: "paid",
      }),
    ]);
    expect(body.payments.find((p) => p.reference === "ref-member")?.email).toBe(member.email);
    expect(body.payments.find((p) => p.reference === "ref-deleted")?.email).toBeNull();
    expect(body.webhookEvents[0]).toMatchObject({ id: "evt_1", eventType: "charge.success", reference: "ref-member" });
    expect(body.plans.find((p) => p.interval === "weekly")?.available).toBe(false);
    expect(body.plans.find((p) => p.interval === "weekly")?.error).toContain("not enabled");
    expect(body.plans.find((p) => p.interval === "monthly")?.available).toBe(true);

    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("TOKEN_secret");
    expect(serialized).not.toContain("AUTH_secret");
    expect(serialized).not.toContain("CUS_secret");
    expect(serialized).not.toContain("SUB_secret");
    expect(serialized).not.toContain("raw-payload-secret");
    expect(serialized).not.toContain("paystack_email_token");
    expect(serialized).not.toContain("paystack_authorization_code");
  });
});
