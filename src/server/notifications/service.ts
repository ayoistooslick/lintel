import { createECDH, createHash } from "node:crypto";
import { sendNotification, setVapidDetails } from "web-push";
import { config } from "../config";
import { getDb, now, type DbClient } from "../db";
import { newId } from "../lib/ids";
import { createLogger } from "../lib/logger";

const log = createLogger("notifications");

export type NotificationCategory =
  | "tournament_success"
  | "tournament_failure"
  | "deployment_failure"
  | "account_error"
  | "ai_reply"
  | "expiry_reminder"
  | "billing";

export interface NotificationPreferences {
  enabled: boolean;
  tournamentUpdates: boolean;
  deploymentFailures: boolean;
  aiReplies: boolean;
  expiryReminders: boolean;
  billingEvents: boolean;
  accountErrors: boolean;
}

export interface NotificationPreferencesRow {
  user_id: string;
  enabled: number;
  tournament_updates: number;
  deployment_failures: number;
  ai_replies: number;
  expiry_reminders: number;
  billing_events: number;
  account_errors: number;
  updated_at: number;
}

export interface PushSubscriptionRow {
  id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  expiration_time: number | null;
  user_agent: string;
  failure_count: number;
  last_success_at: number | null;
  last_failure_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface NotificationDeliveryRow {
  id: string;
  user_id: string;
  event_key: string;
  category: string;
  title: string;
  body: string;
  url: string;
  status: string;
  seen_at: number | null;
  created_at: number;
}

function b64url(value: Buffer): string {
  return value.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

let cachedVapid: { publicKey: string; privateKey: string } | null = null;

/**
 * VAPID keys come from the environment. When an operator does not set them,
 * Lintel derives a stable P-256 pair from the master secret, so Web Push still
 * works without baking a secret into the repository or requiring ceremony.
 */
export function vapidKeyPair(): { publicKey: string; privateKey: string } {
  const envPublic = (process.env.VAPID_PUBLIC_KEY ?? process.env.LINTEL_VAPID_PUBLIC_KEY ?? "").trim();
  const envPrivate = (process.env.VAPID_PRIVATE_KEY ?? process.env.LINTEL_VAPID_PRIVATE_KEY ?? "").trim();
  if (envPublic && envPrivate) return { publicKey: envPublic, privateKey: envPrivate };
  if (cachedVapid) return cachedVapid;
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(createHash("sha256").update(`${config.secretKey}|web-push-vapid`).digest());
  cachedVapid = {
    publicKey: b64url(ecdh.getPublicKey()),
    privateKey: b64url(ecdh.getPrivateKey()),
  };
  return cachedVapid;
}

export function vapidSubject(): string {
  const configured = (process.env.VAPID_SUBJECT ?? process.env.LINTEL_VAPID_SUBJECT ?? "").trim();
  if (configured) return configured;
  return config.baseUrl.startsWith("https://") ? config.baseUrl : "mailto:notifications@lintel.local";
}

export function pushConfigured(): boolean {
  const keys = vapidKeyPair();
  return Boolean(keys.publicKey && keys.privateKey);
}

/** Replaceable for tests so no real push network request is ever sent. */
type PushSender = (subscription: { endpoint: string; keys: { p256dh: string; auth: string } }, payload: string, options: Record<string, unknown>) => Promise<unknown>;
let pushSender: PushSender = async (subscription, payload, options) => {
  const keys = vapidKeyPair();
  setVapidDetails(vapidSubject(), keys.publicKey, keys.privateKey);
  return sendNotification(subscription, payload, options);
};

export function __setPushSender(sender: PushSender | null): void {
  pushSender = sender ?? (async (subscription, payload, options) => {
    const keys = vapidKeyPair();
    setVapidDetails(vapidSubject(), keys.publicKey, keys.privateKey);
    return sendNotification(subscription, payload, options);
  });
}

export async function getPreferences(userId: string): Promise<NotificationPreferences> {
  const row = await getDb().get<NotificationPreferencesRow>(
    "SELECT * FROM notification_preferences WHERE user_id = ?",
    userId,
  );
  return {
    enabled: row ? Boolean(row.enabled) : true,
    tournamentUpdates: row ? Boolean(row.tournament_updates) : true,
    deploymentFailures: row ? Boolean(row.deployment_failures) : true,
    aiReplies: row ? Boolean(row.ai_replies) : true,
    expiryReminders: row ? Boolean(row.expiry_reminders) : true,
    billingEvents: row ? Boolean(row.billing_events) : true,
    accountErrors: row ? Boolean(row.account_errors) : true,
  };
}

export async function updatePreferences(userId: string, patch: Partial<NotificationPreferences>): Promise<NotificationPreferences> {
  const current = await getPreferences(userId);
  const next = { ...current, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
  await getDb().run(
    `INSERT INTO notification_preferences
       (user_id, enabled, tournament_updates, deployment_failures, ai_replies, expiry_reminders, billing_events, account_errors, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET
       enabled = excluded.enabled, tournament_updates = excluded.tournament_updates,
       deployment_failures = excluded.deployment_failures, ai_replies = excluded.ai_replies,
       expiry_reminders = excluded.expiry_reminders, billing_events = excluded.billing_events,
       account_errors = excluded.account_errors, updated_at = excluded.updated_at`,
    userId,
    next.enabled ? 1 : 0,
    next.tournamentUpdates ? 1 : 0,
    next.deploymentFailures ? 1 : 0,
    next.aiReplies ? 1 : 0,
    next.expiryReminders ? 1 : 0,
    next.billingEvents ? 1 : 0,
    next.accountErrors ? 1 : 0,
    now(),
  );
  return next;
}

function categoryEnabled(prefs: NotificationPreferences, category: NotificationCategory): boolean {
  if (!prefs.enabled) return false;
  switch (category) {
    case "tournament_success":
      return prefs.tournamentUpdates;
    case "tournament_failure":
      return prefs.tournamentUpdates;
    case "deployment_failure":
      return prefs.deploymentFailures;
    case "account_error":
      return prefs.accountErrors;
    case "ai_reply":
      return prefs.aiReplies;
    case "expiry_reminder":
      return prefs.expiryReminders;
    case "billing":
      return prefs.billingEvents;
  }
}

export async function savePushSubscription(
  userId: string,
  input: { endpoint: string; p256dh: string; auth: string; expirationTime?: number | null; userAgent?: string },
): Promise<PushSubscriptionRow> {
  const ts = now();
  // An endpoint identifies one browser installation. Re-registering it for an
  // account moves it, so a shared browser no longer receives the old account's
  // notifications.
  const existing = await getDb().get<PushSubscriptionRow>(
    "SELECT * FROM push_subscriptions WHERE endpoint = ?",
    input.endpoint,
  );
  const id = existing?.id ?? newId("push");
  await getDb().run(
    `INSERT INTO push_subscriptions
       (id, user_id, endpoint, p256dh, auth, expiration_time, user_agent, failure_count, last_success_at, last_failure_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?, ?)
     ON CONFLICT (endpoint) DO UPDATE SET
       user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth,
       expiration_time = excluded.expiration_time, user_agent = excluded.user_agent,
       failure_count = 0, updated_at = excluded.updated_at`,
    id,
    userId,
    input.endpoint,
    input.p256dh,
    input.auth,
    input.expirationTime ?? null,
    (input.userAgent ?? "").slice(0, 300),
    ts,
    ts,
  );
  return (await getDb().get<PushSubscriptionRow>("SELECT * FROM push_subscriptions WHERE endpoint = ?", input.endpoint))!;
}

export async function removePushSubscription(userId: string, endpoint: string): Promise<boolean> {
  const changed = await getDb().run(
    "DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?",
    userId,
    endpoint,
  );
  return changed > 0;
}

export async function listPushSubscriptions(userId: string): Promise<PushSubscriptionRow[]> {
  return getDb().all<PushSubscriptionRow>("SELECT * FROM push_subscriptions WHERE user_id = ? ORDER BY updated_at DESC", userId);
}

/** Remove stale subscriptions after a permanent provider rejection. */
async function deleteSubscription(id: string, reason: string): Promise<void> {
  await getDb().run("DELETE FROM push_subscriptions WHERE id = ?", id);
  log.info("removed expired push subscription", { subscriptionId: id, reason });
}

async function sendPushToUser(
  userId: string,
  payload: { title: string; body: string; url: string; tag: string; category: string },
): Promise<{ attempted: number; sent: number }> {
  const subscriptions = await listPushSubscriptions(userId);
  if (subscriptions.length === 0 || !pushConfigured()) return { attempted: 0, sent: 0 };
  let sent = 0;
  for (const subscription of subscriptions) {
    if (subscription.expiration_time && Number(subscription.expiration_time) <= Date.now()) {
      await deleteSubscription(subscription.id, "expired");
      continue;
    }
    try {
      await pushSender(
        { endpoint: subscription.endpoint, keys: { p256dh: subscription.p256dh, auth: subscription.auth } },
        JSON.stringify({
          title: payload.title,
          body: payload.body,
          url: payload.url,
          tag: payload.tag,
          category: payload.category,
        }),
        {
          TTL: payload.category === "expiry_reminder" ? 12 * 60 * 60 : 60 * 60,
          urgency: payload.category === "expiry_reminder" ? "high" : "normal",
          topic: payload.tag.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || undefined,
        },
      );
      sent += 1;
      await getDb().run(
        "UPDATE push_subscriptions SET failure_count = 0, last_success_at = ?, updated_at = ? WHERE id = ?",
        now(),
        now(),
        subscription.id,
      );
    } catch (err) {
      const statusCode = Number((err as { statusCode?: number; status?: number } | null)?.statusCode ?? (err as { status?: number } | null)?.status ?? 0);
      if (statusCode === 404 || statusCode === 410 || statusCode === 403) {
        await deleteSubscription(subscription.id, `HTTP ${statusCode}`);
        continue;
      }
      const failures = Number(subscription.failure_count ?? 0) + 1;
      await getDb().run(
        "UPDATE push_subscriptions SET failure_count = ?, last_failure_at = ?, updated_at = ? WHERE id = ?",
        failures,
        now(),
        now(),
        subscription.id,
      );
      if (failures >= 8) await deleteSubscription(subscription.id, "repeated delivery failures");
      log.warn("push delivery failed", {
        subscriptionId: subscription.id,
        statusCode: statusCode || null,
        failures,
        message: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200),
      });
    }
  }
  return { attempted: subscriptions.length, sent };
}

/**
 * Record and deliver one event exactly once per account.
 *
 * The delivery row is inserted before any push is attempted; a duplicate event
 * key returns immediately, so webhook retries, scheduler restarts and multiple
 * channels cannot notify twice.
 */
export async function notify(input: {
  userId: string;
  eventKey: string;
  category: NotificationCategory;
  title: string;
  body: string;
  url: string;
  tx?: DbClient;
}): Promise<{ created: boolean; delivered: boolean; status: string; id?: string }> {
  const db = input.tx ?? getDb();
  const prefs = await getPreferences(input.userId);
  const allowed = categoryEnabled(prefs, input.category);
  const id = newId("ntf");
  const ts = now();
  const inserted = await db.get<{ id: string }>(
    `INSERT INTO notification_deliveries
       (id, user_id, event_key, category, title, body, url, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'in_app', ?)
     ON CONFLICT (user_id, event_key) DO NOTHING
     RETURNING id`,
    id,
    input.userId,
    input.eventKey,
    input.category,
    input.title,
    input.body,
    input.url,
    ts,
  );
  if (!inserted) return { created: false, delivered: false, status: "duplicate" };
  if (!allowed) {
    await db.run("UPDATE notification_deliveries SET status = 'suppressed' WHERE id = ?", id);
    return { created: true, delivered: false, status: "suppressed", id };
  }
  let sent = 0;
  try {
    const outcome = await sendPushToUser(input.userId, {
      title: input.title,
      body: input.body,
      url: input.url,
      tag: input.eventKey,
      category: input.category,
    });
    sent = outcome.sent;
  } catch (err) {
    log.warn("notification dispatch failed; in-app delivery remains", {
      category: input.category,
      message: err instanceof Error ? err.message.slice(0, 200) : String(err),
    });
  }
  const status = sent > 0 ? "sent" : "in_app";
  await db.run("UPDATE notification_deliveries SET status = ? WHERE id = ?", status, id);
  return { created: true, delivered: sent > 0, status, id };
}

export async function listNotifications(userId: string, limit = 30): Promise<NotificationDeliveryRow[]> {
  return getDb().all<NotificationDeliveryRow>(
    "SELECT * FROM notification_deliveries WHERE user_id = ? ORDER BY created_at DESC LIMIT ?",
    userId,
    Math.min(Math.max(1, limit), 100),
  );
}

export async function markNotificationsSeen(userId: string, ids?: string[]): Promise<void> {
  const ts = now();
  if (ids && ids.length > 0) {
    for (const id of ids.slice(0, 100)) {
      await getDb().run("UPDATE notification_deliveries SET seen_at = COALESCE(seen_at, ?) WHERE id = ? AND user_id = ?", ts, id, userId);
    }
    return;
  }
  await getDb().run("UPDATE notification_deliveries SET seen_at = COALESCE(seen_at, ?) WHERE user_id = ?", ts, userId);
}

export function toPreferencesDto(prefs: NotificationPreferences) {
  return { ...prefs };
}
