import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { config } from "../../src/server/config";
import { getDb } from "../../src/server/db";
import { createInstanceRow, updateInstance } from "../../src/server/instances/service";
import { enqueueJob } from "../../src/server/jobs/queue";
import { getObjectStore, resetObjectStore } from "../../src/server/storage";
import { api, createUser, freshDb, makeApp } from "./helpers";

const PASSWORD = "hunter2hunter2";
const realFetch = globalThis.fetch;
let originalSecret = "";

async function seedDeletedInstance(userId: string, slug: string) {
  const instance = await createInstanceRow({
    userId,
    name: "Deleted Cup",
    slug,
    version: config.defaultTabbycatVersion,
    rounds: 3,
    dir: path.join(config.instancesDir, slug),
  });
  await updateInstance(instance.id, { status: "deleted", deleted_at: Date.now(), pid: null });
  return instance;
}

async function seedStoredFiles(userId: string, instanceId: string, tag: string) {
  const store = getObjectStore();
  const uploadKey = `uploads/${instanceId}/${tag}-teams.csv`;
  const backupKey = `backups/${instanceId}/${tag}.tar.gz`;
  await store.put(uploadKey, new TextEncoder().encode("reference,institution\nA,B\n"), "text/csv");
  await store.put(backupKey, new TextEncoder().encode("archive-bytes"), "application/gzip");
  const ts = Date.now();
  await getDb().run(
    `INSERT INTO uploads (id, user_id, instance_id, filename, path, kind, size_bytes, created_at, sha256, storage_key, storage_driver)
     VALUES (?, ?, ?, 'teams.csv', '', 'teams', 12, ?, 'abc', ?, 'local')`,
    `upl_${tag}`,
    userId,
    instanceId,
    ts,
    uploadKey,
  );
  await getDb().run(
    `INSERT INTO backups (id, instance_id, user_id, label, kind, status, size_bytes, verified, created_at, storage_key, storage_driver, sha256)
     VALUES (?, ?, ?, '', 'manual', 'available', 13, 1, ?, ?, 'local', 'def')`,
    `bkp_${tag}`,
    instanceId,
    userId,
    ts,
    backupKey,
  );
  return { uploadKey, backupKey };
}

beforeEach(async () => {
  await freshDb();
  originalSecret = config.paystackSecretKey;
  config.paystackSecretKey = "";
  resetObjectStore();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  config.paystackSecretKey = originalSecret;
  resetObjectStore();
});

