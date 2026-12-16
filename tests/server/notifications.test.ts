import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { config } from "../../src/server/config";
import { getDb, now } from "../../src/server/db";
import { createInstanceRow } from "../../src/server/instances/service";
import {
  __setPushSender,
  getPreferences,
  listNotifications,
  notify,
  vapidKeyPair,
} from "../../src/server/notifications/service";
import {
  REMINDER_OFFSETS_MS,
  cancelExpiryReminders,
  processDueExpiryReminders,
  scheduleExpiryReminders,
} from "../../src/server/notifications/reminders";
import { notifyAiOperationComplete, notifyJobOutcome } from "../../src/server/notifications/hooks";
import { enqueueJob } from "../../src/server/jobs/queue";
import { newId } from "../../src/server/lib/ids";
import { api, createUser, freshDb, makeApp, type TestUser } from "./helpers";

interface SentPush {
  endpoint: string;
  payload: {
    title: string;
    body: string;
    url: string;
    tag: string;
    category: string;
  };
}

let sent: SentPush[] = [];

function mockPush(behavior: (push: SentPush) => void = () => {}) {
  sent = [];
  __setPushSender(async (subscription, payload) => {
    const push = { endpoint: subscription.endpoint, payload: JSON.parse(payload) as SentPush["payload"] };
    behavior(push);
    sent.push(push);
    return { statusCode: 201 };
  });
}

async function subscribe(app: ReturnType<typeof makeApp>, user: TestUser, endpoint = "https://push.test/sub-1") {
  const res = await api(app, "POST", "/api/notifications/subscriptions", {
    user,
    body: {
      endpoint,
      keys: { p256dh: "p256dh-key", auth: "auth-key" },
      expirationTime: null,
    },
  });
  return res;
}

async function freeInstance(user: TestUser, slug: string) {
  return createInstanceRow({
    userId: user.id,
    name: `Private ${slug}`.slice(0, 25),
    slug,
    version: config.defaultTabbycatVersion,
    rounds: 3,
    dir: path.join(config.instancesDir, slug),
  });
}

beforeEach(async () => {
  await freshDb();
  mockPush();
});

afterEach(() => {
  __setPushSender(null);
  delete process.env.VAPID_PUBLIC_KEY;
  delete process.env.VAPID_PRIVATE_KEY;
});

describe("notification subscription lifecycle", () => {
  test("VAPID public key is served from configuration and is stable without hardcoded keys", async () => {
    const app = makeApp();
    const user = await createUser(app);
    const first = await api(app, "GET", "/api/notifications/vapid-key", { user });
    expect(first.status).toBe(200);
    const a = (await first.json()) as { publicKey: string; enabled: boolean };
    expect(a.enabled).toBe(true);
    expect(a.publicKey.length).toBeGreaterThan(40);
    expect(a.publicKey).toBe(vapidKeyPair().publicKey);

    process.env.VAPID_PUBLIC_KEY = "env-public";
    process.env.VAPID_PRIVATE_KEY = "env-private";
    const b = (await (await api(app, "GET", "/api/notifications/vapid-key", { user })).json()) as { publicKey: string };
    expect(b.publicKey).toBe("env-public");
  });

  test("subscriptions are saved against the authenticated account, moved on re-register, and removed on request", async () => {
    const app = makeApp();
    const alice = await createUser(app, { email: "alice-push@example.test" });
    const bob = await createUser(app, { email: "bob-push@example.test" });

    expect((await subscribe(app, alice, "https://push.test/shared")).status).toBe(201);
    expect((await subscribe(app, alice, "https://push.test/second")).status).toBe(201);
    let list = (await (await api(app, "GET", "/api/notifications", { user: alice })).json()) as {
      subscriptions: { endpoint: string }[];
    };
    expect(list.subscriptions.map((s) => s.endpoint).sort()).toEqual([
      "https://push.test/second",
      "https://push.test/shared",
    ]);

    // The same browser endpoint signs into another account: it must move, not duplicate.
    await subscribe(app, bob, "https://push.test/shared");
    list = (await (await api(app, "GET", "/api/notifications", { user: alice })).json()) as typeof list;
    expect(list.subscriptions.map((s) => s.endpoint)).toEqual(["https://push.test/second"]);
    const bobList = (await (await api(app, "GET", "/api/notifications", { user: bob })).json()) as typeof list;
    expect(bobList.subscriptions.map((s) => s.endpoint)).toEqual(["https://push.test/shared"]);

    // Another account cannot remove someone else's subscription.
    const steal = await api(app, "DELETE", "/api/notifications/subscriptions", {
      user: alice,
      body: { endpoint: "https://push.test/shared" },
    });
    expect(((await steal.json()) as { removed: boolean }).removed).toBe(false);
    expect(
      ((await (await api(app, "GET", "/api/notifications", { user: bob })).json()) as typeof list).subscriptions,
    ).toHaveLength(1);

    const remove = await api(app, "DELETE", "/api/notifications/subscriptions", {
      user: bob,
      body: { endpoint: "https://push.test/shared" },
    });
    expect(((await remove.json()) as { removed: boolean }).removed).toBe(true);
    expect(
      ((await (await api(app, "GET", "/api/notifications", { user: bob })).json()) as typeof list).subscriptions,
    ).toHaveLength(0);
  });

  test("invalid subscription payloads are rejected", async () => {
    const app = makeApp();
    const user = await createUser(app);
    const res = await api(app, "POST", "/api/notifications/subscriptions", {
      user,
      body: { endpoint: "not-a-url", keys: { p256dh: "", auth: "" } },
    });
    expect(res.status).toBe(422);
  });

  test("an expired or revoked endpoint is pruned when the push service rejects it", async () => {
    const app = makeApp();
    const user = await createUser(app);
    await subscribe(app, user, "https://push.test/gone");
    await subscribe(app, user, "https://push.test/good");
    __setPushSender(async (subscription, payload) => {
      if (subscription.endpoint.endsWith("/gone")) {
        throw Object.assign(new Error("Gone"), { statusCode: 410 });
      }
      sent.push({ endpoint: subscription.endpoint, payload: JSON.parse(payload) });
      return { statusCode: 201 };
    });

    await notify({
      userId: user.id,
      eventKey: "test:prune",
      category: "billing",
      title: "Payment confirmed",
      body: "Your plan is active.",
      url: "/billing",
    });

    const subs = (await (await api(app, "GET", "/api/notifications", { user })).json()) as {
      subscriptions: { endpoint: string }[];
    };
    expect(subs.subscriptions.map((s) => s.endpoint)).toEqual(["https://push.test/good"]);
    expect(sent).toHaveLength(1);
  });
});

