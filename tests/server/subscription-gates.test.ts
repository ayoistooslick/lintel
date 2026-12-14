import { beforeEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { api, createUser, freshDb, makeApp, activateSubscription } from "./helpers";
import { config } from "../../src/server/config";
import { createInstanceRow, getInstance, updateInstance } from "../../src/server/instances/service";
import { getDb } from "../../src/server/db";

async function deployedInstance(userId: string, slug: string) {
  const instance = await createInstanceRow({
    userId,
    name: "Gate Test",
    slug,
    version: config.defaultTabbycatVersion,
    rounds: 3,
    dir: path.join(config.instancesDir, slug),
  });
  await updateInstance(instance.id, { status: "running", pid: 12345, health_status: "healthy" });
  return (await getInstance(instance.id))!;
}

async function setSubscription(
  userId: string,
  status: string,
  opts: { periodEnd?: number; graceUntil?: number | null } = {},
) {
  const ts = Date.now();
  await getDb().run(
    `INSERT INTO billing_subscriptions
       (id, user_id, currency, amount_minor, status, current_period_start, current_period_end, grace_until, created_at, updated_at)
     VALUES (?, ?, 'NGN', 1500000, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET
       status = excluded.status,
       current_period_start = excluded.current_period_start,
       current_period_end = excluded.current_period_end,
       grace_until = excluded.grace_until,
       updated_at = excluded.updated_at`,
    `sub_${userId}`,
    userId,
    status,
    ts - 10 * 86_400_000,
    opts.periodEnd ?? ts + 20 * 86_400_000,
    opts.graceUntil ?? null,
    ts,
    ts,
  );
}

async function refundRefusal(res: Response) {
  const body = (await res.json()) as {
    error: { code: string; message: string; details?: Record<string, unknown> };
  };
  return body.error;
}

describe("subscription gates", () => {
  beforeEach(async () => await freshDb());

  test("an unpaid account cannot create a tournament and is told which feature", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "unpaid-create@example.test" });

    const res = await api(app, "POST", "/api/instances", {
      user,
      body: { name: "Blocked Cup", rounds: 3 },
    });
    expect(res.status).toBe(403);
    const error = await refundRefusal(res);
    expect(error.code).toBe("subscription_required");
    expect(error.details?.feature).toBe("tournament.create");
    expect(error.details?.subscriptionStatus).toBe("unpaid");
    expect(error.message).toContain("subscription");

    const rows = await getDb().query("SELECT id FROM instances WHERE user_id = ?").all(user.id);
    expect(rows).toHaveLength(0);
  });

  test("unpaid accounts are refused on every paid route, with its feature name", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "unpaid-actions@example.test" });
    const instance = await deployedInstance(user.id, "unpaid-actions");

    const cases: { method: string; path: string; body?: unknown; feature: string }[] = [
      { method: "PATCH", path: `/api/instances/${instance.id}`, body: { isPublic: true }, feature: "tournament.settings" },
      { method: "POST", path: `/api/instances/${instance.id}/actions`, body: { action: "stop" }, feature: "tournament.operate" },
      { method: "POST", path: `/api/instances/${instance.id}/tabbycat-session`, feature: "tournament.signin" },
      { method: "POST", path: `/api/instances/${instance.id}/setup/requests`, body: { kind: "configure", changes: [] }, feature: "tournament.setup" },
      { method: "POST", path: `/api/instances/${instance.id}/motions`, body: { reference: "THW x", text: "text" }, feature: "tournament.content" },
      { method: "POST", path: `/api/instances/${instance.id}/backups`, feature: "maintenance.backup" },
      { method: "POST", path: `/api/instances/${instance.id}/update`, body: { targetVersion: "v9.9", confirm: instance.slug }, feature: "maintenance.update" },
      { method: "DELETE", path: `/api/instances/${instance.id}`, body: { confirm: instance.slug }, feature: "tournament.delete" },
    ];

    for (const item of cases) {
      const res = await api(app, item.method, item.path, { user, body: item.body });
      expect(res.status).toBe(403);
      const error = await refundRefusal(res);
      expect(error.code).toBe("subscription_required");
      expect(error.details?.feature).toBe(item.feature);
    }
  });

  test("an active subscriber performs the same operations", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "active@example.test" });
    const instance = await deployedInstance(user.id, "active-tourn");
    await activateSubscription(user, "NGN");

    const patch = await api(app, "PATCH", `/api/instances/${instance.id}`, {
      user,
      body: { isPublic: true },
    });
    expect(patch.status).toBe(200);
    const stored = await getInstance(instance.id);
    expect(stored?.is_public).toBe(1);

    const action = await api(app, "POST", `/api/instances/${instance.id}/actions`, {
      user,
      body: { action: "stop" },
    });
    expect(action.status).toBe(201);
  });

  test("past due stays usable inside the grace period and is refused after it", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "past-due@example.test" });
    const instance = await deployedInstance(user.id, "past-due-tourn");

    await setSubscription(user.id, "past_due", {
      periodEnd: Date.now() - 86_400_000,
      graceUntil: Date.now() + 2 * 86_400_000,
    });
    const inside = await api(app, "POST", `/api/instances/${instance.id}/actions`, {
      user,
      body: { action: "stop" },
    });
    expect(inside.status).toBe(201);

    await setSubscription(user.id, "past_due", {
      periodEnd: Date.now() - 5 * 86_400_000,
      graceUntil: Date.now() - 86_400_000,
    });
    const outside = await api(app, "POST", `/api/instances/${instance.id}/actions`, {
      user,
      body: { action: "start" },
    });
    expect(outside.status).toBe(403);
    const error = await refundRefusal(outside);
    expect(error.details?.subscriptionStatus).toBe("past_due");
    expect(String(error.message)).toContain("grace period");
  });

  test("cancelled keeps access until the paid period ends, then stops", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "cancelled@example.test" });
    const instance = await deployedInstance(user.id, "cancelled-tourn");

    await setSubscription(user.id, "cancelled", { periodEnd: Date.now() + 5 * 86_400_000 });
    const inside = await api(app, "POST", `/api/instances/${instance.id}/actions`, {
      user,
      body: { action: "stop" },
    });
    expect(inside.status).toBe(201);

    await setSubscription(user.id, "cancelled", { periodEnd: Date.now() - 86_400_000 });
    const outside = await api(app, "POST", `/api/instances/${instance.id}/actions`, {
      user,
      body: { action: "start" },
    });
    expect(outside.status).toBe(403);
    const access = await api(app, "GET", "/api/billing/access", { user });
    const body = (await access.json()) as { status: string; active: boolean };
    expect(body.active).toBe(false);
    expect(body.status).toBe("expired");
  });

  test("account, billing, reads and recovery stay open without a subscription", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "expired-open@example.test" });
    const instance = await deployedInstance(user.id, "expired-open");

    await setSubscription(user.id, "expired", { periodEnd: Date.now() - 86_400_000 });

    for (const path of [
      "/api/auth/me",
      "/api/billing/access",
      "/api/billing",
      "/api/instances",
      `/api/instances/${instance.id}`,
      `/api/instances/${instance.id}/backups`,
      `/api/instances/${instance.id}/diagnostics`,
    ]) {
      const res = await api(app, "GET", path, { user });
      expect(res.status).toBe(200);
    }

    // Recovery: an owner locked out of their tournament can still rotate its
    // administrator password. It reaches the instance, not the paywall.
    const reset = await api(app, "POST", `/api/instances/${instance.id}/reset-admin-password`, { user });
    expect(reset.status).not.toBe(403);
  });

  test("the access endpoint reports the price, state and plan availability", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "access-shape@example.test" });

    const unpaid = await api(app, "GET", "/api/billing/access", { user });
    expect(unpaid.status).toBe(200);
    const before = (await unpaid.json()) as any;
    expect(before.status).toBe("unpaid");
    expect(before.active).toBe(false);
    expect(before.plan.label).toBe("₦15,000");
    expect(before.plan.currency).toBe("NGN");
    expect(before.plan.amountMinor).toBe(1500000);
    // No Paystack plan code exists without a provider key, so it is not offered.
    expect(before.plan.available).toBe(false);

    await activateSubscription(user, "NGN");
    const paid = await api(app, "GET", "/api/billing/access", { user });
    const after = (await paid.json()) as any;
    expect(after.active).toBe(true);
    expect(after.status).toBe("active");
  });
});
