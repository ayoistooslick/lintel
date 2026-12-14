import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { config } from "../../src/server/config";
import { api, createUser, freshDb, makeApp } from "./helpers";

interface BillingBody {
  plans: { currency: string; paystackPlanCode: string | null; available: boolean }[];
  planErrors: { currency: string; message: string }[];
  status: string;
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

beforeEach(async () => {
  await freshDb();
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
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/plan") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { currency: string };
        if (body.currency === "USD") {
          return json({ status: false, message: "USD plans are not enabled on this account" }, 400);
        }
        return json({ status: true, data: { id: 77, plan_code: "PLN_ngn" } });
      }
      if (url.endsWith("/plan")) return json({ status: true, data: [] });
      if (url.includes("/transaction/initialize")) {
        return json({
          status: true,
          data: {
            authorization_url: "https://checkout.test/ngn",
            reference: "ref_ngn",
            access_code: "ac_ngn",
          },
        });
      }
      throw new Error(`unexpected provider request: ${url}`);
    }) as typeof fetch;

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
      authorizationUrl: "https://checkout.test/ngn",
    });
  });

  test("USD checkout reports the provider failure instead of a generic outage", async () => {
    config.paystackSecretKey = "sk_test_plan_isolation";
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/plan") && init?.method === "POST") {
        return json({ status: false, message: "USD plans are not enabled on this account" }, 400);
      }
      if (url.endsWith("/plan")) return json({ status: true, data: [] });
      if (url.includes("/transaction/initialize")) {
        throw new Error("checkout must not start when the plan is unavailable");
      }
      throw new Error(`unexpected provider request: ${url}`);
    }) as typeof fetch;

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
  });

  test("total provider failure still returns 200 with both plans and two errors", async () => {
    config.paystackSecretKey = "sk_test_plan_isolation";
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/plan")) return json({ status: false, message: "provider offline" }, 500);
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