describe("account deletion", () => {
  test("requires an authenticated account", async () => {
    const res = await createApp().request("/api/account", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: PASSWORD, confirm: "nobody@example.test" }),
    });
    expect(res.status).toBe(401);
  });

  test("rejects a wrong password or email confirmation and keeps the account", async () => {
    const app = makeApp();
    const owner = await createUser(app, { email: "delete-guard@example.test" });

    const wrongPassword = await api(app, "DELETE", "/api/account", {
      user: owner,
      body: { password: "not-the-password", confirm: owner.email },
    });
    expect(wrongPassword.status).toBe(422);
    expect(((await wrongPassword.json()) as { error: { message: string } }).error.message).toContain(
      "Current password is incorrect",
    );

    const wrongEmail = await api(app, "DELETE", "/api/account", {
      user: owner,
      body: { password: PASSWORD, confirm: "somebody-else@example.test" },
    });
    expect(wrongEmail.status).toBe(422);
    expect(((await wrongEmail.json()) as { error: { message: string } }).error.message).toContain(
      "account email",
    );

    const remaining = await getDb().query("SELECT id FROM users WHERE id = ?").get(owner.id);
    expect(remaining).toBeTruthy();
    const me = await api(app, "GET", "/api/auth/me", { user: owner });
    expect(me.status).toBe(200);
  });

  test("blocks deletion while a live tournament or queued job exists", async () => {
    const app = makeApp();
    const owner = await createUser(app, { email: "delete-live@example.test" });
    await getDb().run("UPDATE users SET role = 'user' WHERE id = ?", owner.id);
    const instance = await createInstanceRow({
      userId: owner.id,
      name: "Live Cup",
      slug: "live-cup",
      version: config.defaultTabbycatVersion,
      rounds: 3,
      dir: path.join(config.instancesDir, "live-cup"),
    });

    const blocked = await api(app, "DELETE", "/api/account", {
      user: owner,
      body: { password: PASSWORD, confirm: owner.email },
    });
    expect(blocked.status).toBe(409);
    expect(((await blocked.json()) as { error: { message: string } }).error.message).toContain("live-cup");
    expect(await getDb().query("SELECT id FROM users WHERE id = ?").get(owner.id)).toBeTruthy();

    await updateInstance(instance.id, { status: "deleted", deleted_at: Date.now(), pid: null });
    const job = await enqueueJob({
      type: "instance.delete",
      ownerId: owner.id,
      instanceId: instance.id,
      priority: 10,
      idempotencyKey: `delete:${instance.id}`,
    });
    const blockedByJob = await api(app, "DELETE", "/api/account", {
      user: owner,
      body: { password: PASSWORD, confirm: owner.email },
    });
    expect(blockedByJob.status).toBe(409);
    expect(((await blockedByJob.json()) as { error: { message: string } }).error.message).toContain(
      "current operations",
    );
    await getDb().run("DELETE FROM jobs WHERE id = ?", job.id);
  });

  test("deletes only the caller's data, removes stored objects and retains payments without an account link", async () => {
    const app = makeApp();
    const owner = await createUser(app, { email: "delete-owner@example.test" });
    const other = await createUser(app, { email: "delete-other@example.test" });
    const db = getDb();
    await db.run("UPDATE users SET role = 'user' WHERE id = ?", owner.id);

    const instance = await seedDeletedInstance(owner.id, "owner-deleted");
    const otherInstance = await seedDeletedInstance(other.id, "other-deleted");
    const ownerFiles = await seedStoredFiles(owner.id, instance.id, "owner");
    const otherFiles = await seedStoredFiles(other.id, otherInstance.id, "other");
    const store = getObjectStore();

    const ts = Date.now();
    await db.run(
      "INSERT INTO ai_usage (user_id, local_day, used, updated_at) VALUES (?, '2026-12-20', 4, ?)",
      owner.id,
      ts,
    );
    await db.run(
      "INSERT INTO ai_usage (user_id, local_day, used, updated_at) VALUES (?, '2026-12-20', 7, ?)",
      other.id,
      ts,
    );
    await db.run(
      `INSERT INTO notification_preferences (user_id, enabled, tournament_updates, deployment_failures, ai_replies, expiry_reminders, billing_events, account_errors, updated_at)
       VALUES (?, 1, 1, 1, 1, 1, 1, 1, ?)`,
      owner.id,
      ts,
    );
    await db.run(
      `INSERT INTO billing_payments (id, user_id, paystack_reference, amount_minor, currency, status, paid_at, created_at)
       VALUES ('pay_owner', ?, 'ref-owner', 1500000, 'NGN', 'success', ?, ?),
              ('pay_other', ?, 'ref-other', 500000, 'NGN', 'success', ?, ?)`,
      owner.id,
      ts,
      ts,
      other.id,
      ts,
      ts,
    );
    await db.run(
      "INSERT INTO audit_events (ts, actor_id, actor_email, action, target_type, target_id, ip, meta) VALUES (?, ?, ?, 'auth.login', 'user', ?, '', '{}')",
      ts,
      owner.id,
      owner.email,
      owner.id,
    );
    await db.run(
      "INSERT INTO audit_events (ts, actor_id, actor_email, action, target_type, target_id, ip, meta) VALUES (?, ?, ?, 'auth.login', 'user', ?, '', '{}')",
      ts,
      other.id,
      other.email,
      other.id,
    );
    await db.run(
      "INSERT INTO billing_webhook_events (id, event_type, paystack_reference, processed_at, payload) VALUES ('evt_owner', 'charge.success', 'ref-owner', ?, ?)",
      ts,
      JSON.stringify({ data: { customer: { email: owner.email } } }),
    );
    await db.run(
      "INSERT INTO billing_webhook_events (id, event_type, paystack_reference, processed_at, payload) VALUES ('evt_other', 'charge.success', 'ref-other', ?, ?)",
      ts,
      JSON.stringify({ data: { customer: { email: other.email } } }),
    );
    const ownerJob = await enqueueJob({
      type: "instance.delete",
      ownerId: owner.id,
      instanceId: instance.id,
      idempotencyKey: `owner-delete:${instance.id}`,
    });
    // A completed job does not block deletion and must be removed with the account.
    await db.run("UPDATE jobs SET status = 'succeeded', finished_at = ? WHERE id = ?", ts, ownerJob.id);

    const res = await api(app, "DELETE", "/api/account", {
      user: owner,
      body: { password: PASSWORD, confirm: owner.email.toUpperCase() },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
    const body = (await res.json()) as { deleted: boolean; retained: { payments: number } };
    expect(body.deleted).toBe(true);
    expect(body.retained.payments).toBe(1);

    expect(await db.query("SELECT id FROM users WHERE id = ?").get(owner.id)).toBeNull();
    expect(await db.query("SELECT id FROM users WHERE id = ?").get(other.id)).toBeTruthy();
    expect(await db.query("SELECT id FROM sessions WHERE user_id = ?").get(owner.id)).toBeNull();
    expect(await db.query("SELECT id FROM instances WHERE user_id = ?").get(owner.id)).toBeNull();
    expect(await db.query("SELECT id FROM uploads WHERE user_id = ?").get(owner.id)).toBeNull();
    expect(await db.query("SELECT id FROM backups WHERE user_id = ?").get(owner.id)).toBeNull();
    expect(await db.query("SELECT user_id FROM ai_usage WHERE user_id = ?").get(owner.id)).toBeNull();
    expect(await db.query("SELECT user_id FROM notification_preferences WHERE user_id = ?").get(owner.id)).toBeNull();
    expect(await db.query("SELECT id FROM jobs WHERE owner_id = ?").get(owner.id)).toBeNull();
    expect(await db.query("SELECT id FROM billing_webhook_events WHERE id = 'evt_owner'").get()).toBeNull();

    // Another account's data and stored files are untouched.
    expect(await db.query("SELECT id FROM instances WHERE user_id = ?").get(other.id)).toBeTruthy();
    expect(await db.query("SELECT id FROM uploads WHERE user_id = ?").get(other.id)).toBeTruthy();
    expect(await db.query("SELECT id FROM jobs WHERE owner_id = ?").get(owner.id)).toBeNull();
    expect(await db.query("SELECT id FROM billing_webhook_events WHERE id = 'evt_other'").get()).toBeTruthy();
    const otherPayment = await db.query("SELECT user_id FROM billing_payments WHERE id = 'pay_other'").get() as
      | { user_id: string }
      | undefined;
    expect(otherPayment?.user_id).toBe(other.id);
    expect(await store.exists(otherFiles.uploadKey)).toBe(true);
    expect(await store.exists(otherFiles.backupKey)).toBe(true);

    // Stored files for the deleted account are gone.
    expect(await store.exists(ownerFiles.uploadKey)).toBe(false);
    expect(await store.exists(ownerFiles.backupKey)).toBe(false);

    // The payment record is kept for accounting, with no link to the account.
    const payment = await db.query("SELECT user_id, amount_minor, currency FROM billing_payments WHERE id = 'pay_owner'").get() as
      | { user_id: string | null; amount_minor: number; currency: string }
      | undefined;
    expect(payment).toEqual({ user_id: null, amount_minor: 1500000, currency: "NGN" });

    // Security audit rows are anonymized, not erased.
    const audit = await db.query("SELECT actor_id, actor_email FROM audit_events WHERE action = 'auth.login' AND actor_email = ''").all() as {
      actor_id: string | null;
      actor_email: string;
    }[];
    expect(audit.length).toBeGreaterThanOrEqual(1);
    expect(audit.every((row) => row.actor_id === null)).toBe(true);
    const otherAudit = await db.query("SELECT actor_email FROM audit_events WHERE actor_id = ?").get(other.id) as
      | { actor_email: string }
      | undefined;
    expect(otherAudit?.actor_email).toBe(other.email);
  });

  test("stops an active Paystack subscription before deletion and aborts when Paystack refuses", async () => {
    const app = makeApp();
    const owner = await createUser(app, { email: "delete-paid@example.test" });
    const db = getDb();
    await db.run("UPDATE users SET role = 'user' WHERE id = ?", owner.id);
    const ts = Date.now();
    await db.run(
      `INSERT INTO billing_subscriptions
         (id, user_id, currency, amount_minor, status, paystack_customer_code, paystack_subscription_code,
          paystack_email_token, current_period_start, current_period_end, source, created_at, updated_at)
       VALUES ('sub_paid', ?, 'NGN', 1500000, 'active', 'CUS_x', 'SUB_x', 'EMAIL_x', ?, ?, 'paid', ?, ?)`,
      owner.id,
      ts,
      ts + 30 * 86400000,
      ts,
      ts,
    );
    config.paystackSecretKey = "sk_test_delete_account";
    const calls: { url: string; method: string }[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: init?.method ?? "GET" });
      if (url.endsWith("/subscription/disable")) {
        return new Response(JSON.stringify({ status: false, message: "Provider unavailable" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected provider request: ${url}`);
    }) as typeof fetch;

    const failed = await api(app, "DELETE", "/api/account", {
      user: owner,
      body: { password: PASSWORD, confirm: owner.email },
    });
    expect(failed.status).toBe(502);
    expect(calls.some((call) => call.url.endsWith("/subscription/disable"))).toBe(true);
    expect(calls.some((call) => call.url.endsWith("/customer/authorization/deactivate"))).toBe(false);
    expect(await db.query("SELECT id FROM users WHERE id = ?").get(owner.id)).toBeTruthy();
    expect(await db.query("SELECT id FROM billing_subscriptions WHERE id = 'sub_paid'").get()).toBeTruthy();

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: init?.method ?? "GET" });
      if (url.endsWith("/subscription/disable")) {
        return new Response(JSON.stringify({ status: true, message: "disabled" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected provider request: ${url}`);
    }) as typeof fetch;

    const deleted = await api(app, "DELETE", "/api/account", {
      user: owner,
      body: { password: PASSWORD, confirm: owner.email },
    });
    expect(deleted.status).toBe(200);
    expect(await db.query("SELECT id FROM users WHERE id = ?").get(owner.id)).toBeNull();
    const disableCall = calls.filter((call) => call.url.endsWith("/subscription/disable"));
    expect(disableCall.length).toBeGreaterThanOrEqual(2);
  });

  test("the last active administrator cannot delete their own account", async () => {
    const app = makeApp();
    const admin = await createUser(app, { email: "delete-admin@example.test", role: "admin" });
    const res = await api(app, "DELETE", "/api/account", {
      user: admin,
      body: { password: PASSWORD, confirm: admin.email },
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain("last active administrator");
    expect(await getDb().query("SELECT id FROM users WHERE id = ?").get(admin.id)).toBeTruthy();
  });
});

function createApp() {
  return makeApp();
}
