import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import path from "node:path";
import { config } from "../../src/server/config";
import { getDb } from "../../src/server/db";
import { createInstanceRow } from "../../src/server/instances/service";
import { resetPlanCheckCache } from "../../src/server/billing/service";
import { listNotifications } from "../../src/server/notifications/service";
import { api, createUser, freshDb, makeApp, type TestUser } from "./helpers";

type VerifyAnswer = "success" | "ongoing" | "failed" | "abandoned";

interface ProviderState {
  verify: Record<string, VerifyAnswer>;
  initializeCalls: number;
  initializeStatus: number;
  verifyCalls: number;
}

let provider: ProviderState;
const realFetch = globalThis.fetch;
let originalSecret = "";
let originalWebhookSecret = "";
const amounts = new Map<string, any>();

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function installProvider() {
  provider = { verify: {}, initializeCalls: 0, initializeStatus: 200, verifyCalls: 0 };
  let planSeq = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    if (url.includes("/plan?") && method === "GET") return json({ status: true, data: [] });
    if (url.endsWith("/plan") && method === "POST") {
      const key = `${body?.currency}:${body?.interval}:${body?.amount}`;
      if (!amounts.has(key)) amounts.set(key, `PLN_${++planSeq}`);
      return json({ status: true, data: { id: planSeq, plan_code: amounts.get(key) } });
    }
    if (url.includes("/plan/") && method === "GET") {
      const code = decodeURIComponent(url.split("/plan/")[1]!);
      const known = [...amounts.entries()].find(([, value]) => value === code);
      if (!known) return json({ status: false, message: "Plan not found" }, 404);
      const [currency, interval, amount] = known[0]!.split(":");
      return json({ status: true, data: { plan_code: code, currency, interval, amount: Number(amount) } });
    }
    if (url.includes("/transaction/initialize") && method === "POST") {
      provider.initializeCalls += 1;
      if (provider.initializeStatus !== 200) {
        return json({ status: false, message: "Provider unavailable" }, provider.initializeStatus);
      }
      const reference = String(body?.reference);
      const amount = Number(body?.amount);
      if (reference) amounts.set(`ref:${reference}`, amount);
      return json({
        status: true,
        data: {
          authorization_url: `https://checkout.test/pay/${reference}`,
          reference,
          access_code: `ac_${provider.initializeCalls}`,
        },
      });
    }
    if (url.includes("/transaction/verify/") && method === "GET") {
      provider.verifyCalls += 1;
      const reference = decodeURIComponent(url.split("/transaction/verify/")[1]!);
      const answer = provider.verify[reference] ?? "success";
      const amount = amounts.get(`ref:${reference}`) ?? 1500000;
      if (answer === "success") {
        return json({
          status: true,
          data: {
            id: 9001,
            status: "success",
            reference,
            amount,
            currency: "NGN",
            customer: { customer_code: "CUS_test" },
            subscription_code: "SUB_test",
            email_token: "email_test",
          },
        });
      }
      return json({
        status: true,
        data: { id: 9001, status: answer, reference, amount, currency: "NGN", gateway_response: answer },
      });
    }
    if (url.includes("/subscription/disable") && method === "POST") {
      return json({ status: true, message: "disabled" });
    }
    if (url.endsWith("/balance") && method === "GET") {
      return json({ status: true, data: [{ currency: "NGN" }] });
    }
    throw new Error(`unexpected provider request: ${method} ${url}`);
  }) as typeof fetch;
}

async function webhook(app: ReturnType<typeof makeApp>, payload: unknown) {
  const raw = JSON.stringify(payload);
  const signature = crypto.createHmac("sha512", config.paystackSecretKey || config.paystackWebhookSecret).update(raw).digest("hex");
  return app.request("/api/webhooks/paystack", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-paystack-signature": signature },
    body: raw,
  });
}

async function checkout(app: ReturnType<typeof makeApp>, user: TestUser, interval: "weekly" | "monthly" = "monthly") {
  return api(app, "POST", "/api/billing/checkout", { user, body: { currency: "NGN", interval } });
}

async function subRow(user: TestUser) {
  return getDb().get<any>("SELECT * FROM billing_subscriptions WHERE user_id = ?", user.id);
}

async function paymentRows(user: TestUser) {
  return getDb().all<any>("SELECT * FROM billing_payments WHERE user_id = ? ORDER BY created_at ASC", user.id);
}

