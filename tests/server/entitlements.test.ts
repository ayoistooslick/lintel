import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { config } from "../../src/server/config";
import { getDb } from "../../src/server/db";
import { requireActiveSubscription, resetPlanCheckCache } from "../../src/server/billing/service";
import { createInstanceRow, listInstancesForUser } from "../../src/server/instances/service";
import { purgeExpiredInstances } from "../../src/server/instances/expiry";
import { api, createUser, freshDb, makeApp, type TestUser } from "./helpers";

const realFetch = globalThis.fetch;
let originalSecret = "";
let originalWebhookSecret = "";
let providerCalls: { url: string; method: string; body: any }[] = [];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/**
 * A small Paystack stand-in that understands both NGN plans and transaction
 * verification. The verification answer is keyed by the reference prefix the
 * test chooses.
 */
function installProvider() {
  providerCalls = [];
  let planSeq = 0;
  const codes = new Map<string, string>();
  const amounts = new Map<string, number>();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    providerCalls.push({ url, method, body });

    if (url.includes("/plan?") && method === "GET") {
      return json({ status: true, data: [] });
    }
    if (url.endsWith("/plan") && method === "POST") {
      const key = `${body?.currency}:${body?.amount}:${body?.interval}`;
      if (!codes.has(key)) codes.set(key, `PLN_${++planSeq}`);
      return json({
        status: true,
        data: { id: planSeq, plan_code: codes.get(key) },
      });
    }
    if (url.includes("/plan/") && method === "GET") {
      const code = decodeURIComponent(url.split("/plan/")[1]!);
      const known = [...codes.entries()].find(([, value]) => value === code);
      if (!known) return json({ status: false, message: "Plan not found" }, 404);
      const [currency, amount, interval] = known[0]!.split(":");
      return json({
        status: true,
        data: { plan_code: code, currency, amount: Number(amount), interval },
      });
    }
    if (url.includes("/transaction/initialize") && method === "POST") {
      if (body?.reference) amounts.set(String(body.reference), Number(body.amount));
      return json({
        status: true,
        data: {
          authorization_url: "https://checkout.test/pay",
          reference: body?.reference,
          access_code: "ac_test",
        },
      });
    }
    if (url.includes("/transaction/verify/") && method === "GET") {
      const reference = decodeURIComponent(url.split("/transaction/verify/")[1]!);
      const amount = amounts.get(reference) ?? 500000;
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
    if (url.endsWith("/balance") && method === "GET") {
      return json({ status: true, data: [{ currency: "NGN" }] });
    }
    throw new Error(`unexpected provider request: ${method} ${url}`);
  }) as typeof fetch;
}

beforeEach(async () => {
  await freshDb();
  resetPlanCheckCache();
  originalSecret = config.paystackSecretKey;
  originalWebhookSecret = config.paystackWebhookSecret;
  config.paystackSecretKey = "sk_test_entitlements";
  config.paystackWebhookSecret = "sk_test_entitlements";
});

afterEach(() => {
  globalThis.fetch = realFetch;
  config.paystackSecretKey = originalSecret;
  config.paystackWebhookSecret = originalWebhookSecret;
});

async function accessOf(app: ReturnType<typeof makeApp>, user: TestUser) {
  const res = await api(app, "GET", "/api/billing/access", { user });
  expect(res.status).toBe(200);
  return (await res.json()) as any;
}

async function makeInstance(userId: string, slug: string) {
  return createInstanceRow({
    userId,
    name: `Tournament ${slug}`,
    slug,
    version: config.defaultTabbycatVersion,
    rounds: 3,
    dir: path.join(config.instancesDir, slug),
  });
}

