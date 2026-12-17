import { getDb, now } from "../db";
import { config } from "../config";
import { hashToken } from "../lib/crypto";
import { newId, randomToken } from "../lib/ids";

export const SESSION_COOKIE = "lintel_session";

export interface UserRow {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  role: "user" | "admin";
  disabled: number;
  created_at: number;
  updated_at: number;
  /** IANA timezone chosen by the account, or "" until it is set. */
  timezone: string;
  plan?: string;
  /** Set when the account owner has proved control of the email address. */
  email_verified_at?: number | null;
  /** Explicit account state managed by administrators. */
  account_status?: "active" | "suspended" | "banned";
  status_reason?: string;
  status_updated_at?: number | null;
  suspended_until?: number | null;
  /** JSON array of restricted permission ids. */
  restrictions?: string;
}

/** Suspended accounts become active again once a timed suspension passes. */
export function effectiveAccountStatus(
  user: Pick<UserRow, "account_status" | "suspended_until" | "disabled">,
  nowMs = now(),
): "active" | "suspended" | "banned" {
  if (user.account_status === "banned" || Number(user.disabled ?? 0) === 1) return "banned";
  if (user.account_status === "suspended") {
    if (user.suspended_until && Number(user.suspended_until) <= nowMs) return "active";
    return "suspended";
  }
  return "active";
}

/**
 * Create a persistent, revocable session for one device.
 *
 * `expires_at = 0` means the session has no routine expiry. Older rows with a
 * real timestamp stay valid until that timestamp, and are only deleted after
 * it. A session ends when the user logs out, clears site data, or the account
 * is deliberately revoked (password change, disabled, sign out everywhere).
 */
export async function createSession(
  userId: string,
  userAgent: string,
): Promise<{ token: string; expiresAt: number }> {
  const token = randomToken(32);
  await getDb().run(
    `INSERT INTO sessions (id, token_hash, user_id, created_at, expires_at, last_seen_at, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    newId("ses"),
    hashToken(token),
    userId,
    now(),
    0,
    now(),
    userAgent.slice(0, 200),
  );
  return { token, expiresAt: 0 };
}

export async function getUserByToken(token: string): Promise<UserRow | null> {
  if (!token) return null;
  const ts = now();
  const row = await getDb().get<UserRow>(
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND (s.expires_at = 0 OR s.expires_at > ?) AND u.disabled = 0
       AND (
         COALESCE(u.account_status, 'active') = 'active'
         OR (u.account_status = 'suspended' AND u.suspended_until IS NOT NULL AND u.suspended_until <= ?)
       )`,
    hashToken(token),
    ts,
    ts,
  );
  return row ?? null;
}

export async function touchSession(token: string): Promise<void> {
  await getDb().run(
    "UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?",
    now(),
    hashToken(token),
  );
}

/** Delete only this device's session. Other devices stay signed in. */
export async function revokeSession(token: string): Promise<void> {
  await getDb().run("DELETE FROM sessions WHERE token_hash = ?", hashToken(token));
}

export async function revokeAllSessionsForUser(userId: string): Promise<void> {
  await getDb().run("DELETE FROM sessions WHERE user_id = ?", userId);
}

/**
 * Remove legacy sessions that had a finite expiry and have since passed it.
 * Persistent sessions use expires_at = 0 and are never touched here.
 */
export async function purgeExpiredSessions(): Promise<number> {
  return getDb().run("DELETE FROM sessions WHERE expires_at > 0 AND expires_at <= ?", now());
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function secureAttribute(): string {
  if (config.baseUrl.startsWith("https://")) return "; Secure";
  // Behind a TLS proxy the public base URL is HTTPS even when the local
  // socket is plain HTTP. Fall back to the standard proxy signal when the
  // operator has not set a public URL yet.
  return process.env.NODE_ENV === "production" ? "; Secure" : "";
}

export function sessionCookie(
  token: string,
  maxAgeSeconds: number = config.sessionCookieMaxAgeSeconds,
): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeSeconds)}${secureAttribute()}`;
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureAttribute()}`;
}

/** Renew the browser cookie without changing the session token or device row. */
export function refreshSessionCookie(token: string): string {
  return sessionCookie(token);
}