function chargeEvent(id: number, reference: string, amount = 1500000) {
  return {
    id,
    event: "charge.success",
    data: {
      id,
      status: "success",
      reference,
      amount,
      currency: "NGN",
      customer: { customer_code: "CUS_test", email: "billing@example.test" },
      subscription_code: "SUB_test",
      authorization: { authorization_code: "AUTH_test", channel: "card" },
    },
  };
}

beforeEach(async () => {
  await freshDb();
  resetPlanCheckCache();
  originalSecret = config.paystackSecretKey;
  originalWebhookSecret = config.paystackWebhookSecret;
  config.paystackSecretKey = "sk_test_recovery";
  config.paystackWebhookSecret = "sk_test_recovery_webhook";
  installProvider();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  config.paystackSecretKey = originalSecret;
  config.paystackWebhookSecret = originalWebhookSecret;
});

describe("recoverable Paystack checkout", () => {
  test("stores the reference and authorization URL, and Resume returns the original valid checkout", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "resume@example.test" });
    const first = await checkout(app, user, "weekly");
    expect(first.status).toBe(200);
    const started = (await first.json()) as { authorizationUrl: string; reference: string };

    const sub = await subRow(user);
    expect(sub.status).toBe("pending");
    expect(sub.checkout_reference).toBe(started.reference);
    expect(sub.checkout_authorization_url).toBe(started.authorizationUrl);
    expect(Number(sub.checkout_expires_at)).toBeGreaterThan(Date.now());
    expect(sub.checkout_status).toBe("open");

    // Return visit after closing the tab: the billing page can resume the same URL.
    const resume = await api(app, "POST", "/api/billing/checkout/resume", { user });
    expect(resume.status).toBe(200);
    expect(await resume.json()).toMatchObject({
      active: false,
      authorizationUrl: started.authorizationUrl,
      reference: started.reference,
    });

    // A second click while the link is valid does not create another charge attempt.
    const again = await checkout(app, user, "weekly");
    expect(again.status).toBe(200);
    expect(((await again.json()) as { authorizationUrl: string }).authorizationUrl).toBe(started.authorizationUrl);
    expect(provider.initializeCalls).toBe(1);
    expect((await paymentRows(user)).filter((p) => p.status === "pending")).toHaveLength(1);
    expect((await (await api(app, "GET", "/api/billing/status", { user })).json()) as any).toMatchObject({
      subscription: {
        checkoutReference: started.reference,
        checkoutUrl: started.authorizationUrl,
        checkoutExpired: false,
      },
    });
  });

  test("an abandoned checkout can be cancelled and replaced without duplicate pending attempts", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "abandoned@example.test" });
    const started = (await (await checkout(app, user)).json()) as { reference: string };

    // Closing the tab leaves the attempt pending; Paystack still reports it ongoing.
    provider.verify[started.reference] = "ongoing";
    const pending = await api(app, "POST", "/api/billing/checkout/status", { user });
    expect(pending.status).toBe(200);
    expect(await pending.json()).toMatchObject({ status: "pending", active: false, checkoutExpired: false });

    const cancel = await api(app, "POST", "/api/billing/checkout/cancel", { user });
    expect(cancel.status).toBe(200);
    expect(((await cancel.json()) as { status: string }).status).toBe("cancelled");
    expect((await paymentRows(user)).find((p) => p.paystack_reference === started.reference)?.status).toBe("failed");
    const resume = await api(app, "POST", "/api/billing/checkout/resume", { user });
    expect(resume.status).toBe(409);

    const replacement = await checkout(app, user);
    expect(replacement.status).toBe(200);
    const replacementBody = (await replacement.json()) as { reference: string; authorizationUrl: string };
    expect(replacementBody.reference).not.toBe(started.reference);
    const payments = await paymentRows(user);
    expect(payments.filter((p) => p.status === "pending")).toHaveLength(1);
    expect(payments.find((p) => p.paystack_reference === replacementBody.reference)?.status).toBe("pending");
    expect((await subRow(user)).status).toBe("pending");
  });

  test("an expired or failed checkout link is reconciled and safely replaced", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "expired@example.test" });
    const started = (await (await checkout(app, user)).json()) as { reference: string };

    // Simulate time passing beyond the checkout TTL and Paystack reporting failure.
    await getDb().run(
      "UPDATE billing_subscriptions SET checkout_expires_at = ? WHERE user_id = ?",
      Date.now() - 1000,
      user.id,
    );
    provider.verify[started.reference] = "failed";

    const resume = await api(app, "POST", "/api/billing/checkout/resume", { user });
    expect(resume.status).toBe(409);

    const status = await api(app, "POST", "/api/billing/checkout/status", { user });
    expect(status.status).toBe(200);
    const statusBody = (await status.json()) as any;
    expect(statusBody).toMatchObject({ active: false, checkoutExpired: true });
    expect(((await statusBody.subscription) as any).checkoutStatus).toBe("failed");

    const replacement = await checkout(app, user);
    expect(replacement.status).toBe(200);
    const body = (await replacement.json()) as { reference: string; authorizationUrl: string };
    expect(body.reference).not.toBe(started.reference);
    expect(provider.initializeCalls).toBe(2);
    const payments = await paymentRows(user);
    expect(payments.find((p) => p.paystack_reference === started.reference)?.status).toBe("failed");
    expect(payments.filter((p) => p.status === "pending")).toHaveLength(1);
  });

  test("a provider outage during replacement does not start a second attempt", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "outage@example.test" });
    const started = (await (await checkout(app, user)).json()) as { reference: string };
    await getDb().run(
      "UPDATE billing_subscriptions SET checkout_expires_at = ? WHERE user_id = ?",
      Date.now() - 1000,
      user.id,
    );
    // The old attempt is not complete, and the provider is down for a replacement.
    provider.verify[started.reference] = "ongoing";
    provider.initializeStatus = 500;

    const replacement = await checkout(app, user);
    expect([502, 503]).toContain(replacement.status);
    // The replacement initialize was attempted (and failed); no extra pending row exists.
    expect(provider.initializeCalls).toBe(2);
    const payments = await paymentRows(user);
    expect(payments).toHaveLength(1);
    expect(payments[0]!.paystack_reference).toBe(started.reference);
    expect(payments.filter((p) => p.status === "pending")).toHaveLength(0);
  });

  test("an ongoing payment keeps its attempt open until Paystack confirms it", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "ongoing@example.test" });
    const started = (await (await checkout(app, user)).json()) as { reference: string };
    provider.verify[started.reference] = "ongoing";

    const status = await api(app, "POST", "/api/billing/checkout/status", { user });
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ status: "pending", active: false, checkoutExpired: false });
    expect((await subRow(user)).status).toBe("pending");
    expect((await paymentRows(user))[0]!.status).toBe("pending");

    // Once Paystack completes it, a later status check activates the plan.
    provider.verify[started.reference] = "success";
    const done = await api(app, "POST", "/api/billing/checkout/status", { user });
    expect(await done.json()).toMatchObject({ active: true });
    expect((await subRow(user)).status).toBe("active");
  });
});