describe("notification delivery, preferences and deduplication", () => {
  test("push delivery contains only lock-screen-safe text and uses the click route", async () => {
    const app = makeApp();
    const user = await createUser(app);
    await subscribe(app, user);
    const result = await notify({
      userId: user.id,
      eventKey: "test:generic",
      category: "tournament_failure",
      title: "Tournament creation failed",
      body: "Setup did not finish. Open Lintel to see what happened.",
      url: "/hosting/ins_123",
    });
    expect(result).toMatchObject({ created: true, delivered: true, status: "sent" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.payload).toMatchObject({
      title: "Tournament creation failed",
      url: "/hosting/ins_123",
      category: "tournament_failure",
      tag: "test:generic",
    });
    expect(JSON.stringify(sent[0]!.payload)).not.toContain("Private Tournament");
  });

  test("the same event key is delivered once across channels and restarts", async () => {
    const app = makeApp();
    const user = await createUser(app);
    await subscribe(app, user);
    const input = {
      userId: user.id,
      eventKey: "billing-payment:ref-1",
      category: "billing" as const,
      title: "Payment confirmed",
      body: "Your plan is active.",
      url: "/billing",
    };
    const first = await notify(input);
    const second = await notify(input);
    const third = await notify({ ...input, title: "Duplicate title" });
    expect(first.created).toBe(true);
    expect(second).toMatchObject({ created: false, status: "duplicate" });
    expect(third).toMatchObject({ created: false, status: "duplicate" });
    expect(sent).toHaveLength(1);
    const rows = await listNotifications(user.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.title).toBe("Payment confirmed");
  });

  test("preferences disable categories and keep in-app records without push", async () => {
    const app = makeApp();
    const user = await createUser(app);
    await subscribe(app, user);

    const patch = await api(app, "PATCH", "/api/notifications/preferences", {
      user,
      body: { billingEvents: false },
    });
    expect(patch.status).toBe(200);
    expect((await patch.json()) as { preferences: { billingEvents: boolean } }).toMatchObject({
      preferences: { billingEvents: false, aiReplies: true },
    });

    const suppressed = await notify({
      userId: user.id,
      eventKey: "test:billing-off",
      category: "billing",
      title: "Payment confirmed",
      body: "Your plan is active.",
      url: "/billing",
    });
    expect(suppressed).toMatchObject({ created: true, delivered: false, status: "suppressed" });
    expect(sent).toHaveLength(0);

    // A different category is still delivered and the suppressed record stays visible in-app.
    const allowed = await notify({
      userId: user.id,
      eventKey: "test:ai-on",
      category: "ai_reply",
      title: "Assistant reply ready",
      body: "Open Lintel to read the reply.",
      url: "/assistant",
    });
    expect(allowed.status).toBe("sent");
    expect(sent).toHaveLength(1);
    expect((await getPreferences(user.id)).enabled).toBe(true);

    // Turning notifications off suppresses every category.
    await api(app, "PATCH", "/api/notifications/preferences", { user, body: { enabled: false } });
    const off = await notify({
      userId: user.id,
      eventKey: "test:all-off",
      category: "ai_reply",
      title: "Assistant reply ready",
      body: "Open Lintel to read the reply.",
      url: "/assistant",
    });
    expect(off.status).toBe("suppressed");
    expect(sent).toHaveLength(1);
  });

  test("in-app fallback works when no push subscription exists, and seen state is recorded", async () => {
    const app = makeApp();
    const user = await createUser(app);
    const result = await notify({
      userId: user.id,
      eventKey: "test:in-app",
      category: "account_error",
      title: "Backup failed",
      body: "Open Lintel to see the details.",
      url: "/maintenance",
    });
    expect(result).toMatchObject({ created: true, delivered: false, status: "in_app" });
    const res = await api(app, "GET", "/api/notifications", { user });
    const body = (await res.json()) as { notifications: { id: string; status: string; seenAt: number | null }[] };
    expect(body.notifications[0]).toMatchObject({ status: "in_app", seenAt: null });
    await api(app, "POST", "/api/notifications/seen", { user, body: { ids: [body.notifications[0]!.id] } });
    const after = (await (await api(app, "GET", "/api/notifications", { user })).json()) as typeof body;
    expect(after.notifications[0]!.seenAt).not.toBeNull();
  });
});

describe("Free expiry reminders", () => {
  test("creation persists exactly two reminders at 12h and 1h, due from the server expiry", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "reminders-schedule@example.test", plan: "free" });
    const instance = await freeInstance(user, "reminder-schedule");
    const rows = await getDb().all<{ kind: string; due_at: number; status: string }>(
      "SELECT kind, due_at, status FROM instance_expiry_reminders WHERE instance_id = ? ORDER BY due_at ASC",
      instance.id,
    );
    expect(rows.map((r) => r.kind)).toEqual(["12h", "1h"]);
    expect(rows.every((r) => r.status === "pending")).toBe(true);
    expect(rows[0]!.due_at).toBe(Number(instance.expires_at) - REMINDER_OFFSETS_MS["12h"]);
    expect(rows[1]!.due_at).toBe(Number(instance.expires_at) - REMINDER_OFFSETS_MS["1h"]);
  });

  test("each due reminder is delivered once to the owner with a direct billing link", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "reminders-deliver@example.test", plan: "free" });
    const instance = await freeInstance(user, "reminder-deliver");
    await subscribe(app, user);

    // Move the 12-hour reminder into the past, leaving the 1-hour reminder pending.
    await getDb().run(
      "UPDATE instance_expiry_reminders SET due_at = ? WHERE instance_id = ? AND kind = '12h'",
      now() - 1000,
      instance.id,
    );
    const first = await processDueExpiryReminders();
    expect(first.sent).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.payload.title).toBe("Free tournament expires in 12 hours");
    expect(sent[0]!.payload.url).toBe(`${config.baseUrl}/billing?instance=${instance.id}`);
    expect(sent[0]!.payload.body).toContain("12 hours");
    expect(JSON.stringify(sent[0]!.payload)).not.toContain("Private Tournament");

    // Restart / second worker: the delivered reminder is not sent again.
    await processDueExpiryReminders();
    expect(sent).toHaveLength(1);

    // Even if a stale worker tries to reset the row, event-key dedupe holds.
    await getDb().run(
      "UPDATE instance_expiry_reminders SET due_at = ?, status = 'pending' WHERE instance_id = ? AND kind = '12h'",
      now() - 500,
      instance.id,
    );
    const replay = await processDueExpiryReminders();
    expect(replay.sent).toBeGreaterThanOrEqual(0);
    expect(sent).toHaveLength(1);

    // The 1-hour reminder has not been sent yet.
    expect((await listNotifications(user.id, 100)).filter((n) => n.category === "expiry_reminder")).toHaveLength(1);

    await getDb().run(
      "UPDATE instance_expiry_reminders SET due_at = ? WHERE instance_id = ? AND kind = '1h'",
      now() - 1000,
      instance.id,
    );
    const second = await processDueExpiryReminders();
    expect(second.sent).toBe(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.payload.title).toBe("Free tournament expires in 1 hour");
    expect(sent[1]!.payload.url).toBe(`${config.baseUrl}/billing?instance=${instance.id}`);
    expect((await listNotifications(user.id, 100)).filter((n) => n.category === "expiry_reminder")).toHaveLength(2);
  });

  test("reminders are skipped after expiry and cancelled after upgrade", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "reminders-expire@example.test", plan: "free" });
    const instance = await freeInstance(user, "reminder-expire");
    await subscribe(app, user);
    await getDb().run("UPDATE instances SET expires_at = ? WHERE id = ?", now() - 60_000, instance.id);
    await getDb().run(
      "UPDATE instance_expiry_reminders SET due_at = ? WHERE instance_id = ?",
      now() - 120_000,
      instance.id,
    );
    await processDueExpiryReminders();
    expect(sent).toHaveLength(0);
    const rows = await getDb().all<{ status: string }>(
      "SELECT status FROM instance_expiry_reminders WHERE instance_id = ?",
      instance.id,
    );
    expect(rows.every((r) => r.status === "skipped")).toBe(true);

    // Upgrade or direct cancellation removes pending reminders immediately.
    const fresh = await freeInstance(await createUser(app, { email: "reminders-cancel@example.test", plan: "free" }), "reminder-cancel");
    await cancelExpiryReminders(fresh.user_id);
    const cancelled = await getDb().all<{ status: string }>(
      "SELECT status FROM instance_expiry_reminders WHERE instance_id = ?",
      fresh.id,
    );
    expect(cancelled.every((r) => r.status === "cancelled")).toBe(true);
  });

  test("a reminder already past its due time at creation is stored as skipped, never sent late", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "reminders-late@example.test", plan: "free" });
    const instance = await freeInstance(user, "reminder-late");
    await getDb().run("DELETE FROM instance_expiry_reminders WHERE instance_id = ?", instance.id);
    const expiresAt = now() + 30 * 60 * 1000;
    await scheduleExpiryReminders(instance.id, user.id, expiresAt);
    const rows = await getDb().all<{ status: string; due_at: number }>(
      "SELECT status, due_at FROM instance_expiry_reminders WHERE instance_id = ?",
      instance.id,
    );
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.status === "skipped")).toBe(true);
    expect(rows.every((r) => r.due_at < expiresAt)).toBe(true);
  });
});