async function startAndVerify(app: ReturnType<typeof makeApp>, user: TestUser, interval: "weekly" | "monthly") {
  const checkout = await api(app, "POST", "/api/billing/checkout", {
    user,
    body: { currency: "NGN", method: "card", interval },
  });
  expect(checkout.status).toBe(200);
  const started = (await checkout.json()) as { reference: string; authorizationUrl: string };
  expect(providerCalls.some((call) => call.url.includes("/transaction/initialize"))).toBe(true);

  // Returning from Paystack alone grants nothing: the subscription is pending.
  const before = await accessOf(app, user);
  expect(before.active).toBe(false);
  expect(before.entitlements.paid).toBe(false);
  expect(before.entitlements.planId).toBe("free");

  const verified = await api(app, "POST", "/api/billing/verify", {
    user,
    body: { reference: started.reference },
  });
  expect(verified.status).toBe(200);
  const body = (await verified.json()) as any;
  expect(body.status).toBe("active");
  expect(body.subscription.amountMinor).toBe(interval === "weekly" ? 500000 : 1500000);
  return { reference: started.reference, body };
}

async function userPlanRow(userId: string) {
  return getDb().get<{ plan: string }>("SELECT plan FROM users WHERE id = ?", userId);
}

describe("free plan entitlements and 48-hour deletion", () => {
  test("a Free account gets all tournament tools, one living tournament, and a 48-hour lifetime", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "free-journey@example.test", plan: "free" });

    const access = await accessOf(app, user);
    expect(access.entitlements).toMatchObject({
      planId: "free",
      planName: "Free",
      paid: false,
      tournamentTools: true,
      maintenanceTools: false,
      maxLivingTournaments: 1,
      tournamentLifetimeHours: 48,
    });

    const before = Date.now();
    const created = await api(app, "POST", "/api/instances", {
      user,
      body: { name: "Free First", slug: "free-first", rounds: 3 },
    });
    expect(created.status).not.toBe(403);
    const rows = await listInstancesForUser(user.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.slug).toBe("free-first");
    const lifetime = Number(rows[0]!.expires_at) - Number(rows[0]!.created_at);
    expect(lifetime).toBe(48 * 60 * 60 * 1000);
    expect(Number(rows[0]!.expires_at)).toBeGreaterThanOrEqual(before + 48 * 60 * 60 * 1000 - 1000);

    // The second living tournament is refused with the Free rule, not a
    // generic subscription paywall.
    const second = await api(app, "POST", "/api/instances", {
      user,
      body: { name: "Free Second", slug: "free-second", rounds: 3 },
    });
    expect(second.status).toBe(409);
    expect(await second.text()).toContain("one living tournament");
    expect(await listInstancesForUser(user.id)).toHaveLength(1);

    // Tournament settings are allowed on Free. Maintenance still needs a plan.
    const patch = await api(app, "PATCH", `/api/instances/${rows[0]!.id}`, {
      user,
      body: { isPublic: true },
    });
    expect(patch.status).toBe(200);
    const backup = await api(app, "POST", `/api/instances/${rows[0]!.id}/backups`, { user });
    expect(backup.status).toBe(403);
    const refusal = (await backup.json()) as { error: { code: string } };
    expect(refusal.error.code).toBe("subscription_required");
  });

  test("an expired tournament is deleted by the scheduler, its data is removed, and a new one can be created", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "free-expiry@example.test" });
    const first = await makeInstance(user.id, "expires-soon");
    await getDb().run(
      "UPDATE instances SET expires_at = ?, status = 'running' WHERE id = ?",
      Date.now() - 60_000,
      first.id,
    );
    await getDb().run(
      "INSERT INTO schedules (id, instance_id, kind, interval_minutes, enabled, next_run_at, created_at) VALUES (?, ?, 'health_check', 5, 1, ?, ?)",
      "sch_expired",
      first.id,
      Date.now() + 60_000,
      Date.now(),
    );

    // Expired rows do not count against the Free limit even before cleanup.
    const during = await api(app, "POST", "/api/instances", {
      user,
      body: { name: "Fresh Start", slug: "fresh-start", rounds: 3 },
    });
    expect(during.status).not.toBe(403);
    expect((await listInstancesForUser(user.id)).map((row) => row.slug).sort()).toEqual([
      "expires-soon",
      "fresh-start",
    ]);

    const purged = await purgeExpiredInstances();
    expect(purged).toContain(first.id);
    // The expired row is gone, including its schedules. The new tournament is untouched.
    const oldRow = await getDb().get<{ deleted_at: number | null; status: string }>(
      "SELECT deleted_at, status FROM instances WHERE id = ?",
      first.id,
    );
    expect(oldRow?.deleted_at).not.toBeNull();
    expect(oldRow?.status).toBe("deleted");
    const oldSchedules = await getDb().all("SELECT id FROM schedules WHERE instance_id = ?", first.id);
    expect(oldSchedules).toHaveLength(0);
    const living = await listInstancesForUser(user.id);
    expect(living.map((row) => row.slug)).toEqual(["fresh-start"]);
  });
});

