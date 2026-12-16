import type { Hono } from "hono";
import { z } from "zod";
import { currentUser } from "../lib/guards";
import type { AppEnv } from "../http/app";
import { rateLimit } from "../lib/ratelimit";
import { clientIp } from "../http/app";
import {
  getPreferences,
  listNotifications,
  listPushSubscriptions,
  markNotificationsSeen,
  pushConfigured,
  removePushSubscription,
  savePushSubscription,
  updatePreferences,
  vapidKeyPair,
} from "./service";

const subscriptionSchema = z.object({
  endpoint: z.string().url().max(2000),
  keys: z.object({
    p256dh: z.string().min(1).max(500),
    auth: z.string().min(1).max(500),
  }),
  expirationTime: z.number().nullable().optional(),
});

const preferencesSchema = z.object({
  enabled: z.boolean().optional(),
  tournamentUpdates: z.boolean().optional(),
  deploymentFailures: z.boolean().optional(),
  aiReplies: z.boolean().optional(),
  expiryReminders: z.boolean().optional(),
  billingEvents: z.boolean().optional(),
  accountErrors: z.boolean().optional(),
});

export function registerNotificationRoutes(app: Hono<AppEnv>) {
  app.get("/api/notifications/vapid-key", (c) => {
    const keys = vapidKeyPair();
    return c.json({ publicKey: keys.publicKey, enabled: pushConfigured() });
  });

  app.get("/api/notifications", async (c) => {
    const user = currentUser(c);
    const prefs = await getPreferences(user.id);
    const deliveries = await listNotifications(user.id);
    const subscriptions = await listPushSubscriptions(user.id);
    return c.json({
      preferences: prefs,
      subscriptions: subscriptions.map((s) => ({ id: s.id, endpoint: s.endpoint, createdAt: s.created_at, lastSuccessAt: s.last_success_at })),
      notifications: deliveries.map((d) => ({
        id: d.id,
        eventKey: d.event_key,
        category: d.category,
        title: d.title,
        body: d.body,
        url: d.url,
        status: d.status,
        seenAt: d.seen_at,
        createdAt: d.created_at,
      })),
      pushEnabled: pushConfigured(),
    });
  });

  app.post("/api/notifications/subscriptions", async (c) => {
    const user = currentUser(c);
    const rl = rateLimit(`push-subscribe:${user.id}:${clientIp(c)}`, 30, 60_000);
    if (!rl.ok) return c.json({ error: { code: "rate_limited", message: "Too many subscription updates" } }, 429);
    const body = await c.req.json().catch(() => null);
    const parsed = subscriptionSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: { code: "validation_failed", message: "A valid push subscription is required" } }, 422);
    }
    const row = await savePushSubscription(user.id, {
      endpoint: parsed.data.endpoint,
      p256dh: parsed.data.keys.p256dh,
      auth: parsed.data.keys.auth,
      expirationTime: parsed.data.expirationTime ?? null,
      userAgent: c.req.header("user-agent") ?? "",
    });
    return c.json({ ok: true, subscription: { id: row.id, endpoint: row.endpoint, createdAt: row.created_at } }, 201);
  });

  app.delete("/api/notifications/subscriptions", async (c) => {
    const user = currentUser(c);
    const body = await c.req.json().catch(() => ({}));
    const endpoint = String(body?.endpoint ?? c.req.query("endpoint") ?? "");
    if (!endpoint) {
      return c.json({ error: { code: "validation_failed", message: "endpoint is required" } }, 422);
    }
    const removed = await removePushSubscription(user.id, endpoint);
    return c.json({ ok: true, removed });
  });

  app.get("/api/notifications/preferences", async (c) => {
    const user = currentUser(c);
    return c.json({ preferences: await getPreferences(user.id) });
  });

  app.patch("/api/notifications/preferences", async (c) => {
    const user = currentUser(c);
    const body = await c.req.json().catch(() => ({}));
    const parsed = preferencesSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: { code: "validation_failed", message: "Invalid notification preferences" } }, 422);
    }
    const preferences = await updatePreferences(user.id, parsed.data);
    return c.json({ preferences });
  });

  app.post("/api/notifications/seen", async (c) => {
    const user = currentUser(c);
    const body = await c.req.json().catch(() => ({}));
    const ids = Array.isArray(body?.ids) ? body.ids.map(String) : undefined;
    await markNotificationsSeen(user.id, ids);
    return c.json({ ok: true });
  });
}
