import { z } from "zod";
import crypto from "node:crypto";
import type { Hono } from "hono";
import { getDb, now, transaction } from "../db";
import { hashPassword, verifyPassword } from "../lib/crypto";
import { newId } from "../lib/ids";
import { AppError, badRequest, conflict, notFound, unauthorized, validationFailed } from "../lib/errors";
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
    timezone: user.timezone ?? "",
    plan: user.plan ?? "free",
  };
}

const registerSchema = z.object({
  email: emailSchema,
  name: z.string().trim().min(1, "Name is required").max(120),
  password: passwordSchema,
  plan: z.enum(["free", "weekly", "monthly"]).optional().default("free"),
});

const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, "Password is required").max(200),
});

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === "23505";
}

export function registerAuthRoutes(app: Hono<AppEnv>) {
  app.post("/api/auth/register", async (c) => {
    const ip = clientIp(c);
    const rl = rateLimit(`register:${ip}`, 10, 10 * 60_000);
    if (!rl.ok) {
      throw new AppError("rate_limited", "Too many attempts, try again later", {
        retryAfterSeconds: rl.retryAfterSeconds,
      });
    }
    const body = parseBody(registerSchema, await c.req.json().catch(() => ({})));

    const id = newId("usr");
    const ts = now();
    const assigned: { role: "user" | "admin" } = { role: "user" };
    try {
      // The unique index on users.email is the real duplicate guard: two
      // concurrent registrations for the same address cannot both insert, and
      // the loser gets a conflict instead of a second account.
      await transaction(async (tx) => {
        // Existing databases may contain an address recorded in mixed case by
        // an older importer. Lock and compare case-insensitively so that one
        // address can never become two accounts.
        await tx.run("SELECT pg_advisory_xact_lock(hashtext(?))", `lintel-email:${body.email}`);
        const existing = await tx.get<{ id: string }>(
          "SELECT id FROM users WHERE lower(email) = ? LIMIT 1",
          body.email,
        );
        if (existing) throw conflict("An account with this email already exists");
        await tx.run(
          `INSERT INTO users (id, email, name, password_hash, role, disabled, created_at, updated_at, plan)
           VALUES (?, ?, ?, ?, 'user', 0, ?, ?, ?)`,
          id,
          body.email,
          body.name,
          hashPassword(body.password),
          ts,
          ts,
          // A selected paid plan is an intent, not an entitlement. The mirror
          // becomes Weekly or Monthly only after Paystack verification.
          "free",
        );
        // First account becomes the platform administrator. There is no default
        // admin password: the role is granted only through this bootstrap or an
        // explicit action by an existing administrator.
        const row = await tx.get<{ c: number }>("SELECT COUNT(*) AS c FROM users");
        if (Number(row?.c ?? 0) === 1) {
          await tx.run("UPDATE users SET role = 'admin' WHERE id = ?", id);
          assigned.role = "admin";
        }
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict("An account with this email already exists");
      throw err;
    }
    const role = assigned.role;
    if (role === "admin") {
      log.info("first account bootstrapped as administrator", { userId: id, email: body.email });
    }

    const { token } = await createSession(id, c.req.header("user-agent") ?? "");
    recordAudit({
      actorId: id,
      actorEmail: body.email,
      action: "auth.register",
      targetType: "user",
      targetId: id,
      ip,
      meta: { bootstrapAdmin: role === "admin" },
    });

    const user = await getDb().get<UserRow>("SELECT * FROM users WHERE id = ?", id);
    c.header("Set-Cookie", sessionCookie(token, Math.floor(config.sessionTtlMs / 1000)));
    return c.json({ user: toUserDto(user!) }, 201);
  });

  app.post("/api/auth/login", async (c) => {
    const ip = clientIp(c);
    const rl = rateLimit(`login:${ip}`, 20, 10 * 60_000);
    if (!rl.ok) {
      throw new AppError("rate_limited", "Too many login attempts, try again later", {
        retryAfterSeconds: rl.retryAfterSeconds,
      });
    }
    const body = parseBody(loginSchema, await c.req.json().catch(() => ({})));

    // A database outage throws here and becomes a 500 service error. It never
    // looks like a wrong password or a deleted account. Addresses are matched
    // without case because earlier imports kept the original casing.
    const candidates = await getDb().all<UserRow>(
      "SELECT * FROM users WHERE lower(email) = ? ORDER BY created_at ASC",
      body.email,
    );
    const user =
      candidates.find((candidate) => verifyPassword(body.password, candidate.password_hash)) ?? null;
    if (!user) {
      recordAudit({
        actorId: null,
        actorEmail: body.email,
        action: "auth.login_failed",
        ip,
      });
      throw unauthorized("Invalid email or password");
    }
    if (user.disabled) throw unauthorized("This account has been disabled");

    const { token } = await createSession(user.id, c.req.header("user-agent") ?? "");
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "auth.login",
      targetType: "user",
      targetId: user.id,
      ip,
    });
    c.header("Set-Cookie", sessionCookie(token, Math.floor(config.sessionTtlMs / 1000)));
    return c.json({ user: toUserDto(user) });
  });

  app.post("/api/auth/logout", async (c) => {
    const cookies = parseCookiesSafe(c.req.header("cookie"));
    const token = cookies[SESSION_COOKIE];
    if (token) {
      await revokeSession(token);
      recordAudit({
        actorId: c.get("user")?.id ?? null,
        action: "auth.logout",
        ip: clientIp(c),
      });
    }
    c.header("Set-Cookie", clearSessionCookie());
    return c.json({ ok: true });
  });

  app.get("/api/auth/me", (c) => {
    const user = currentUser(c);
    return c.json({ user: toUserDto(user) });
  });

  app.post("/api/auth/accept-invitation", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const token = String(body?.token ?? c.req.query("token") ?? "");
    const name = String(body?.name ?? "").trim();
    const password = String(body?.password ?? "");
    if (!token) throw badRequest("invitation token is required");
    if (name.length < 1) throw validationFailed("Name is required");
    if (password.length < 8) throw validationFailed("Password must be at least 8 characters");
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const inv = await getDb().get<any>("SELECT * FROM invitations WHERE token_hash = ?", tokenHash);
    if (!inv) throw notFound("Invitation not found");
    if (inv.used_at) throw conflict("This invitation has already been used");
    if (Number(inv.expires_at) < now()) throw conflict("This invitation has expired");
    const email = String(inv.email);
    // create user
    const id = newId("usr");
    const ts = now();
    await transaction(async (tx) => {
              await tx.run(
        `INSERT INTO users (id, email, name, password_hash, role, disabled, created_at, updated_at, email_verified_at, plan)
         VALUES (?, ?, ?, ?, 'user', 0, ?, ?, ?, 'free')`,
        id,
        email,
        name,
        hashPassword(password),
        ts,
        ts,
        ts,
      );
      await tx.run(
        "UPDATE invitations SET used_at = ?, used_by_user_id = ? WHERE id = ?",
        ts,
        id,
        inv.id,
      );
      const days = Number(inv.complimentary_days ?? 0);
      if (days > 0) {
        const grantedBy = inv.created_by;
        const grantExpires = ts + days * 24 * 60 * 60 * 1000;
        const periodEnd = grantExpires;
        await tx.run(
          `INSERT INTO billing_subscriptions
            (id, user_id, plan_id, currency, amount_minor, status, current_period_start, current_period_end, next_payment_date,
             cancel_at_period_end, created_at, updated_at, source, granted_by, granted_at, grant_expires_at, grant_reason)
           VALUES (?, ?, NULL, 'NGN', 0, 'active', ?, ?, ?, 0, ?, ?, 'complimentary', ?, ?, ?, ?)`,
          `sub_${id}`,
          id,
          ts,
          periodEnd,
          periodEnd,
          ts,
          ts,
          grantedBy,
          ts,
          grantExpires,
          String(inv.complimentary_reason ?? "sibling testing"),
        );
      }
    });
    const { token: sessionToken } = await createSession(id, c.req.header("user-agent") ?? "");
    const user = await getDb().get<UserRow>("SELECT * FROM users WHERE id = ?", id);
    c.header("Set-Cookie", sessionCookie(sessionToken, Math.floor(config.sessionTtlMs / 1000)));
    return c.json({ user: toUserDto(user!), complimentaryDays: Number(inv.complimentary_days ?? 0) }, 201);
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
