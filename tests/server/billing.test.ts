import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import { config } from "../../src/server/config";
import { getDb } from "../../src/server/db";
import { isSubscriptionActive, resetPlanCheckCache } from "../../src/server/billing/service";
import { api, createUser, freshDb, makeApp, type TestUser } from "./helpers";

interface BillingBody {
  plans: { currency: string; paystackPlanCode: string | null; available: boolean; error: string | null }[];
  planErrors: { currency: string; message: string; accountRequirement?: string | null }[];
  status: string;
}

interface ProviderCall {
  url: string;
  method: string;
  body: any;
}

interface ProviderScript {
  /** When set, creating the USD plan fails with this provider message. */
  usdPlanError?: string;
  /** When set, asking Paystack for a plan code fails with this status. */
  planLookupStatus?: number;
  planLookupMessage?: string;
  /** Overrides the transaction initialize answer. */
  initialize?: (body: any) => Response | Promise<Response>;
  /** Overrides the mandate authorization initialize answer. */
  mandateInitialize?: (body: any) => Response | Promise<Response>;
  /** Overrides the mandate verification answer for a reference. */
  mandateVerify?: (reference: string) => Response | Promise<Response>;
  /** Overrides the subscription create answer. */
  subscribe?: (body: any) => Response | Promise<Response>;
  /** Currencies the business can settle, used by the USD diagnosis. */
  balances?: { currency: string }[];
}

const realFetch = globalThis.fetch;
let originalSecret = "";
let originalWebhookSecret = "";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function installProvider(script: ProviderScript = {}): ProviderCall[] {
  const calls: ProviderCall[] = [];
  // Paystack picks a fresh mandate reference for each request.
  let mandateSeq = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    calls.push({ url, method, body });

    if (url.includes("/plan?") && method === "GET") return json({ status: true, data: [] });
    if (url.endsWith("/plan") && method === "POST") {
      if (body?.currency === "USD" && script.usdPlanError) {
        return json({ status: false, message: script.usdPlanError }, 400);
      }
      const isNgn = body?.currency === "NGN";
      return json({
        status: true,
        data: { id: isNgn ? 77 : 78, plan_code: isNgn ? "PLN_ngn" : "PLN_usd" },
      });
    }
    if (url.includes("/plan/") && method === "GET") {
      if (script.planLookupStatus) {
        return json({ status: false, message: script.planLookupMessage ?? "Plan not found" }, script.planLookupStatus);
      }
      const code = url.split("/plan/")[1]!;
      const isNgn = code === "PLN_ngn";
      return json({
        status: true,
        data: {
          plan_code: code,
          currency: isNgn ? "NGN" : "USD",
          amount: isNgn ? 1500000 : 1000,
          interval: "monthly",
        },
      });
    }
    if (url.includes("/transaction/initialize") && method === "POST") {
      if (script.initialize) return script.initialize(body);
      return json({
        status: true,
        data: {
          authorization_url: "https://checkout.test/ok",
          reference: body?.reference,
          access_code: "ac_ok",
        },
      });
    }
    if (url.endsWith("/customer/authorization/initialize") && method === "POST") {
      if (script.mandateInitialize) return script.mandateInitialize(body);
      return json({
        status: true,
        data: {
          redirect_url: "https://mandate.test/approve",
          access_code: "ac_dd",
          reference: `MAND_${++mandateSeq}`,
        },
      });
    }
    if (url.includes("/customer/authorization/verify/") && method === "GET") {
      const reference = decodeURIComponent(url.split("/customer/authorization/verify/")[1]!);
      if (script.mandateVerify) return script.mandateVerify(reference);
      return json({
        status: true,
        data: {
          authorization_code: "AUTH_dd",
          channel: "direct_debit",
          bank: "Guaranty Trust Bank",
          active: true,
          customer: { code: "CUS_dd", email: "customer@example.test" },
        },
      });
    }
    if (url.endsWith("/customer/authorization/deactivate") && method === "POST") {
      return json({ status: true, message: "Authorization has been deactivated" });
    }
    if (url.endsWith("/balance") && method === "GET") {
      return json({ status: true, data: script.balances ?? [{ currency: "NGN" }] });
    }
    if (url.endsWith("/subscription") && method === "POST") {
      if (script.subscribe) return script.subscribe(body);
      return json({
        status: true,
        data: {
          subscription_code: "SUB_dd",
          email_token: "email_token_dd",
          status: "active",
          next_payment_date: new Date(Date.now() + 30 * 86400000).toISOString(),
        },
      });
    }
    if (url.endsWith("/subscription/disable") && method === "POST") {
      return json({ status: true, message: "Subscription disabled successfully" });
    }
    throw new Error(`unexpected provider request: ${method} ${url}`);
  }) as typeof fetch;
  return calls;
}

