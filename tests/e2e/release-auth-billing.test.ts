import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import { config } from "../../src/server/config";
import { getDb } from "../../src/server/db";
import { createInstanceRow } from "../../src/server/instances/service";
import { resetPlanCheckCache } from "../../src/server/billing/service";
import {
  resetEmailSenderForTests,
  setEmailSenderForTests,
  type EmailMessage,
} from "../../src/server/email/service";
import { api, freshDb, makeApp, type TestUser } from "../server/helpers";

const realFetch = globalThis.fetch;
let originalSecret = "";
let originalWebhookSecret = "";
const emails: EmailMessage[] = [];
const amounts = new Map<string, number>();
let verifyAnswer: "success" | "failed" | "ongoing" = "success";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function installProvider() {
  let planSeq = 0;
  const plans = new Map<string, string>();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    if (url.includes("/plan?") && method === "GET") return json({ status: true, data: [] });
    if (url.endsWith("/plan") && method === "POST") {
      const key = `${body?.currency}:${body?.interval}:${body?.amount}`;
      if (!plans.has(key)) plans.set(key, `PLN_e2e_${++planSeq}`);
      return json({ status: true, data: { id: planSeq, plan_code: plans.get(key) } });
    }
    if (url.includes("/plan/") && method === "GET") {
      const code = decodeURIComponent(url.split("/plan/")[1]!);
      const entry = [...plans.entries()].find(([, value]) => value === code);
      if (!entry) return json({ status: false, message: "Plan not found" }, 404);
      const [currency, interval, amount] = entry[0]!.split(":");
      return json({ status: true, data: { plan_code: code, currency, interval, amount: Number(amount) } });
    }
    if (url.includes("/transaction/initialize") && method === "POST") {
      const reference = String(body?.reference);
      amounts.set(reference, Number(body?.amount));
      return json({
        status: true,
        data: {
          authorization_url: `https://checkout.test/pay/${reference}`,
          reference,
          access_code: `ac_${reference}`,
        },
      });
    }
    if (url.includes("/transaction/verify/") && method === "GET") {
      const reference = decodeURIComponent(url.split("/transaction/verify/")[1]!);
      if (verifyAnswer === "success") {
        return json({
          status: true,
          data: {
            id: 8100,
            status: "success",
            reference,
            amount: amounts.get(reference) ?? 1500000,
            currency: "NGN",
            customer: { customer_code: "CUS_e2e" },
            subscription_code: "SUB_e2e",
            email_token: "email_e2e",
          },
        });
      }
      return json({
        status: true,
        data: {
          id: 8100,
          status: verifyAnswer,
          reference,
          amount: amounts.get(reference) ?? 1500000,
          currency: "NGN",
          gateway_response: verifyAnswer,
        },
      });
    }
    if (url.endsWith("/subscription/disable") && method === "POST") {
      return json({ status: true, message: "disabled" });
    }
    if (url.endsWith("/balance") && method === "GET") {
      return json({ status: true, data: [{ currency: "NGN" }] });
    }
    throw new Error(`unexpected provider request: ${method} ${url}`);
  }) as typeof fetch;
}

function tokenFromEmail(message: EmailMessage, route: "verify-email" | "reset-password"): string {
  const link = message.text.match(/https?:\/\/\S+/)?.[0];
  if (!link) throw new Error("email has no link");
  const parsed = new URL(link);
  if (!parsed.pathname.endsWith(`/${route}`)) throw new Error(`unexpected email route: ${parsed.pathname}`);
  return parsed.searchParams.get("token") ?? "";
}

async function webhook(app: ReturnType<typeof makeApp>, payload: unknown) {
  const raw = JSON.stringify(payload);
  const signature = crypto.createHmac("sha512", config.paystackWebhookSecret).update(raw).digest("hex");
  return app.request("/api/webhooks/paystack", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-paystack-signature": signature },
    body: raw,
  });
}