describe("verified payment changes real entitlements immediately", () => {
  test("Free to Weekly after verified payment: Weekly plan, 7-day period, expiry cleared, more tournaments allowed", async () => {
    installProvider();
    const app = makeApp();
    const user = await createUser(app, { email: "upgrade-weekly@example.test" });

    const first = await makeInstance(user.id, "weekly-first");
    expect(first.expires_at).not.toBeNull();
    expect((await userPlanRow(user.id))?.plan).toBe("free");

    const { body } = await startAndVerify(app, user, "weekly");
    expect(body.subscription.planId).toBe("weekly");
    expect(body.subscription.planName).toBe("Weekly");

    const after = await accessOf(app, user);
    expect(after.active).toBe(true);
    expect(after.entitlements).toMatchObject({
      planId: "weekly",
      planName: "Weekly",
      paid: true,
      tournamentTools: true,
      maintenanceTools: true,
      maxLivingTournaments: null,
      tournamentLifetimeHours: null,
    });
    expect(after.plan).toMatchObject({ interval: "weekly", amountMinor: 500000, label: "₦5,000 / 7 days" });
    expect(after.status).toBe("active");

    // The mirror and the real entitlement record now agree.
    expect((await userPlanRow(user.id))?.plan).toBe("weekly");
    const sub = await getDb().get<any>("SELECT * FROM billing_subscriptions WHERE user_id = ?", user.id);
    const period = Number(sub.current_period_end) - Number(sub.current_period_start);
    expect(Math.round(period / (24 * 60 * 60 * 1000))).toBe(7);

    // The living Free tournament no longer expires, and a second is allowed.
    const firstAfter = await getDb().get<any>("SELECT expires_at FROM instances WHERE id = ?", first.id);
    expect(firstAfter?.expires_at).toBeNull();
    const second = await api(app, "POST", "/api/instances", {
      user,
      body: { name: "Weekly Second", slug: "weekly-second", rounds: 3 },
    });
    expect(second.status).not.toBe(403);
    expect(second.status).not.toBe(409);
    const rows = await listInstancesForUser(user.id);
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows.every((row) => row.expires_at === null)).toBe(true);

    // Paid maintenance is now allowed by the same server rule.
    const dbUser = await getDb().get<any>("SELECT * FROM users WHERE id = ?", user.id);
    await expect(requireActiveSubscription(dbUser, "maintenance.backup")).resolves.toBeUndefined();

    // A second verify call is idempotent and keeps the same active plan.
    const again = await api(app, "POST", "/api/billing/verify", { user, body: { reference: (await getDb().get<any>("SELECT paystack_reference FROM billing_payments WHERE user_id = ? AND status = 'success'", user.id)).paystack_reference } });
    expect(again.status).toBe(200);
    const againBody = (await again.json()) as any;
    expect(againBody.subscription.planId).toBe("weekly");
    expect((await userPlanRow(user.id))?.plan).toBe("weekly");
  });

  test("Free to Monthly after verified payment: Monthly plan, 30-day period, full entitlements", async () => {
    installProvider();
    const app = makeApp();
    const user = await createUser(app, { email: "upgrade-monthly@example.test" });

    const { body } = await startAndVerify(app, user, "monthly");
    expect(body.subscription.planId).toBe("monthly");
    expect(body.subscription.planName).toBe("Monthly");

    const after = await accessOf(app, user);
    expect(after.entitlements).toMatchObject({
      planId: "monthly",
      planName: "Monthly",
      paid: true,
      maxLivingTournaments: null,
      tournamentLifetimeHours: null,
    });
    expect(after.plan).toMatchObject({ interval: "monthly", amountMinor: 1500000, label: "₦15,000 / month" });
    expect((await userPlanRow(user.id))?.plan).toBe("monthly");

    const sub = await getDb().get<any>("SELECT * FROM billing_subscriptions WHERE user_id = ?", user.id);
    const period = Number(sub.current_period_end) - Number(sub.current_period_start);
    expect(Math.round(period / (24 * 60 * 60 * 1000))).toBe(30);
  });

  test("a pending checkout does not unlock paid tools or clear Free expiry", async () => {
    installProvider();
    const app = makeApp();
    const user = await createUser(app, { email: "pending-upgrade@example.test" });
    const first = await makeInstance(user.id, "pending-first");

    const checkout = await api(app, "POST", "/api/billing/checkout", {
      user,
      body: { currency: "NGN", interval: "weekly" },
    });
    expect(checkout.status).toBe(200);

    const access = await accessOf(app, user);
    expect(access.active).toBe(false);
    expect(access.entitlements.paid).toBe(false);
    expect(access.entitlements.planId).toBe("free");
    expect((await userPlanRow(user.id))?.plan).toBe("free");
    const row = await getDb().get<any>("SELECT expires_at FROM instances WHERE id = ?", first.id);
    expect(row?.expires_at).not.toBeNull();

    const dbUser = await getDb().get<any>("SELECT * FROM users WHERE id = ?", user.id);
    await expect(requireActiveSubscription(dbUser, "maintenance.backup")).rejects.toThrow();
  });
});