async function billingRows(user: TestUser) {
  const db = getDb();
  const subscription = await db.get<{ id: string; status: string; checkout_reference: string | null }>(
    "SELECT id, status, checkout_reference FROM billing_subscriptions WHERE user_id = ?",
    user.id,
  );
  const payments = await db.all<{ id: string; status: string; paystack_reference: string }>(
    "SELECT id, status, paystack_reference FROM billing_payments WHERE user_id = ?",
    user.id,
  );
  return { subscription, payments };
}

beforeEach(async () => {
  await freshDb();
  resetPlanCheckCache();
  originalSecret = config.paystackSecretKey;
  originalWebhookSecret = config.paystackWebhookSecret;
  config.paystackSecretKey = "";
});

afterEach(() => {
  globalThis.fetch = realFetch;
  config.paystackSecretKey = originalSecret;
  config.paystackWebhookSecret = originalWebhookSecret;
});

describe("billing status", () => {
  test("works without Paystack configured and returns both local plans", async () => {
    const app = makeApp();
    const user = await createUser(app);
    const res = await api(app, "GET", "/api/billing/status", { user });
    expect(res.status).toBe(200);
    const body = (await res.json()) as BillingBody;
    expect(body.plans.map((p) => p.currency).sort()).toEqual(["NGN", "NGN", "USD"]);
    expect(body.planErrors).toEqual([]);
    expect(body.status).toBe("unpaid");
  });

  test("a failing USD plan still lets NGN initialize and keeps status usable", async () => {
    config.paystackSecretKey = "sk_test_plan_isolation";
    installProvider({ usdPlanError: "USD plans are not enabled on this account" });

    const app = makeApp();
    const user = await createUser(app);

    const status = await api(app, "GET", "/api/billing", { user });
    expect(status.status).toBe(200);
    const body = (await status.json()) as BillingBody;
    const usd = body.plans.find((p) => p.currency === "USD")!;
    const ngn = body.plans.find((p) => p.currency === "NGN")!;
    expect(usd.available).toBe(false);
    expect(ngn.available).toBe(true);
    expect(ngn.paystackPlanCode).toBe("PLN_ngn");
    expect(body.planErrors).toHaveLength(1);
    expect(body.planErrors[0]!.currency).toBe("USD");
    expect(body.planErrors[0]!.message).toContain("USD");
    expect(body.planErrors[0]!.message).toContain("not enabled");

    const checkout = await api(app, "POST", "/api/billing/checkout", {
      user,
      body: { currency: "NGN" },
    });
    expect(checkout.status).toBe(200);
    expect((await checkout.json()) as { authorizationUrl: string }).toMatchObject({
      authorizationUrl: "https://checkout.test/ok",
    });
  });

  test("USD checkout reports the provider failure instead of a generic outage", async () => {
    config.paystackSecretKey = "sk_test_plan_isolation";
    installProvider({ usdPlanError: "USD plans are not enabled on this account" });

    const app = makeApp();
    const user = await createUser(app);
    const res = await api(app, "POST", "/api/billing/checkout", {
      user,
      body: { currency: "USD" },
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain("USD");
    expect(body.error.message).toContain("not enabled");
    const rows = await billingRows(user);
    expect(rows.subscription).toBeNull();
    expect(rows.payments).toHaveLength(0);
  });

  test("total provider failure still returns 200 with both plans and two errors", async () => {
    config.paystackSecretKey = "sk_test_plan_isolation";
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/plan")) return json({ status: false, message: "provider offline" }, 500);
      throw new Error(`unexpected provider request: ${url}`);
    }) as typeof fetch;

    const app = makeApp();
    const user = await createUser(app);
    const res = await api(app, "GET", "/api/billing/status", { user });
    expect(res.status).toBe(200);
    const body = (await res.json()) as BillingBody;
    expect(body.plans).toHaveLength(3);
    expect(body.plans.every((p) => p.available === false)).toBe(true);
    expect(body.planErrors.map((e) => e.currency).sort()).toEqual(["NGN", "NGN", "USD"]);
  });
});