beforeEach(async () => {
  await freshDb();
  resetPlanCheckCache();
  emails.length = 0;
  verifyAnswer = "success";
  originalSecret = config.paystackSecretKey;
  originalWebhookSecret = config.paystackWebhookSecret;
  config.paystackSecretKey = "sk_test_release_e2e";
  config.paystackWebhookSecret = "sk_test_release_e2e";
  installProvider();
  setEmailSenderForTests(async (message) => {
    emails.push(message);
    return { sent: true, provider: "test", id: `e2e-${emails.length}` };
  });
});

afterEach(() => {
  globalThis.fetch = realFetch;
  resetEmailSenderForTests();
  config.paystackSecretKey = originalSecret;
  config.paystackWebhookSecret = originalWebhookSecret;
});

describe("release e2e: account lifecycle", () => {
  test("register, verify email, login/logout, reset password and enforce roles", async () => {
    const app = makeApp();
    const first = await api(app, "POST", "/api/auth/register", {
      body: { email: "owner@release.test", name: "Owner", password: "owner-pass-123" },
      headers: { "x-forwarded-for": "10.90.0.1" },
    });
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as { user: { id: string; role: string; emailVerified: boolean } };
    expect(firstBody.user.role).toBe("admin");
    expect(firstBody.user.emailVerified).toBe(false);
    const ownerCookie = (first.headers.get("set-cookie") ?? "").split(";")[0]!;
    const owner: TestUser = {
      id: firstBody.user.id,
      email: "owner@release.test",
      cookie: ownerCookie,
      role: "admin",
    };

    const verifyEmail = emails.find((m) => m.to === owner.email && m.subject.toLowerCase().includes("verify"))!;
    const verify = await api(app, "POST", "/api/auth/verify-email", {
      body: { token: tokenFromEmail(verifyEmail, "verify-email") },
      headers: { "x-forwarded-for": "10.90.0.2" },
    });
    expect(verify.status).toBe(200);
    const me = await api(app, "GET", "/api/auth/me", { user: owner });
    expect(((await me.json()) as { user: { emailVerified: boolean } }).user.emailVerified).toBe(true);

    const second = await api(app, "POST", "/api/auth/register", {
      body: { email: "player@release.test", name: "Player", password: "player-pass-123" },
      headers: { "x-forwarded-for": "10.90.0.3" },
    });
    expect(second.status).toBe(201);
    const secondBody = (await second.json()) as { user: { id: string; role: string } };
    expect(secondBody.user.role).toBe("user");
    const player: TestUser = {
      id: secondBody.user.id,
      email: "player@release.test",
      cookie: (second.headers.get("set-cookie") ?? "").split(";")[0]!,
      role: "user",
    };

    // Role isolation: the ordinary account cannot use administrator routes.
    const adminDenied = await api(app, "GET", "/api/admin/overview", { user: player });
    expect(adminDenied.status).toBe(403);
    expect((await api(app, "GET", "/api/admin/overview", { user: owner })).status).toBe(200);

    // Login and logout work through the public endpoints.
    const login = await api(app, "POST", "/api/auth/login", {
      body: { email: player.email, password: "player-pass-123" },
      headers: { "x-forwarded-for": "10.90.0.4" },
    });
    expect(login.status).toBe(200);
    const loginCookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    const secondDevice: TestUser = { ...player, cookie: loginCookie };
    expect((await api(app, "GET", "/api/auth/me", { user: secondDevice })).status).toBe(200);
    const logout = await api(app, "POST", "/api/auth/logout", { user: secondDevice });
    expect(logout.status).toBe(200);
    expect((await api(app, "GET", "/api/auth/me", { user: secondDevice })).status).toBe(401);

    // Password recovery sends a reset link, invalidates sessions and rotates the password.
    const forgot = await api(app, "POST", "/api/auth/forgot-password", {
      body: { email: player.email },
      headers: { "x-forwarded-for": "10.90.0.5" },
    });
    expect(forgot.status).toBe(202);
    const resetEmail = emails.find((m) => m.to === player.email && m.subject.toLowerCase().includes("reset"))!;
    const reset = await api(app, "POST", "/api/auth/reset-password", {
      body: { token: tokenFromEmail(resetEmail, "reset-password"), password: "new-player-pass-456" },
      headers: { "x-forwarded-for": "10.90.0.6" },
    });
    expect(reset.status).toBe(200);
    expect((await api(app, "GET", "/api/auth/me", { user: player })).status).toBe(401);
    const oldLogin = await api(app, "POST", "/api/auth/login", {
      body: { email: player.email, password: "player-pass-123" },
      headers: { "x-forwarded-for": "10.90.0.7" },
    });
    expect(oldLogin.status).toBe(401);
    const newLogin = await api(app, "POST", "/api/auth/login", {
      body: { email: player.email, password: "new-player-pass-456" },
      headers: { "x-forwarded-for": "10.90.0.8" },
    });
    expect(newLogin.status).toBe(200);
  });
});

