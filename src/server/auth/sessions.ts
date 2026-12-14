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
}

export async function createSession(
  userId: string,
  userAgent: string,
): Promise<{ token: string; expiresAt: number }> {
  const token = randomToken(32);
  const expiresAt = now() + config.sessionTtlMs;
  await getDb().run(
    `INSERT INTO sessions (id, token_hash, user_id, created_at, expires_at, last_seen_at, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    newId("ses"),
    hashToken(token),
    userId,
    now(),
    expiresAt,
    now(),
    userAgent.slice(0, 200),
  );
  return { token, expiresAt };
}

export async function getUserByToken(token: string): Promise<UserRow | null> {
  if (!token) return null;
  const row = await getDb().get<UserRow>(
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ? AND u.disabled = 0`,
    hashToken(token),
    now(),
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

export async function revokeSession(token: string): Promise<void> {
  await getDb().run("DELETE FROM sessions WHERE token_hash = ?", hashToken(token));
}

export async function revokeAllSessionsForUser(userId: string): Promise<void> {
  await getDb().run("DELETE FROM sessions WHERE user_id = ?", userId);
}

export async function purgeExpiredSessions(): Promise<number> {
  return getDb().run("DELETE FROM sessions WHERE expires_at <= ?", now());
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

export function sessionCookie(token: string, maxAgeSeconds: number): string {
  const secure = config.baseUrl.startsWith("https") ? "; Secure" : "";
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}
