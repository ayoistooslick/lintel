import { z } from "zod";
import type { Hono } from "hono";
import { getDb, now } from "../db";
import { hashPassword, verifyPassword } from "../lib/crypto";
import { unauthorized, validationFailed } from "../lib/errors";
import { rateLimit } from "../lib/ratelimit";
import { deleteAccount } from "./deletion";
import { recordAudit } from "../lib/audit";
import { clientIp, type AppEnv } from "../http/app";
import { currentUser, parseBody, passwordSchema } from "../lib/guards";
import { clearSessionCookie, revokeAllSessionsForUser, sessionCookie } from "../auth/sessions";
import { toUserDto } from "../auth/routes";
import { createSession, type UserRow } from "../auth/sessions";

const profileSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  timezone: z.string().trim().max(64).optional(),
});

const passwordChangeSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: passwordSchema,
});

const onboardingSchema = z.object({
  checklist: z.record(z.string(), z.boolean()).optional(),
  tourState: z.record(z.string(), z.unknown()).optional(),
  dismissedAt: z.number().int().nonnegative().nullable().optional(),
});

const deleteAccountSchema = z.object({
  password: z.string().min(1, "Current password is required").max(200),
  confirm: z.string().trim().min(1, "Type your account email address to confirm deletion").max(254),
});

