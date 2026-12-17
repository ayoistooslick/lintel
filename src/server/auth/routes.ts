import { z } from "zod";
import crypto from "node:crypto";
import type { Hono } from "hono";
import { getDb, now, transaction } from "../db";
import { hashPassword, hashToken, verifyPassword } from "../lib/crypto";
import { newId, randomToken } from "../lib/ids";
import { AppError, badRequest, conflict, notFound, serviceUnavailable, unauthorized, validationFailed } from "../lib/errors";
import { createLogger } from "../lib/logger";
import { rateLimit } from "../lib/ratelimit";
import { recordAudit } from "../lib/audit";
import { clientIp, type AppEnv } from "../http/app";
import { currentUser, emailSchema, parseBody, passwordSchema } from "../lib/guards";
import { emailConfigured, emailLayout, publicAppUrl, sendTransactionalEmail } from "../email/service";
import {
  SESSION_COOKIE,
  clearSessionCookie,
  createSession,
  revokeSession,
  sessionCookie,
  type UserRow,
} from "./sessions";

const log = createLogger("auth");

const VERIFICATION_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;

type TokenPurpose = "email_verification" | "password_reset";

interface AuthTokenRow {
  id: string;
  user_id: string;
  purpose: TokenPurpose;
  token_hash: string;
  expires_at: number;
  used_at: number | null;
  created_at: number;
}

export function toUserDto(user: UserRow) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    createdAt: user.created_at,
    timezone: user.timezone ?? "",
    plan: user.plan ?? "free",
    emailVerified: Boolean(user.email_verified_at),
    emailVerifiedAt: user.email_verified_at ?? null,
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

const tokenSchema = z.object({
  token: z.string().trim().min(1, "Token is required").max(256),
});

const emailOnlySchema = z.object({
  email: emailSchema,
});

const resetPasswordSchema = z.object({
  token: z.string().trim().min(1, "Token is required").max(256),
  password: passwordSchema,
});

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === "23505";
}

function enforceRateLimit(key: string, limit: number, windowMs: number, message: string): void {
  const rl = rateLimit(key, limit, windowMs);
  if (!rl.ok) {
    throw new AppError("rate_limited", message, { retryAfterSeconds: rl.retryAfterSeconds });
  }
}

async function issueAuthToken(userId: string, purpose: TokenPurpose, ttlMs: number): Promise<string> {
  const rawToken = randomToken(32);
  const tokenHash = hashToken(rawToken);
  const ts = now();
  await transaction(async (tx) => {
    await tx.run("SELECT pg_advisory_xact_lock(hashtext(?))", `lintel-auth-token:${userId}:${purpose}`);
    // Only the newest link for a purpose stays usable. Older unused links are
    // consumed immediately, so an intercepted link cannot be replayed later.
    await tx.run(
      "UPDATE auth_tokens SET used_at = ? WHERE user_id = ? AND purpose = ? AND used_at IS NULL",
      ts,
      userId,
      purpose,
    );
    await tx.run(
      "DELETE FROM auth_tokens WHERE user_id = ? AND purpose = ? AND expires_at <= ?",
      userId,
      purpose,
      ts,
    );
    await tx.run(
      `INSERT INTO auth_tokens (id, user_id, purpose, token_hash, expires_at, used_at, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?)`,
      newId("tok"),
      userId,
      purpose,
      tokenHash,
      ts + ttlMs,
      ts,
    );
  });
  return rawToken;
}

async function sendVerificationEmail(user: UserRow): Promise<{ sent: boolean; reason?: string }> {
  if (!emailConfigured()) return { sent: false, reason: "not_configured" };
  const token = await issueAuthToken(user.id, "email_verification", VERIFICATION_TOKEN_TTL_MS);
  const link = `${publicAppUrl()}/verify-email?token=${encodeURIComponent(token)}`;
  const content = emailLayout({
    heading: "Verify your Lintel email address",
    body: [
      `Hello ${user.name || "there"},`,
      "Confirm that this email address belongs to your Lintel account. This link works once and expires in 24 hours.",
    ],
    actionLabel: "Verify email address",
    actionUrl: link,
  });
  const result = await sendTransactionalEmail({
    to: user.email,
    subject: "Verify your Lintel email address",
    ...content,
  });
  return result.sent ? { sent: true } : { sent: false, reason: result.reason ?? "delivery_failed" };
}

