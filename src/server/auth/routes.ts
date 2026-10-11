import { z } from "zod";
import type { Hono } from "hono";
import { getDb, now } from "../db";
import { hashPassword, verifyPassword } from "../lib/crypto";
import { newId } from "../lib/ids";
import { AppError, conflict, unauthorized } from "../lib/errors";
import { createLogger } from "../lib/logger";
import { rateLimit } from "../lib/ratelimit";
import { recordAudit } from "../lib/audit";
import { clientIp, type AppEnv } from "../http/app";
import { currentUser, emailSchema, parseBody, passwordSchema } from "../lib/guards";
import {
  SESSION_COOKIE,
  clearSessionCookie,
  createSession,
  revokeSession,
  sessionCookie,
  type UserRow,
} from "./sessions";
import { config } from "../config";

const log = createLogger("auth");

export function toUserDto(user: UserRow) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    createdAt: user.created_at,
  };
}

const registerSchema = z.object({
  email: emailSchema,
  name: z.string().trim().min(1, "Name is required").max(120),
  password: passwordSchema,
});

const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, "Password is required").max(200),
});

export function registerAuthRoutes(app: Hono<AppEnv>) {
  app.post("/api/auth/register", async (c) => {
    const ip = clientIp(c.req.header());
    const rl = rateLimit(`register:${ip}`, 10, 10 * 60_000);
    if (!rl.ok) {
      throw new AppError("rate_limited", "Too many attempts, try again later", { retryAfterSeconds: rl.retryAfterSeconds });
    }
    const body = parseBody(registerSchema, await c.req.json().catch(() => ({})));

    const existing = getDb().query("SELECT id FROM users WHERE email = ?").get(body.email);
    if (existing) throw conflict("An account with this email already exists");

    const id = newId("usr");
    const ts = now();
    getDb()
      .query(
        `INSERT INTO users (id, email, name, password_hash, role, disabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'user', 0, ?, ?)`,
      )
      .run(id, body.email, body.name, hashPassword(body.password), ts, ts);

    // First account becomes the platform administrator. There is no default
    // admin password: the role is granted only through this bootstrap or an
    // explicit action by an existing administrator.
    const userCount = (getDb().query("SELECT COUNT(*) AS c FROM users").get() as { c: number }).c;
    let role: "user" | "admin" = "user";
    if (userCount === 1) {
      getDb().query("UPDATE users SET role = 'admin' WHERE id = ?").run(id);
      role = "admin";
      log.info("first account bootstrapped as administrator", { userId: id, email: body.email });
    }

    const { token } = createSession(id, c.req.header("user-agent") ?? "");
    recordAudit({
      actorId: id,
      actorEmail: body.email,
      action: "auth.register",
      targetType: "user",
      targetId: id,
      ip,
      meta: { bootstrapAdmin: role === "admin" },
    });

    const user = getDb().query("SELECT * FROM users WHERE id = ?").get(id) as UserRow;
    c.header("Set-Cookie", sessionCookie(token, Math.floor(config.sessionTtlMs / 1000)));
    return c.json({ user: toUserDto(user) }, 201);
  });

  app.post("/api/auth/login", async (c) => {
    const ip = clientIp(c.req.header());
    const rl = rateLimit(`login:${ip}`, 20, 10 * 60_000);
    if (!rl.ok) {
      throw new AppError("rate_limited", "Too many login attempts, try again later", { retryAfterSeconds: rl.retryAfterSeconds });
    }
    const body = parseBody(loginSchema, await c.req.json().catch(() => ({})));

    const user = getDb().query("SELECT * FROM users WHERE email = ?").get(body.email) as UserRow | undefined;
    if (!user || !verifyPassword(body.password, user.password_hash)) {
      recordAudit({
        actorId: user?.id ?? null,
        actorEmail: body.email,
        action: "auth.login_failed",
        ip,
      });
      throw unauthorized("Invalid email or password");
    }
    if (user.disabled) throw unauthorized("This account has been disabled");

    const { token } = createSession(user.id, c.req.header("user-agent") ?? "");
    recordAudit({ actorId: user.id, actorEmail: user.email, action: "auth.login", targetType: "user", targetId: user.id, ip });
    c.header("Set-Cookie", sessionCookie(token, Math.floor(config.sessionTtlMs / 1000)));
    return c.json({ user: toUserDto(user) });
  });

  app.post("/api/auth/logout", async (c) => {
    const cookies = parseCookiesSafe(c.req.header("cookie"));
    const token = cookies[SESSION_COOKIE];
    if (token) {
      revokeSession(token);
      recordAudit({
        actorId: c.get("user")?.id ?? null,
        action: "auth.logout",
        ip: clientIp(c.req.header()),
      });
    }
    c.header("Set-Cookie", clearSessionCookie());
    return c.json({ ok: true });
  });

  app.get("/api/auth/me", (c) => {
    const user = currentUser(c);
    return c.json({ user: toUserDto(user) });
  });
}

function parseCookiesSafe(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}