describe("checkout initialization", () => {
  test("sends a reference Paystack accepts and records one pending attempt", async () => {
    config.paystackSecretKey = "sk_test_checkout_ok";
    const calls = installProvider();
    const app = makeApp();
    const user = await createUser(app);

    const res = await api(app, "POST", "/api/billing/checkout", { user, body: { currency: "NGN" } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { authorizationUrl: string; reference: string };
    expect(body.authorizationUrl).toBe("https://checkout.test/ok");
    // Paystack allows only alphanumerics and - . = in a reference.
    expect(body.reference).toMatch(/^[A-Za-z0-9.=-]+$/);

    const init = calls.find((c) => c.url.includes("/transaction/initialize"))!;
    expect(init.body.reference).toMatch(/^[A-Za-z0-9.=-]+$/);
    expect(init.body.plan).toBe("PLN_ngn");
    expect(init.body.currency).toBe("NGN");
    expect(init.body.amount).toBe(1500000);

    const rows = await billingRows(user);
    expect(rows.subscription?.status).toBe("pending");
    expect(rows.payments).toHaveLength(1);
    expect(rows.payments[0]!.status).toBe("pending");
  });

  test("a provider rejection keeps its own message and leaves no pending state", async () => {
    config.paystackSecretKey = "sk_test_checkout_fail";
    installProvider({
      initialize: () =>
        json({ status: false, message: "Invalid character in transaction reference" }, 400),
    });
    const app = makeApp();
    const user = await createUser(app);

    const res = await api(app, "POST", "/api/billing/checkout", { user, body: { currency: "NGN" } });
    expect(res.status).toBe(502);
    const body = (await res.json()) as {
      error: { code: string; message: string; details: { stage: string; currency: string; httpStatus: number } };
    };
    expect(body.error.message).toContain("Invalid character in transaction reference");
    expect(body.error.message).not.toContain("not available right now");
    expect(body.error.details.stage).toBe("transaction_initialize");
    expect(body.error.details.currency).toBe("NGN");
    expect(body.error.details.httpStatus).toBe(400);

    const rows = await billingRows(user);
    expect(rows.subscription).toBeNull();
    expect(rows.payments).toHaveLength(0);
  });

  test("the same account can retry after a failed attempt", async () => {
    config.paystackSecretKey = "sk_test_checkout_retry";
    let fail = true;
    installProvider({
      initialize: (body) => {
        if (fail) {
          fail = false;
          return json({ status: false, message: "Duplicate Transaction Reference" }, 400);
        }
        return json({
          status: true,
          data: { authorization_url: "https://checkout.test/retry", reference: body?.reference },
        });
      },
    });
    const app = makeApp();
    const user = await createUser(app);

    const first = await api(app, "POST", "/api/billing/checkout", { user, body: { currency: "NGN" } });
    expect(first.status).toBe(502);
    expect((await billingRows(user)).subscription).toBeNull();

    const second = await api(app, "POST", "/api/billing/checkout", { user, body: { currency: "NGN" } });
    expect(second.status).toBe(200);

    const rows = await billingRows(user);
    expect(rows.subscription?.status).toBe("pending");
    expect(rows.payments).toHaveLength(1);
    expect(rows.payments[0]!.status).toBe("pending");
  });

  test("an abandoned pending attempt is closed, not left blocking", async () => {
    config.paystackSecretKey = "sk_test_checkout_stale";
    installProvider();
    const app = makeApp();
    const user = await createUser(app);

    // A pending attempt that is older than the in-progress window.
    await getDb().run(
      `INSERT INTO billing_subscriptions (id, user_id, currency, amount_minor, checkout_reference, status, created_at, updated_at)
       VALUES (?, ?, 'NGN', 1500000, 'lintel-old-attempt', 'pending', ?, ?)`,
      "sub_stale",
      user.id,
      Date.now() - 3_600_000,
      Date.now() - 3_600_000,
    );
    await getDb().run(
      `INSERT INTO billing_payments (id, user_id, subscription_id, paystack_reference, amount_minor, currency, status, created_at)
       VALUES (?, ?, ?, ?, 1500000, 'NGN', 'pending', ?)`,
      "pay_stale",
      user.id,
      "sub_stale",
      "lintel-old-attempt",
      Date.now() - 3_600_000,
    );

    const res = await api(app, "POST", "/api/billing/checkout", { user, body: { currency: "NGN" } });
    expect(res.status).toBe(200);
    const rows = await billingRows(user);
    expect(rows.subscription?.status).toBe("pending");
    expect(rows.subscription?.id).toBe("sub_stale");
    const stale = rows.payments.find((p) => p.id === "pay_stale")!;
    expect(stale.status).toBe("failed");
    expect(rows.payments.filter((p) => p.status === "pending")).toHaveLength(1);
  });

  test("a second concurrent click does not create a second pending attempt", async () => {
    config.paystackSecretKey = "sk_test_checkout_race";
    installProvider({
      initialize: async (body) => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return json({
          status: true,
          data: { authorization_url: "https://checkout.test/race", reference: body?.reference },
        });
      },
    });
    const app = makeApp();
    const user = await createUser(app);

    const [a, b] = await Promise.all([
      api(app, "POST", "/api/billing/checkout", {
        user,
        body: { currency: "NGN" },
        headers: { "x-forwarded-for": "10.44.1.1" },
      }),
      api(app, "POST", "/api/billing/checkout", {
        user,
        body: { currency: "NGN" },
        headers: { "x-forwarded-for": "10.44.1.2" },
      }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);

    const rows = await billingRows(user);
    expect(rows.subscription?.status).toBe("pending");
    expect(rows.payments).toHaveLength(1);
  });

  test("a stored plan code that Paystack does not know is reported clearly", async () => {
    config.paystackSecretKey = "sk_test_plan_mode";
    const calls = installProvider({ planLookupStatus: 404, planLookupMessage: "Plan not found" });
    const app = makeApp();
    const user = await createUser(app);

    // Record the plan code first, as an earlier deployment would have.
    const status = await api(app, "GET", "/api/billing/status", { user });
    expect(status.status).toBe(200);
    calls.length = 0;

    const res = await api(app, "POST", "/api/billing/checkout", { user, body: { currency: "NGN" } });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain("not found on this Paystack account");
    expect(body.error.message).toContain("test mode");
    expect(calls.some((c) => c.url.includes("/transaction/initialize"))).toBe(false);
    expect((await billingRows(user)).subscription).toBeNull();
  });

  test("USD is independent: a bad USD plan does not stop NGN", async () => {
    config.paystackSecretKey = "sk_test_currency_isolation";
    installProvider({ usdPlanError: "Currency not supported" });
    const app = makeApp();
    const user = await createUser(app);

    const usd = await api(app, "POST", "/api/billing/checkout", { user, body: { currency: "USD" } });
    expect(usd.status).toBe(503);
    expect(((await usd.json()) as { error: { message: string } }).error.message).toContain(
      "Currency not supported",
    );

    const ngn = await api(app, "POST", "/api/billing/checkout", { user, body: { currency: "NGN" } });
    expect(ngn.status).toBe(200);
  });

  test("a successful USD plan is reported available", async () => {
    config.paystackSecretKey = "sk_test_usd_ok";
    installProvider();
    const app = makeApp();
    const user = await createUser(app);

    const res = await api(app, "GET", "/api/billing", { user });
    expect(res.status).toBe(200);
    const body = (await res.json()) as BillingBody;
    const usd = body.plans.find((p) => p.currency === "USD")!;
    expect(usd.paystackPlanCode).toBe("PLN_usd");
    expect(usd.available).toBe(true);
    expect(usd.error).toBeNull();
    expect(body.planErrors).toEqual([]);
  });

  test("a rejected USD plan keeps the provider reason and the account requirement", async () => {
    config.paystackSecretKey = "sk_test_usd_reject";
    installProvider({ usdPlanError: "Currency not supported", balances: [{ currency: "NGN" }] });
    const app = makeApp();
    const user = await createUser(app);

    const res = await api(app, "GET", "/api/billing", { user });
    expect(res.status).toBe(200);
    const body = (await res.json()) as BillingBody;
    const usd = body.plans.find((p) => p.currency === "USD")!;
    expect(usd.available).toBe(false);
    expect(usd.error).toContain("Currency not supported");
    expect(usd.error).toContain("not enabled for this Paystack business");
    expect(usd.error).toContain("NGN");
    // The failure is also stored with the plan, so a later request does not
    // pretend the plan became available.
    const row = await getDb().get<{ last_error: string }>(
      "SELECT last_error FROM billing_plans WHERE currency = 'USD'",
    );
    expect(row?.last_error).toContain("Currency not supported");
    expect(body.planErrors[0]!.currency).toBe("USD");
    expect(body.planErrors[0]!.accountRequirement).toContain("Paystack must approve USD");
  });
});

interface SubscriptionState {
  id: string;
  status: string;
  currency: string;
  payment_method: string;
  mandate_reference: string | null;
  mandate_status: string | null;
  paystack_authorization_code: string | null;
  paystack_customer_code: string | null;
  paystack_subscription_code: string | null;
  grace_until: number | null;
}

async function subscriptionState(user: TestUser): Promise<SubscriptionState | null> {
  return getDb().get<SubscriptionState>(
    "SELECT * FROM billing_subscriptions WHERE user_id = ?",
    user.id,
  );
}

async function paymentsFor(user: TestUser) {
  return getDb().all<{ status: string; paystack_reference: string; amount_minor: number }>(
    "SELECT status, paystack_reference, amount_minor FROM billing_payments WHERE user_id = ?",
    user.id,
  );
}

/** Send a webhook signed the way Paystack signs it (legacy HMAC over the body). */
async function webhook(app: ReturnType<typeof makeApp>, payload: unknown, secret: string) {
  const raw = JSON.stringify(payload);
  const signature = crypto.createHmac("sha512", secret).update(raw).digest("hex");
  return app.request("/api/webhooks/paystack", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-paystack-signature": signature },
    body: raw,
  });
}

function subscriptionCalls(calls: ProviderCall[]) {
  return calls.filter((call) => call.url.endsWith("/subscription") && call.method === "POST");
}

async function startMandate(app: ReturnType<typeof makeApp>, user: TestUser) {
  return api(app, "POST", "/api/billing/checkout", {
    user,
    body: { currency: "NGN", method: "direct_debit" },
  });
}

describe("nigerian direct debit", () => {
  test("starting a mandate uses the direct debit authorization flow", async () => {
    config.paystackSecretKey = "sk_test_dd_start";
    const calls = installProvider();
    const app = makeApp();
    const user = await createUser(app);

    const res = await startMandate(app, user);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { authorizationUrl: string; method: string; mandate: boolean };
    expect(body.authorizationUrl).toBe("https://mandate.test/approve");
    expect(body.method).toBe("direct_debit");
    expect(body.mandate).toBe(true);

    const init = calls.find((call) => call.url.endsWith("/customer/authorization/initialize"))!;
    expect(init.body.channel).toBe("direct_debit");
    expect(init.body.use_hosted_url).toBe(true);
    expect(init.body.callback_url).toContain("/billing?direct_debit=1");
    // No card transaction is initialized for a mandate.
    expect(calls.some((call) => call.url.includes("/transaction/initialize"))).toBe(false);

    const sub = await subscriptionState(user);
    expect(sub?.status).toBe("pending");
    expect(sub?.payment_method).toBe("direct_debit");
    expect(sub?.mandate_status).toBe("requested");
    expect(sub?.mandate_reference).toBe("MAND_1");
    expect(sub?.paystack_subscription_code).toBeNull();
  });

  test("a pending mandate attaches no plan and grants no access", async () => {
    config.paystackSecretKey = "sk_test_dd_pending";
    const calls = installProvider({
      mandateVerify: () =>
        json({ status: true, message: "Direct debit authorization retrieved", data: { status: "pending" } }),
    });
    const app = makeApp();
    const user = await createUser(app);
    await startMandate(app, user);

    const res = await api(app, "POST", "/api/billing/direct-debit/verify", {
      user,
      body: { reference: "MAND_1" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { mandateStatus: string; paymentConfirmed: boolean };
    expect(body.mandateStatus).toBe("pending");
    expect(body.paymentConfirmed).toBe(false);
    expect(subscriptionCalls(calls)).toHaveLength(0);

    const sub = await subscriptionState(user);
    expect(sub?.status).toBe("pending");
    expect(isSubscriptionActive(sub as never)).toBe(false);
  });

  test("an active mandate attaches the NGN plan but still waits for payment", async () => {
    config.paystackSecretKey = "sk_test_dd_active";
    const calls = installProvider();
    const app = makeApp();
    const user = await createUser(app);
    await startMandate(app, user);

    const res = await api(app, "POST", "/api/billing/direct-debit/verify", {
      user,
      body: { reference: "MAND_1" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { mandateStatus: string; paymentConfirmed: boolean };
    expect(body.mandateStatus).toBe("active");
    // A mandate is not a payment.
    expect(body.paymentConfirmed).toBe(false);

    const attach = subscriptionCalls(calls);
    expect(attach).toHaveLength(1);
    expect(attach[0]!.body).toMatchObject({
      customer: "CUS_dd",
      plan: "PLN_ngn",
      authorization: "AUTH_dd",
    });

    const sub = await subscriptionState(user);
    expect(sub?.mandate_status).toBe("active");
    expect(sub?.paystack_subscription_code).toBe("SUB_dd");
    expect(sub?.status).toBe("pending");
    expect(isSubscriptionActive(sub as never)).toBe(false);
  });

  test("a failed mandate is reported and does not block a new attempt", async () => {
    config.paystackSecretKey = "sk_test_dd_failed";
    installProvider({
      mandateVerify: () =>
        json({ status: true, message: "Direct debit authorization retrieved", data: { status: "failed" } }),
    });
    const app = makeApp();
    const user = await createUser(app);
    await startMandate(app, user);

    const failed = await api(app, "POST", "/api/billing/direct-debit/verify", {
      user,
      body: { reference: "MAND_1" },
    });
    expect(failed.status).toBe(200);
    expect(((await failed.json()) as { mandateStatus: string }).mandateStatus).toBe("failed");
    expect((await subscriptionState(user))?.mandate_status).toBe("failed");

    const retry = await startMandate(app, user);
    expect(retry.status).toBe(200);
    const sub = await subscriptionState(user);
    expect(sub?.mandate_status).toBe("requested");
    expect(sub?.mandate_reference).toBe("MAND_2");
    expect((await paymentsFor(user)).filter((p) => p.status === "pending")).toHaveLength(1);
  });

  test("mandate webhooks are verified, attach once and ignore duplicates", async () => {
    config.paystackSecretKey = "sk_test_dd_webhook";
    const calls = installProvider();
    const app = makeApp();
    const user = await createUser(app);
    await startMandate(app, user);
    calls.length = 0;

    const created = {
      id: 4101,
      event: "direct_debit.authorization.created",
      data: {
        authorization_code: "AUTH_w",
        active: false,
        bank: "Guaranty Trust Bank",
        last4: "1234",
        channel: "direct_debit",
        customer: { code: "CUS_w", email: user.email },
      },
    };
    expect((await webhook(app, created, "sk_test_dd_webhook")).status).toBe(200);
    let sub = await subscriptionState(user);
    expect(sub?.mandate_status).toBe("created");
    expect(sub?.paystack_authorization_code).toBe("AUTH_w");
    // Approval alone never attaches or activates.
    expect(subscriptionCalls(calls)).toHaveLength(0);
    expect(sub?.status).toBe("pending");

    const active = {
      id: 4102,
      event: "direct_debit.authorization.active",
      data: {
        authorization_code: "AUTH_w",
        active: true,
        bank: "Guaranty Trust Bank",
        customer: { code: "CUS_w", email: user.email },
      },
    };
    expect((await webhook(app, active, "sk_test_dd_webhook")).status).toBe(200);
    // The same event again must change nothing.
    expect((await webhook(app, active, "sk_test_dd_webhook")).status).toBe(200);

    expect(subscriptionCalls(calls)).toHaveLength(1);
    sub = await subscriptionState(user);
    expect(sub?.mandate_status).toBe("active");
    expect(sub?.paystack_subscription_code).toBe("SUB_dd");
    expect(sub?.status).toBe("pending");
  });

  test("subscription.create alone does not grant access", async () => {
    config.paystackSecretKey = "sk_test_dd_create";
    installProvider();
    const app = makeApp();
    const user = await createUser(app);
    await startMandate(app, user);
    await webhook(
      app,
      { id: 4201, event: "direct_debit.authorization.active", data: { authorization_code: "AUTH_dd", active: true, customer: { code: "CUS_dd", email: user.email } } },
      "sk_test_dd_create",
    );

    const res = await webhook(
      app,
      {
        id: 4202,
        event: "subscription.create",
        data: {
          customer: { customer_code: "CUS_dd", email: user.email },
          subscription_code: "SUB_dd",
          email_token: "email_token_dd",
          status: "active",
        },
      },
      "sk_test_dd_create",
    );
    expect(res.status).toBe(200);
    const sub = await subscriptionState(user);
    expect(sub?.status).toBe("pending");
    expect(isSubscriptionActive(sub as never)).toBe(false);
  });

  test("a confirmed first charge activates the account and records the payment", async () => {
    config.paystackSecretKey = "sk_test_dd_charge";
    installProvider();
    const app = makeApp();
    const user = await createUser(app);
    await startMandate(app, user);
    await webhook(
      app,
      { id: 4301, event: "direct_debit.authorization.active", data: { authorization_code: "AUTH_dd", active: true, customer: { code: "CUS_dd", email: user.email } } },
      "sk_test_dd_charge",
    );

    const res = await webhook(
      app,
      {
        id: 4302,
        event: "charge.success",
        data: {
          id: 99001,
          status: "success",
          reference: "TX_dd_1",
          amount: 1500000,
          currency: "NGN",
          customer: { customer_code: "CUS_dd", email: user.email },
          subscription_code: "SUB_dd",
          authorization: { authorization_code: "AUTH_dd", channel: "direct_debit" },
        },
      },
      "sk_test_dd_charge",
    );
    expect(res.status).toBe(200);

    const sub = await subscriptionState(user);
    expect(sub?.status).toBe("active");
    expect(isSubscriptionActive(sub as never)).toBe(true);
    const payments = await paymentsFor(user);
    const paid = payments.find((p) => p.paystack_reference === "TX_dd_1")!;
    expect(paid.status).toBe("success");
    expect(paid.amount_minor).toBe(1500000);
  });

  test("a failed first debit does not start a grace period", async () => {
    config.paystackSecretKey = "sk_test_dd_firstfail";
    installProvider();
    const app = makeApp();
    const user = await createUser(app);
    await startMandate(app, user);
    await webhook(
      app,
      { id: 4401, event: "direct_debit.authorization.active", data: { authorization_code: "AUTH_dd", active: true, customer: { code: "CUS_dd", email: user.email } } },
      "sk_test_dd_firstfail",
    );

    const res = await webhook(
      app,
      {
        id: 4402,
        event: "invoice.payment_failed",
        data: {
          customer: { customer_code: "CUS_dd", email: user.email },
          subscription_code: "SUB_dd",
        },
      },
      "sk_test_dd_firstfail",
    );
    expect(res.status).toBe(200);
    const sub = await subscriptionState(user);
    expect(sub?.status).toBe("pending");
    expect(sub?.grace_until).toBeNull();
    expect(isSubscriptionActive(sub as never)).toBe(false);
  });

  test("a failed renewal moves to past_due and a later charge recovers it", async () => {
    config.paystackSecretKey = "sk_test_dd_renew";
    installProvider();
    const app = makeApp();
    const user = await createUser(app);
    await startMandate(app, user);
    await webhook(
      app,
      { id: 4501, event: "direct_debit.authorization.active", data: { authorization_code: "AUTH_dd", active: true, customer: { code: "CUS_dd", email: user.email } } },
      "sk_test_dd_renew",
    );
    const charge = (id: number, reference: string) => ({
      id,
      event: "charge.success",
      data: {
        id,
        status: "success",
        reference,
        amount: 1500000,
        currency: "NGN",
        customer: { customer_code: "CUS_dd", email: user.email },
        subscription_code: "SUB_dd",
      },
    });
    expect((await webhook(app, charge(4502, "TX_renew_1"), "sk_test_dd_renew")).status).toBe(200);
    expect((await subscriptionState(user))?.status).toBe("active");

    expect(
      (
        await webhook(
          app,
          { id: 4503, event: "invoice.payment_failed", data: { customer: { customer_code: "CUS_dd" }, subscription_code: "SUB_dd" } },
          "sk_test_dd_renew",
        )
      ).status,
    ).toBe(200);
    let sub = await subscriptionState(user);
    expect(sub?.status).toBe("past_due");
    expect(sub?.grace_until).toBeGreaterThan(Date.now());

    expect((await webhook(app, charge(4504, "TX_renew_2"), "sk_test_dd_renew")).status).toBe(200);
    sub = await subscriptionState(user);
    expect(sub?.status).toBe("active");
    const paid = (await paymentsFor(user)).filter((p) => p.status === "success");
    expect(paid.map((p) => p.paystack_reference).sort()).toEqual(["TX_renew_1", "TX_renew_2"]);
  });

  test("cancelling disables the subscription and deactivates the mandate", async () => {
    config.paystackSecretKey = "sk_test_dd_cancel";
    const calls = installProvider();
    const app = makeApp();
    const user = await createUser(app);
    await startMandate(app, user);
    await webhook(
      app,
      { id: 4601, event: "direct_debit.authorization.active", data: { authorization_code: "AUTH_dd", active: true, customer: { code: "CUS_dd", email: user.email } } },
      "sk_test_dd_cancel",
    );
    calls.length = 0;

    const res = await api(app, "POST", "/api/billing/cancel", { user, body: {} });
    expect(res.status).toBe(200);
    expect(calls.some((call) => call.url.endsWith("/subscription/disable"))).toBe(true);
    const deactivate = calls.find((call) => call.url.endsWith("/customer/authorization/deactivate"))!;
    expect(deactivate.body).toMatchObject({ authorization_code: "AUTH_dd" });

    const sub = await subscriptionState(user);
    expect(sub?.status).toBe("cancelled");
    expect(sub?.mandate_status).toBe("inactive");
  });
});