describe("verified upgrades preserve the tournament", () => {
  test("a delayed webhook is reconciled by Check payment status; duplicate webhooks do not extend or re-notify", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "delayed@example.test", plan: "free" });
    const instance = await createInstanceRow({
      userId: user.id,
      name: "Kept Tournament",
      slug: "kept-tournament",
      version: config.defaultTabbycatVersion,
      rounds: 3,
      dir: path.join(config.instancesDir, "kept-tournament"),
    });
    const started = (await (await checkout(app, user, "weekly")).json()) as { reference: string };
    const before = await getDb().get<any>("SELECT * FROM instances WHERE id = ?", instance.id);
    expect(before.expires_at).not.toBeNull();
    expect(before.status).toBe("pending");

    // Payment succeeds at Paystack but the webhook is late: polling reconciles it.
    const checked = await api(app, "POST", "/api/billing/checkout/status", { user });
    expect(checked.status).toBe(200);
    expect(await checked.json()).toMatchObject({ status: "active", active: true });

    const after = await getDb().get<any>("SELECT * FROM instances WHERE id = ?", instance.id);
    expect(after).toMatchObject({
      id: before.id,
      user_id: before.user_id,
      slug: before.slug,
      name: before.name,
      dir: before.dir,
      admin_username: before.admin_username,
      admin_password_enc: before.admin_password_enc,
      access_token: before.access_token,
      rounds: before.rounds,
      expires_at: null,
    });
    expect(await getDb().all("SELECT id FROM instances WHERE user_id = ?", user.id)).toHaveLength(1);
    const reminders = await getDb().all<{ status: string }>(
      "SELECT status FROM instance_expiry_reminders WHERE instance_id = ?",
      instance.id,
    );
    expect(reminders.every((r) => r.status === "cancelled")).toBe(true);
    const sub = await subRow(user);
    expect(sub.status).toBe("active");
    expect((await getDb().get<{ plan: string }>("SELECT plan FROM users WHERE id = ?", user.id))?.plan).toBe("weekly");
    const periodEnd = Number(sub.current_period_end);

    // The webhook arrives late, then is delivered twice more.
    for (const eventId of [7001, 7001, 7002]) {
      const res = await webhook(app, chargeEvent(eventId, started.reference, 500000));
      expect(res.status).toBe(200);
    }
    const afterWebhook = await subRow(user);
    expect(afterWebhook.status).toBe("active");
    expect(afterWebhook.current_period_end).toBe(periodEnd);
    expect(await getDb().all("SELECT id FROM instances WHERE user_id = ?", user.id)).toHaveLength(1);
    const notes = await listNotifications(user.id, 100);
    expect(notes.filter((n) => n.category === "billing" && n.title === "Payment confirmed")).toHaveLength(1);
    expect((await paymentRows(user)).filter((p) => p.status === "success")).toHaveLength(1);
  });

  test("monthly upgrade before expiry preserves data and Tabbycat admin credentials; no new tournament is created", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "upgrade-keep@example.test", plan: "free" });
    const instance = await createInstanceRow({
      userId: user.id,
      name: "Preserved Cup",
      slug: "preserved-cup",
      version: config.defaultTabbycatVersion,
      rounds: 4,
      dir: path.join(config.instancesDir, "preserved-cup"),
    });
    await getDb().run(
      "UPDATE instances SET admin_username = ?, admin_password_enc = ?, status = 'running', expires_at = ? WHERE id = ?",
      "preserved-cup-admin",
      "encrypted-admin-secret",
      Date.now() + 10 * 60 * 60 * 1000,
      instance.id,
    );
    const before = await getDb().get<any>("SELECT * FROM instances WHERE id = ?", instance.id);
    const started = (await (await checkout(app, user, "monthly")).json()) as { reference: string };

    const verified = await api(app, "POST", "/api/billing/verify", {
      user,
      body: { reference: started.reference },
    });
    expect(verified.status).toBe(200);
    expect(await verified.json()).toMatchObject({ status: "active" });

    const after = await getDb().get<any>("SELECT * FROM instances WHERE id = ?", instance.id);
    expect(after).toMatchObject({
      id: before.id,
      slug: before.slug,
      dir: before.dir,
      admin_username: "preserved-cup-admin",
      admin_password_enc: "encrypted-admin-secret",
      status: "running",
      expires_at: null,
    });
    expect(await getDb().all("SELECT id FROM instances WHERE user_id = ?", user.id)).toHaveLength(1);
    expect((await subRow(user)).checkout_authorization_url).toBeNull();
    const pendingReminders = await getDb().all(
      "SELECT id FROM instance_expiry_reminders WHERE instance_id = ? AND status = 'pending'",
      instance.id,
    );
    expect(pendingReminders).toHaveLength(0);
    expect((await (await api(app, "GET", "/api/billing/access", { user })).json()) as any).toMatchObject({
      active: true,
      status: "active",
      entitlements: { planId: "monthly", paid: true },
    });
  });

  test("an abandoned checkout never upgrades anything", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "never-upgrade@example.test", plan: "free" });
    const instance = await createInstanceRow({
      userId: user.id,
      name: "Still Free",
      slug: "still-free",
      version: config.defaultTabbycatVersion,
      rounds: 3,
      dir: path.join(config.instancesDir, "still-free"),
    });
    await checkout(app, user);
    const access = (await (await api(app, "GET", "/api/billing/access", { user })).json()) as any;
    expect(access.active).toBe(false);
    expect(access.entitlements.planId).toBe("free");
    expect((await getDb().get<any>("SELECT expires_at FROM instances WHERE id = ?", instance.id)).expires_at).not.toBeNull();
    expect((await subRow(user)).status).toBe("pending");
  });
});