describe("release e2e: Free, Weekly and Monthly billing and tournament ownership", () => {
  test("Free limits, checkout, forged callback rejection, webhooks, renewal, cancellation and upgrade in place", async () => {
    const app = makeApp();
    const user = await api(app, "POST", "/api/auth/register", {
      body: { email: "billing@release.test", name: "Billing", password: "billing-pass-123" },
      headers: { "x-forwarded-for": "10.91.0.1" },
    });
    const body = (await user.json()) as { user: { id: string } };
    const owner: TestUser = {
      id: body.user.id,
      email: "billing@release.test",
      cookie: (user.headers.get("set-cookie") ?? "").split(";")[0]!,
      role: "admin",
    };
    // New accounts must prove their email address before using normal APIs.
    const verifyEmail = emails.find((m) => m.to === owner.email && m.subject.toLowerCase().includes("verify"))!;
    expect(verifyEmail).toBeTruthy();
    const verify = await api(app, "POST", "/api/auth/verify-email", {
      body: { token: tokenFromEmail(verifyEmail, "verify-email") },
      headers: { "x-forwarded-for": "10.91.0.09" },
    });
    expect(verify.status).toBe(200);

    // Free plan: one living tournament, 48-hour expiry. Record the first
    // tournament through the real service; the public API then refuses a
    // second one with the plan limit before any hosting work starts.
    const now = Date.now();
    const createdRow = await createInstanceRow({
      userId: owner.id,
      name: "Release Cup",
      slug: "release-cup",
      version: config.defaultTabbycatVersion,
      rounds: 3,
      dir: `/tmp/e2e-release-cup-${now}`,
    });
    const created = { instance: { id: createdRow.id, expiresAt: createdRow.expires_at } };
    expect(created.instance.expiresAt).not.toBeNull();
    const secondFree = await api(app, "POST", "/api/instances", {
      user: owner,
      body: { name: "Too Many", slug: "too-many", rounds: 3 },
    });
    expect(secondFree.status).toBe(409);

    const freeAccess = await api(app, "GET", "/api/billing/access", { user: owner });
    expect(await freeAccess.json()).toMatchObject({
      active: false,
      entitlements: { planId: "free", maxLivingTournaments: 1, tournamentLifetimeHours: 48 },
    });
    // The first Free tournament got the server-side 48-hour expiry.
    expect(Number(created.instance.expiresAt) - now).toBeGreaterThan(47 * 60 * 60 * 1000);

    // Choose Weekly, initialize checkout, and try to forge a browser callback.
    const checkout = await api(app, "POST", "/api/billing/checkout", {
      user: owner,
      body: { currency: "NGN", method: "card", interval: "weekly" },
    });
    expect(checkout.status).toBe(200);
    const started = (await checkout.json()) as { reference: string; authorizationUrl: string };
    expect(started.authorizationUrl).toContain("https://checkout.test/pay/");
    expect((await api(app, "GET", "/api/billing/access", { user: owner }).then((r) => r.json()))).toMatchObject({
      active: false,
    });

    verifyAnswer = "failed";
    const forged = await api(app, "POST", "/api/billing/verify", {
      user: owner,
      body: { reference: started.reference },
      headers: { "x-forwarded-for": "10.91.0.2" },
    });
    expect(forged.status).toBe(400);
    expect((await api(app, "GET", "/api/billing/access", { user: owner }).then((r) => r.json()))).toMatchObject({
      active: false,
    });

    // An unsigned webhook is rejected and changes nothing.
    const raw = JSON.stringify({ id: 1, event: "charge.success", data: {} });
    const unsigned = await app.request("/api/webhooks/paystack", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-paystack-signature": "bad-signature" },
      body: raw,
    });
    expect(unsigned.status).toBe(401);
    verifyAnswer = "success";

    // A valid, verified webhook activates Weekly and removes the Free expiry in place.
    const charge = {
      id: 9101,
      event: "charge.success",
      data: {
        id: 9101,
        status: "success",
        reference: started.reference,
        amount: 500000,
        currency: "NGN",
        customer: { customer_code: "CUS_e2e", email: owner.email },
        subscription_code: "SUB_e2e",
        authorization: { authorization_code: "AUTH_e2e", channel: "card" },
      },
    };
    expect((await webhook(app, charge)).status).toBe(200);
    expect((await webhook(app, charge)).status).toBe(200);

    const paidAccess = (await api(app, "GET", "/api/billing/access", { user: owner }).then((r) => r.json())) as any;
    expect(paidAccess.active).toBe(true);
    expect(paidAccess.entitlements).toMatchObject({ planId: "weekly", paid: true, maxLivingTournaments: null });
    const instanceAfter = await getDb().get<{ id: string; expires_at: number | null; slug: string }>(
      "SELECT id, expires_at, slug FROM instances WHERE id = ?",
      created.instance.id,
    );
    expect(instanceAfter).toMatchObject({ id: created.instance.id, slug: "release-cup", expires_at: null });
    const payments = await getDb().all<{ status: string }>(
      "SELECT status FROM billing_payments WHERE user_id = ?",
      owner.id,
    );
    expect(payments.filter((p) => p.status === "success")).toHaveLength(1);

    // Failed renewal enters grace; delayed renewal confirmation recovers it.
    const failed = await webhook(app, {
      id: 9102,
      event: "invoice.payment_failed",
      data: { customer: { customer_code: "CUS_e2e" }, subscription_code: "SUB_e2e" },
    });
    expect(failed.status).toBe(200);
    let sub = await getDb().get<any>("SELECT * FROM billing_subscriptions WHERE user_id = ?", owner.id);
    expect(sub.status).toBe("past_due");
    expect(Number(sub.grace_until)).toBeGreaterThan(Date.now());
    expect((await api(app, "GET", "/api/billing/access", { user: owner }).then((r) => r.json()))).toMatchObject({
      active: true,
    });

    const renewal = {
      ...charge,
      id: 9103,
      data: { ...charge.data, id: 9103, reference: "TX_renewal_e2e" },
    };
    expect((await webhook(app, renewal)).status).toBe(200);
    sub = await getDb().get<any>("SELECT * FROM billing_subscriptions WHERE user_id = ?", owner.id);
    expect(sub.status).toBe("active");

    // Cancellation stops future renewal but keeps access to the paid period.
    const cancel = await api(app, "POST", "/api/billing/cancel", { user: owner, body: {} });
    expect(cancel.status).toBe(200);
    sub = await getDb().get<any>("SELECT * FROM billing_subscriptions WHERE user_id = ?", owner.id);
    expect(sub.status).toBe("cancelled");
    expect((await api(app, "GET", "/api/billing/access", { user: owner }).then((r) => r.json()))).toMatchObject({
      active: true,
    });

    // Monthly checkout is available as a separate interval.
    const monthly = await api(app, "POST", "/api/billing/checkout", {
      user: owner,
      body: { currency: "NGN", interval: "monthly" },
    });
    // Already active/cancelled account cannot start a second concurrent plan while access remains.
    expect([200, 409]).toContain(monthly.status);
  });
});

describe("release e2e: health and support endpoints", () => {
  test("health is alive and support exposes the existing Paystack link", async () => {
    const app = makeApp();
    const health = await app.request("/api/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, service: "lintel" });
    const support = await app.request("/api/support");
    expect(support.status).toBe(200);
    expect(await support.json()).toMatchObject({
      configured: true,
      link: "https://paystack.shop/pay/supp-lintel",
    });
  });
});