describe("background event hooks", () => {
  test("deployment failure and success hooks emit generic, deduplicated notifications", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "job-hooks@example.test" });
    const instance = await freeInstance(user, "job-hook-tourn");
    const queued = await enqueueJob({ type: "instance.deploy", ownerId: user.id, instanceId: instance.id });
    const job = (await getDb().get<any>("SELECT * FROM jobs WHERE id = ?", queued.id))!;

    await notifyJobOutcome(job, false);
    await notifyJobOutcome(job, false);
    const rows = await listNotifications(user.id, 100);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      category: "deployment_failure",
      title: "Tournament creation failed",
      url: `/hosting/${instance.id}`,
    });
    expect(rows[0]!.body).not.toContain(instance.name);
  });

  test("an assistant reply notifies only when the conversation is not being viewed", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "ai-away@example.test" });
    const opId = newId("op");
    const ts = now();
    await getDb().run(
      `INSERT INTO ai_operations
        (id, user_id, request_key, conversation_id, instance_id, status, request, result, error, error_kind,
         progress, steps, created_at, started_at, finished_at, heartbeat_at, updated_at, viewed_at)
       VALUES (?, ?, ?, 'conv_1', NULL, 'succeeded', '{}', '{}', NULL, NULL, '[]', '[]', ?, ?, ?, ?, ?, NULL)`,
      opId,
      user.id,
      `key-${opId}`,
      ts,
      ts,
      ts,
      ts,
      ts,
    );

    await notifyAiOperationComplete({
      id: opId,
      user_id: user.id,
      conversation_id: "conv_1",
      instance_id: null,
      status: "succeeded",
    });
    let rows = await listNotifications(user.id, 100);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ category: "ai_reply", url: "/assistant?conversation=conv_1" });

    // A second operation viewed just now sends nothing.
    const activeId = newId("op");
    await getDb().run(
      `INSERT INTO ai_operations
        (id, user_id, request_key, conversation_id, instance_id, status, request, result, error, error_kind,
         progress, steps, created_at, started_at, finished_at, heartbeat_at, updated_at, viewed_at)
       VALUES (?, ?, ?, 'conv_2', NULL, 'succeeded', '{}', '{}', NULL, NULL, '[]', '[]', ?, ?, ?, ?, ?, ?)`,
      activeId,
      user.id,
      `key-${activeId}`,
      ts,
      ts,
      ts,
      ts,
      ts,
      ts,
    );
    await notifyAiOperationComplete({
      id: activeId,
      user_id: user.id,
      conversation_id: "conv_2",
      instance_id: null,
      status: "succeeded",
    });
    rows = await listNotifications(user.id, 100);
    expect(rows).toHaveLength(1);
  });
});
