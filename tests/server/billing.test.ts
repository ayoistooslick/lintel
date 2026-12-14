import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { config } from "../../src/server/config";
import { getDb } from "../../src/server/db";
import { resetPlanCheckCache } from "../../src/server/billing/service";
import { api, createUser, freshDb, makeApp, type TestUser } from "./helpers";

interface BillingBody {
  plans: { currency: string; paystackPlanCode: string | null; available: boolean }[];
  planErrors: { currency: string; message: string }[];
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
    expect(body.plans.map((p) => p.currency).sort()).toEqual(["NGN", "USD"]);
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
    expect(body.plans).toHaveLength(2);
    expect(body.plans.every((p) => p.available === false)).toBe(true);
    expect(body.planErrors.map((e) => e.currency).sort()).toEqual(["NGN", "USD"]);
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
});