function parseStoredObject<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string" || value === "") return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function registerAccountRoutes(app: Hono<AppEnv>) {
  app.get("/api/onboarding", async (c) => {
    const user = currentUser(c);
    const row = await getDb().get<{
      checklist: string;
      tour_state: string;
      dismissed_at: number | null;
      updated_at: number;
    }>(
      "SELECT checklist, tour_state, dismissed_at, updated_at FROM onboarding_progress WHERE user_id = ?",
      user.id,
    );
    return c.json({
      checklist: parseStoredObject<Record<string, boolean>>(row?.checklist, {}),
      tourState: parseStoredObject<Record<string, unknown>>(row?.tour_state, {}),
      dismissedAt: row?.dismissed_at ?? null,
      updatedAt: row?.updated_at ?? null,
    });
  });

  app.patch("/api/onboarding", async (c) => {
    const user = currentUser(c);
    const body = parseBody(onboardingSchema, await c.req.json().catch(() => ({})));
    const existing = await getDb().get<{
      checklist: string;
      tour_state: string;
      dismissed_at: number | null;
    }>(
      "SELECT checklist, tour_state, dismissed_at FROM onboarding_progress WHERE user_id = ?",
      user.id,
    );
    const checklist = {
      ...parseStoredObject<Record<string, boolean>>(existing?.checklist, {}),
      ...(body.checklist ?? {}),
    };
    const tourState = {
      ...parseStoredObject<Record<string, unknown>>(existing?.tour_state, {}),
      ...(body.tourState ?? {}),
    };
    const dismissedAt =
      body.dismissedAt !== undefined ? body.dismissedAt : (existing?.dismissed_at ?? null);
    const ts = now();
    await getDb().run(
      `INSERT INTO onboarding_progress (user_id, checklist, tour_state, dismissed_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET
         checklist = excluded.checklist,
         tour_state = excluded.tour_state,
         dismissed_at = excluded.dismissed_at,
         updated_at = excluded.updated_at`,
      user.id,
      JSON.stringify(checklist),
      JSON.stringify(tourState),
      dismissedAt,
      ts,
    );
    return c.json({ checklist, tourState, dismissedAt, updatedAt: ts });
  });

  app.get("/api/account/export", async (c) => {
    const user = currentUser(c);
    const db = getDb();
    const [
      instances,
      backups,
      uploads,
      subscription,
      payments,
      onboarding,
      notificationPreferences,
      notifications,
      sessions,
      aiUsage,
      aiOperations,
      aiReplies,
      auditEvents,
    ] = await Promise.all([
      db.all(
        `SELECT id, name, slug, tabbycat_version, rounds, status, is_public,
                health_status, health_message, created_at, updated_at, deleted_at, expires_at
         FROM instances WHERE user_id = ? ORDER BY created_at ASC`,
        user.id,
      ),
      db.all(
        `SELECT id, instance_id, label, kind, status, size_bytes, sha256, verified,
                verification_report, tabbycat_version, created_at, deleted_at
         FROM backups WHERE user_id = ? ORDER BY created_at ASC`,
        user.id,
      ),
      db.all(
        `SELECT id, instance_id, filename, kind, size_bytes, created_at, sha256, content_type
         FROM uploads WHERE user_id = ? ORDER BY created_at ASC`,
        user.id,
      ),
      db.get(
        `SELECT currency, amount_minor, status, current_period_start, current_period_end,
                next_payment_date, cancel_at_period_end, canceled_at, grace_until,
                payment_method, mandate_status, created_at, updated_at
         FROM billing_subscriptions WHERE user_id = ?`,
        user.id,
      ),
      db.all(
        `SELECT amount_minor, currency, status, failure_reason, paid_at, created_at
         FROM billing_payments WHERE user_id = ? ORDER BY created_at ASC`,
        user.id,
      ),
      db.get(
        "SELECT checklist, tour_state, dismissed_at, updated_at FROM onboarding_progress WHERE user_id = ?",
        user.id,
      ),
      db.get(
        `SELECT enabled, tournament_updates, deployment_failures, ai_replies,
                expiry_reminders, billing_events, account_errors, updated_at
         FROM notification_preferences WHERE user_id = ?`,
        user.id,
      ),
      db.all(
        `SELECT category, title, body, url, status, seen_at, created_at
         FROM notification_deliveries WHERE user_id = ? ORDER BY created_at ASC`,
        user.id,
      ),
      db.all(
        `SELECT id, created_at, expires_at, last_seen_at, user_agent
         FROM sessions WHERE user_id = ? ORDER BY created_at ASC`,
        user.id,
      ),
      db.all(
        "SELECT local_day, used, updated_at FROM ai_usage WHERE user_id = ? ORDER BY local_day ASC",
        user.id,
      ),
      db.all(
        `SELECT id, request_key, conversation_id, instance_id, status, request, result,
                error, error_kind, progress, steps, created_at, started_at, finished_at, updated_at
         FROM ai_operations WHERE user_id = ? ORDER BY created_at ASC`,
        user.id,
      ),
      db.all(
        "SELECT request_id, model, rating, note, tags, created_at, updated_at FROM ai_replies WHERE user_id = ? ORDER BY created_at ASC",
        user.id,
      ),
      db.all(
        `SELECT ts, action, target_type, target_id, ip, meta
         FROM audit_events WHERE actor_id = ? ORDER BY ts ASC`,
        user.id,
      ),
    ]);

    const operationCalls = await db.all(
      `SELECT calls.operation_id, calls.call_key, calls.tool, calls.ok, calls.output, calls.created_at
       FROM ai_operation_calls AS calls
       INNER JOIN ai_operations AS operations ON operations.id = calls.operation_id
       WHERE operations.user_id = ? ORDER BY calls.created_at ASC`,
      user.id,
    );

    const generatedAt = new Date(now()).toISOString();
    const exportData = {
      schemaVersion: 1,
      generatedAt,
      account: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        plan: user.plan ?? "free",
        timezone: user.timezone,
        emailVerifiedAt: user.email_verified_at ?? null,
        accountStatus: user.account_status ?? "active",
        createdAt: user.created_at,
        updatedAt: user.updated_at,
      },
      instances,
      backups,
      uploads,
      subscription,
      payments,
      onboarding: onboarding
        ? {
            checklist: parseStoredObject<Record<string, boolean>>(onboarding.checklist, {}),
            tourState: parseStoredObject<Record<string, unknown>>(onboarding.tour_state, {}),
            dismissedAt: onboarding.dismissed_at,
            updatedAt: onboarding.updated_at,
          }
        : null,
      notificationPreferences,
      notifications,
      sessions,
      aiUsage,
      aiOperations,
      aiOperationCalls: operationCalls,
      aiReplies,
      auditEvents,
      exclusions: [
        "Passwords, session tokens, password-reset tokens and provider credentials are never included.",
        "Tournament database contents and media files are not included. Download a verified backup from each tournament's Maintenance page.",
        "Uploaded file contents are not included; this export contains their metadata only.",
      ],
    };

    const date = generatedAt.slice(0, 10);
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "account.export",
      targetType: "user",
      targetId: user.id,
      ip: clientIp(c),
    });
    return new Response(JSON.stringify(exportData, null, 2), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="lintel-account-${date}.json"`,
        "Cache-Control": "no-store, private",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });

  app.patch("/api/account", async (c) => {
    const user = currentUser(c);
    const body = parseBody(profileSchema, await c.req.json().catch(() => ({})));
    if (body.name !== undefined) {
      await getDb().run("UPDATE users SET name = ?, updated_at = ? WHERE id = ?", body.name, now(), user.id);
    }
    if (body.timezone !== undefined) {
      const { isValidTimezone } = await import("../ai/usage");
      if (!isValidTimezone(body.timezone)) {
        throw validationFailed(
          "That timezone is not recognised. Choose a timezone from the list, for example Europe/London.",
        );
      }
      await getDb().run(
        "UPDATE users SET timezone = ?, updated_at = ? WHERE id = ?",
        body.timezone,
        now(),
        user.id,
      );
    }
    const updated = await getDb().get<UserRow>("SELECT * FROM users WHERE id = ?", user.id);
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "account.update_profile",
      targetType: "user",
      targetId: user.id,
    });
    return c.json({ user: toUserDto(updated!) });
  });

  app.post("/api/account/password", async (c) => {
    const user = currentUser(c);
    const ip = clientIp(c);
    const body = parseBody(passwordChangeSchema, await c.req.json().catch(() => ({})));
    if (!verifyPassword(body.currentPassword, user.password_hash)) {
      throw validationFailed("Current password is incorrect");
    }
    await getDb().run(
      "UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?",
      hashPassword(body.newPassword),
      now(),
      user.id,
    );
    // Keep the caller signed in, revoke other sessions.
    await revokeAllSessionsForUser(user.id);
    const { token } = await createSession(user.id, c.req.header("user-agent") ?? "");
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "account.change_password",
      targetType: "user",
      targetId: user.id,
      ip,
    });
    c.header("Set-Cookie", sessionCookie(token));
    return c.json({ ok: true });
  });

  app.post("/api/account/logout-everywhere", async (c) => {
    const user = currentUser(c);
    await revokeAllSessionsForUser(user.id);
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "account.logout_everywhere",
      targetType: "user",
      targetId: user.id,
    });
    c.header("Set-Cookie", clearSessionCookie());
    return c.json({ ok: true });
  });

  const deleteAccountHandler = async (c: any) => {
    // Use the signed-in session directly: an unverified account must still be
    // able to delete itself. Banned and disabled sessions never reach here.
    const user = c.get("user") as UserRow | null;
    if (!user) throw unauthorized();
    const ip = clientIp(c);
    const limited = rateLimit(`account-delete:${user.id}:${ip}`, 5, 15 * 60_000);
    if (!limited.ok) {
      c.header("Retry-After", String(limited.retryAfterSeconds));
      return c.json({ error: { code: "rate_limited", message: "Too many deletion attempts. Try again later." } }, 429);
    }
    const body = parseBody(deleteAccountSchema, await c.req.json().catch(() => ({})));
    const result = await deleteAccount(user, body);
    c.header("Set-Cookie", clearSessionCookie());
    return c.json({
      ok: true,
      deleted: true,
      retained: {
        payments: result.retainedPayments,
        anonymizedAuditEvents: result.anonymizedAuditEvents,
      },
      removed: {
        jobs: result.deletedJobs,
        mediaObjects: result.mediaObjectsRemoved,
        webhookEvents: result.webhookEventsDeleted,
      },
    });
  };

  app.delete("/api/account", deleteAccountHandler);
  app.post("/api/account/delete", deleteAccountHandler);
}
