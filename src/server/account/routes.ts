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
import { config } from "../config";
import { createSession } from "../auth/sessions";

const profileSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  timezone: z.string().trim().max(64).optional(),
});

const passwordChangeSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: passwordSchema,
});

export function registerAccountRoutes(app: Hono<AppEnv>) {
  app.patch("/api/account", async (c) => {
    const user = currentUser(c);
    const body = parseBody(profileSchema, await c.req.json().catch(() => ({})));
    if (body.name !== undefined) {
      getDb().query("UPDATE users SET name = ?, updated_at = ? WHERE id = ?").run(body.name, now(), user.id);
    }
    if (body.timezone !== undefined) {
      const { isValidTimezone } = await import("../ai/usage");
      if (!isValidTimezone(body.timezone)) {
        throw validationFailed("That timezone is not recognised. Choose a timezone from the list, for example Europe/London.");
      }
      getDb().query("UPDATE users SET timezone = ?, updated_at = ? WHERE id = ?").run(body.timezone, now(), user.id);
    }
    const updated = getDb().query("SELECT * FROM users WHERE id = ?").get(user.id);
    recordAudit({ actorId: user.id, actorEmail: user.email, action: "account.update_profile", targetType: "user", targetId: user.id });
    return c.json({ user: toUserDto(updated as typeof user) });
  });

  app.post("/api/account/password", async (c) => {
    const user = currentUser(c);
    const ip = clientIp(c);
    const body = parseBody(passwordChangeSchema, await c.req.json().catch(() => ({})));
    if (!verifyPassword(body.currentPassword, user.password_hash)) {
      throw validationFailed("Current password is incorrect");
    }
    getDb()
      .query("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?")
      .run(hashPassword(body.newPassword), now(), user.id);
    // Keep the caller signed in, revoke other sessions.
    revokeAllSessionsForUser(user.id);
    const { token } = createSession(user.id, c.req.header("user-agent") ?? "");
    recordAudit({ actorId: user.id, actorEmail: user.email, action: "account.change_password", targetType: "user", targetId: user.id, ip });
    c.header("Set-Cookie", sessionCookie(token, Math.floor(config.sessionTtlMs / 1000)));
    return c.json({ ok: true });
  });

  app.post("/api/account/logout-everywhere", async (c) => {
    const user = currentUser(c);
    revokeAllSessionsForUser(user.id);
    recordAudit({ actorId: user.id, actorEmail: user.email, action: "account.logout_everywhere", targetType: "user", targetId: user.id });
    c.header("Set-Cookie", clearSessionCookie());
    return c.json({ ok: true });
  });
}