async function sendPasswordResetEmail(user: UserRow): Promise<{ sent: boolean; reason?: string }> {
  if (!emailConfigured()) return { sent: false, reason: "not_configured" };
  const token = await issueAuthToken(user.id, "password_reset", PASSWORD_RESET_TTL_MS);
  const link = `${publicAppUrl()}/reset-password?token=${encodeURIComponent(token)}`;
  const content = emailLayout({
    heading: "Reset your Lintel password",
    body: [
      `Hello ${user.name || "there"},`,
      "Use this link to choose a new password. It works once and expires in 30 minutes. Your existing sessions will be signed out.",
    ],
    actionLabel: "Choose a new password",
    actionUrl: link,
  });
  const result = await sendTransactionalEmail({
    to: user.email,
    subject: "Reset your Lintel password",
    ...content,
  });
  return result.sent ? { sent: true } : { sent: false, reason: result.reason ?? "delivery_failed" };
}

export function registerAuthRoutes(app: Hono<AppEnv>) {
  app.post("/api/auth/register", async (c) => {
    const ip = clientIp(c);
    enforceRateLimit(`register:${ip}`, 10, 10 * 60_000, "Too many attempts, try again later");
    const body = parseBody(registerSchema, await c.req.json().catch(() => ({})));

    const id = newId("usr");
    const ts = now();
    const assigned: { role: "user" | "admin" } = { role: "user" };
    try {
      await transaction(async (tx) => {
        // Serialize the bootstrap decision at the database level. Without this
        // global lock, two simultaneous first registrations both see only
        // their own uncommitted row and both become administrators.
        await tx.run("SELECT pg_advisory_xact_lock(hashtext(?))", "lintel-bootstrap-admin");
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
          `INSERT INTO users (id, email, name, password_hash, role, disabled, created_at, updated_at, plan, email_verified_at)
           VALUES (?, ?, ?, ?, 'user', 0, ?, ?, ?, NULL)`,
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
        // explicit action by an existing administrator. Existing accounts keep
        // the roles they already have.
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
    const user = await getDb().get<UserRow>("SELECT * FROM users WHERE id = ?", id);
    const verification = await sendVerificationEmail(user!);
    if (!verification.sent) {
      log.warn("verification email was not delivered", { userId: id, reason: verification.reason });
    }
    recordAudit({
      actorId: id,
      actorEmail: body.email,
      action: "auth.register",
      targetType: "user",
      targetId: id,
      ip,
      meta: { bootstrapAdmin: role === "admin", verificationSent: verification.sent },
    });

    const fresh = await getDb().get<UserRow>("SELECT * FROM users WHERE id = ?", id);
    c.header("Set-Cookie", sessionCookie(token));
    return c.json(
      {
        user: toUserDto(fresh!),
        emailVerification: {
          sent: verification.sent,
          emailConfigured: emailConfigured(),
          reason: verification.sent ? undefined : verification.reason ?? "delivery_failed",
        },
      },
      201,
    );
  });

  app.post("/api/auth/verify-email", async (c) => {
    const ip = clientIp(c);
    enforceRateLimit(`verify-email:${ip}`, 20, 10 * 60_000, "Too many verification attempts, try again later");
    const body = parseBody(tokenSchema, await c.req.json().catch(() => ({})));
    const tokenHash = hashToken(body.token);
    const ts = now();
    const userId = await transaction(async (tx) => {
      await tx.run("SELECT pg_advisory_xact_lock(hashtext(?))", `lintel-auth-token:${tokenHash}`);
      const row = await tx.get<AuthTokenRow>(
        "SELECT * FROM auth_tokens WHERE token_hash = ? AND purpose = 'email_verification'",
        tokenHash,
      );
      if (!row || row.used_at !== null || Number(row.expires_at) <= ts) {
        throw badRequest("This verification link is invalid or has expired. Request a new one.");
      }
      const user = await tx.get<{ id: string; disabled: number; email_verified_at: number | null }>(
        "SELECT id, disabled, email_verified_at FROM users WHERE id = ?",
        row.user_id,
      );
      if (!user || user.disabled) throw badRequest("This verification link is invalid or has expired.");
      await tx.run("UPDATE auth_tokens SET used_at = ? WHERE id = ?", ts, row.id);
      await tx.run(
        "UPDATE auth_tokens SET used_at = ? WHERE user_id = ? AND purpose = 'email_verification' AND used_at IS NULL",
        ts,
        user.id,
      );
      if (user.email_verified_at === null) {
        await tx.run("UPDATE users SET email_verified_at = ?, updated_at = ? WHERE id = ?", ts, ts, user.id);
      }
      return user.id;
    });
    recordAudit({
      actorId: userId,
      action: "auth.email_verified",
      targetType: "user",
      targetId: userId,
      ip,
    });
    return c.json({ ok: true, verified: true });
  });

  app.post("/api/auth/resend-verification", async (c) => {
    const ip = clientIp(c);
    const body = parseBody(emailOnlySchema, await c.req.json().catch(() => ({})));
    enforceRateLimit(`resend-verification:${ip}`, 6, 15 * 60_000, "Too many requests, try again later");
    enforceRateLimit(`resend-verification:email:${body.email}`, 3, 60 * 60_000, "Too many requests, try again later");
    if (!emailConfigured()) {
      throw serviceUnavailable(
        "Email delivery is not configured on this server. Contact the operator to enable verification emails.",
      );
    }
    const user = await getDb().get<UserRow>(
      "SELECT * FROM users WHERE lower(email) = ? ORDER BY created_at ASC LIMIT 1",
      body.email,
    );
    if (user && !user.disabled && !user.email_verified_at) {
      const result = await sendVerificationEmail(user);
      if (!result.sent) {
        log.warn("resend verification email was not delivered", { userId: user.id, reason: result.reason });
        throw serviceUnavailable("We could not send the verification email right now. Try again later.");
      }
      recordAudit({
        actorId: user.id,
        actorEmail: user.email,
        action: "auth.verification_resent",
        targetType: "user",
        targetId: user.id,
        ip,
      });
    }
    return c.json(
      { ok: true, message: "If an unverified account exists for that address, a new verification link has been sent." },
      202,
    );
  });

  app.post("/api/auth/forgot-password", async (c) => {
    const ip = clientIp(c);
    const body = parseBody(emailOnlySchema, await c.req.json().catch(() => ({})));
    enforceRateLimit(`forgot-password:${ip}`, 6, 15 * 60_000, "Too many requests, try again later");
    enforceRateLimit(`forgot-password:email:${body.email}`, 3, 60 * 60_000, "Too many requests, try again later");
    if (!emailConfigured()) {
      throw serviceUnavailable(
        "Email delivery is not configured on this server. Password recovery is unavailable until the operator configures an email provider.",
      );
    }
    const user = await getDb().get<UserRow>(
      "SELECT * FROM users WHERE lower(email) = ? ORDER BY created_at ASC LIMIT 1",
      body.email,
    );
    if (user && !user.disabled) {
      const result = await sendPasswordResetEmail(user);
      if (!result.sent) {
        log.warn("password reset email was not delivered", { userId: user.id, reason: result.reason });
        throw serviceUnavailable("We could not send the recovery email right now. Try again later.");
      }
      recordAudit({
        actorId: user.id,
        actorEmail: user.email,
        action: "auth.password_reset_requested",
        targetType: "user",
        targetId: user.id,
        ip,
      });
    }
    // The same response is returned whether or not the address has an account,
    // so this endpoint cannot be used to enumerate accounts.
    return c.json(
      { ok: true, message: "If an account exists for that address, a password reset link has been sent." },
      202,
    );
  });

  app.post("/api/auth/reset-password", async (c) => {
    const ip = clientIp(c);
    enforceRateLimit(`reset-password:${ip}`, 10, 15 * 60_000, "Too many reset attempts, try again later");
    const body = parseBody(resetPasswordSchema, await c.req.json().catch(() => ({})));
    const tokenHash = hashToken(body.token);
    const ts = now();
    const passwordHash = hashPassword(body.password);
    const userId = await transaction(async (tx) => {
      await tx.run("SELECT pg_advisory_xact_lock(hashtext(?))", `lintel-auth-token:${tokenHash}`);
      const row = await tx.get<AuthTokenRow>(
        "SELECT * FROM auth_tokens WHERE token_hash = ? AND purpose = 'password_reset'",
        tokenHash,
      );
      if (!row || row.used_at !== null || Number(row.expires_at) <= ts) {
        throw badRequest("This reset link is invalid or has expired. Request a new one.");
      }
      const user = await tx.get<{ id: string; disabled: number }>(
        "SELECT id, disabled FROM users WHERE id = ?",
        row.user_id,
      );
      if (!user || user.disabled) throw badRequest("This reset link is invalid or has expired.");
      await tx.run("UPDATE auth_tokens SET used_at = ? WHERE id = ?", ts, row.id);
      await tx.run(
        "UPDATE auth_tokens SET used_at = ? WHERE user_id = ? AND purpose = 'password_reset' AND used_at IS NULL",
        ts,
        user.id,
      );
      // A recovered password must take effect everywhere. Existing sessions are
      // deleted, not merely marked stale, so a stolen session cannot survive.
      await tx.run("DELETE FROM sessions WHERE user_id = ?", user.id);
      await tx.run(
        "UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?",
        passwordHash,
        ts,
        user.id,
      );
      return user.id;
    });
    const user = await getDb().get<{ email: string }>("SELECT email FROM users WHERE id = ?", userId);
    recordAudit({
      actorId: userId,
      actorEmail: user?.email ?? "",
      action: "auth.password_reset_completed",
      targetType: "user",
      targetId: userId,
      ip,
    });
    c.header("Set-Cookie", clearSessionCookie());
    return c.json({ ok: true, message: "Password updated. Sign in with your new password." });
  });

  app.post("/api/auth/login", async (c) => {
    const ip = clientIp(c);
    enforceRateLimit(`login:${ip}`, 20, 10 * 60_000, "Too many login attempts, try again later");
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
    c.header("Set-Cookie", sessionCookie(token));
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
    const email = await getDb().get<{ email: string }>("SELECT email FROM invitations WHERE token_hash = ?", tokenHash);
    if (!email) throw notFound("Invitation not found");
    // create user
    const id = newId("usr");
    const ts = now();
    await transaction(async (tx) => {
      await tx.run("SELECT pg_advisory_xact_lock(hashtext(?))", `lintel-invitation:${tokenHash}`);
      const inv = await tx.get<any>("SELECT * FROM invitations WHERE token_hash = ?", tokenHash);
      if (!inv) throw notFound("Invitation not found");
      if (inv.used_at) throw conflict("This invitation has already been used");
      if (Number(inv.expires_at) < ts) throw conflict("This invitation has expired");
      await tx.run(
        `INSERT INTO users (id, email, name, password_hash, role, disabled, created_at, updated_at, email_verified_at, plan)
         VALUES (?, ?, ?, ?, 'user', 0, ?, ?, ?, 'free')`,
        id,
        String(inv.email),
        name,
        hashPassword(password),
        ts,
        ts,
        ts,
      );
      await tx.run(
        "UPDATE invitations SET used_at = ?, used_by_user_id = ? WHERE id = ? AND used_at IS NULL",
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
    c.header("Set-Cookie", sessionCookie(sessionToken));
    return c.json({ user: toUserDto(user!), complimentaryDays: Number((await getDb().get<{ complimentary_days: number }>("SELECT complimentary_days FROM invitations WHERE token_hash = ?", tokenHash))?.complimentary_days ?? 0) }, 201);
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
