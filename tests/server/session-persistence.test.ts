import { beforeEach, describe, expect, test } from "bun:test";
import { api, createUser, freshDb, makeApp, type TestUser } from "./helpers";
import { getDb } from "../../src/server/db";
import { hashToken } from "../../src/server/lib/crypto";
import { getUserByToken, purgeExpiredSessions } from "../../src/server/auth/sessions";

async function login(app: ReturnType<typeof makeApp>, email: string, password = "hunter2hunter2") {
  const res = await api(app, "POST", "/api/auth/login", {
    body: { email, password },
    headers: { "x-forwarded-for": `10.7.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}` },
  });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get("set-cookie") ?? "";
  return { cookie: setCookie.split(";")[0]!, setCookie };
}

describe("persistent login sessions", () => {
  beforeEach(async () => await freshDb());

  test("login sets a persistent, HttpOnly, SameSite cookie and stores a non-expiring session", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "persistent@example.test" });
    const { cookie, setCookie } = await login(app, user.email);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    const maxAge = Number(/Max-Age=(\d+)/.exec(setCookie)?.[1] ?? 0);
    expect(maxAge).toBeGreaterThanOrEqual(300 * 24 * 60 * 60);
    const token = decodeURIComponent(cookie.split("=")[1]!);
    const row = await getDb().get<{ expires_at: number; last_seen_at: number }>(
      "SELECT expires_at, last_seen_at FROM sessions WHERE token_hash = ?",
      hashToken(token),
    );
    expect(Number(row?.expires_at)).toBe(0);
  });

  test("a session survives an application/backend restart and long inactivity", async () => {
    const firstApp = makeApp();
    const user = await createUser(firstApp, { email: "restart@example.test" });
    const { cookie } = await login(firstApp, user.email);
    const token = decodeURIComponent(cookie.split("=")[1]!);
    // Simulate a long idle period and an application restart with a new app.
    await getDb().run("UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?", 1, hashToken(token));
    const restartedApp = makeApp();
    const me = await api(restartedApp, "GET", "/api/auth/me", { user: { ...user, cookie } });
    expect(me.status).toBe(200);
    expect(((await me.json()) as { user: { id: string } }).user.id).toBe(user.id);
    // Authenticated responses renew the browser cookie without changing token.
    expect(me.headers.get("set-cookie")).toContain("lintel_session=");
    expect(me.headers.get("set-cookie")).toContain("Max-Age=");
  });

  test("manual logout revokes only that device and cookie clearing requires a new login", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "devices@example.test" });
    const phone = await login(app, user.email);
    const laptop = await login(app, user.email);
    expect(phone.cookie).not.toBe(laptop.cookie);

    const logout = await api(app, "POST", "/api/auth/logout", {
      user: { ...user, cookie: phone.cookie },
    });
    expect(logout.status).toBe(200);
    expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
    const phoneAfter = await api(app, "GET", "/api/auth/me", { user: { ...user, cookie: phone.cookie } });
    expect(phoneAfter.status).toBe(401);

    // The other device still works; one login never terminates another.
    const laptopAfter = await api(app, "GET", "/api/auth/me", { user: { ...user, cookie: laptop.cookie } });
    expect(laptopAfter.status).toBe(200);

    // Cookie clearing in the browser simply sends no cookie and needs login.
    const cleared = await api(app, "GET", "/api/auth/me");
    expect(cleared.status).toBe(401);
  });

  test("a release that changes session expiry keeps valid legacy sessions, not expired ones", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "legacy-session@example.test" });
    const validToken = "valid-legacy-session-token";
    const expiredToken = "expired-legacy-session-token";
    const now = Date.now();
    await getDb().run(
      `INSERT INTO sessions (id, token_hash, user_id, created_at, expires_at, last_seen_at, user_agent)
       VALUES ('ses_valid_legacy', ?, ?, ?, ?, ?, 'old-client')`,
      hashToken(validToken),
      user.id,
      now - 1000,
      now + 24 * 60 * 60 * 1000,
      now - 1000,
    );
    await getDb().run(
      `INSERT INTO sessions (id, token_hash, user_id, created_at, expires_at, last_seen_at, user_agent)
       VALUES ('ses_expired_legacy', ?, ?, ?, ?, ?, 'old-client')`,
      hashToken(expiredToken),
      user.id,
      now - 1000,
      now - 1,
      now - 1000,
    );
    expect(await getUserByToken(validToken)).toMatchObject({ id: user.id });
    expect(await getUserByToken(expiredToken)).toBeNull();
    await purgeExpiredSessions();
    expect(await getUserByToken(validToken)).toMatchObject({ id: user.id });
    const remaining = await getDb().all<{ id: string }>(
      "SELECT id FROM sessions WHERE id IN ('ses_valid_legacy','ses_expired_legacy')",
    );
    expect(remaining.map((row) => row.id)).toEqual(["ses_valid_legacy"]);
  });

  test("cross-origin state-changing requests are still rejected", async () => {
    const app = makeApp();
    const user: TestUser = await createUser(app, { email: "csrf@example.test" });
    const res = await api(app, "POST", "/api/auth/logout", {
      user,
      headers: { origin: "https://attacker.example" },
    });
    expect(res.status).toBe(403);
    const me = await api(app, "GET", "/api/auth/me", { user });
    expect(me.status).toBe(200);
  });
});