describe("onboarding progress persistence", () => {
  test("checklist and tour progress save to the account and merge across devices", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "onboarding@example.test" });

    const empty = await api(app, "GET", "/api/onboarding", { user });
    expect(empty.status).toBe(200);
    expect(await empty.json()).toMatchObject({ checklist: {}, tourState: {} });

    const saved = await api(app, "PATCH", "/api/onboarding", {
      user,
      body: {
        checklist: { create: true },
        tourState: { "getting-started": { status: "paused", index: 2, ctx: {}, updatedAt: 10 } },
      },
    });
    expect(saved.status).toBe(200);

    const merged = await api(app, "PATCH", "/api/onboarding", {
      user,
      body: { checklist: { setup: true } },
    });
    expect(merged.status).toBe(200);
    const body = (await merged.json()) as any;
    expect(body.checklist).toEqual({ create: true, setup: true });
    expect(body.tourState["getting-started"].index).toBe(2);

    const loaded = await api(app, "GET", "/api/onboarding", { user });
    expect((await loaded.json()) as any).toMatchObject({
      checklist: { create: true, setup: true },
      tourState: { "getting-started": { status: "paused", index: 2 } },
      dismissedAt: null,
    });

    // Dismissing the whole getting-started experience follows the account to
    // another device. Other updates do not clear it.
    const dismissed = await api(app, "PATCH", "/api/onboarding", {
      user,
      body: {
        dismissedAt: 123456789,
        tourState: { "getting-started": { status: "skipped", index: 1, ctx: {}, updatedAt: 20 } },
      },
    });
    expect(dismissed.status).toBe(200);
    const otherDevice = await api(app, "GET", "/api/onboarding", { user });
    expect((await otherDevice.json()) as any).toMatchObject({ dismissedAt: 123456789 });
    await api(app, "PATCH", "/api/onboarding", { user, body: { checklist: { rounds: true } } });
    const stillDismissed = await api(app, "GET", "/api/onboarding", { user });
    expect((await stillDismissed.json()) as any).toMatchObject({ dismissedAt: 123456789 });

    // Restoring clears dismissal and lets tours start again.
    await api(app, "PATCH", "/api/onboarding", { user, body: { dismissedAt: null } });
    const restored = await api(app, "GET", "/api/onboarding", { user });
    expect((await restored.json()) as any).toMatchObject({ dismissedAt: null });
  });
});
