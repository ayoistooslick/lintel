import { z } from "zod";
import type { Hono } from "hono";
import { getDb, now } from "../db";
import { hashPassword, verifyPassword } from "../lib/crypto";
import { validationFailed } from "../lib/errors";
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
  checklist: z.record(z.boolean()).optional(),
  tourState: z.record(z.unknown()).optional(),
  dismissedAt: z.number().int().nonnegative().nullable().optional(),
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
}
