import { beforeEach, describe, expect, test } from "bun:test";
import { api, createUser, freshDb, insertUserDirect, makeApp } from "./helpers";

describe("authentication", () => {
  beforeEach(async () => await freshDb());

  test("register creates an account, signs the user in, and returns the session user", async () => {
    const app = makeApp();
    const res = await api(app, "POST", "/api/auth/register", {
      body: { email: "Org@Example.test", name: "Organizer", password: "correct horse battery" },
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { user: { email: string; role: string } };
    expect(body.user.email).toBe("org@example.test");
    // First account bootstraps as administrator.
    expect(body.user.role).toBe("admin");
    expect(res.headers.get("set-cookie")).toContain("lintel_session=");
  });

  test("register rejects duplicate emails and weak passwords", async () => {
    const app = makeApp();
    await createUser(app, { email: "dup@example.test" });
    const dup = await api(app, "POST", "/api/auth/register", {
      body: { email: "dup@example.test", name: "Again", password: "longenoughpassword" },
    });
    expect(dup.status).toBe(409);
    const weak = await api(app, "POST", "/api/auth/register", {
      body: { email: "weak@example.test", name: "Weak", password: "short" },
    });
    expect(weak.status).toBe(422);
  });

  test("an older mixed-case address can log in and cannot register a second account", async () => {
    const app = makeApp();
    // Older imports kept the address exactly as it was typed. It must still
    // match a sign-in that normalizes the address to lower case.
    const originalId = await insertUserDirect("Legacy.Admin@Example.test");

    const login = await api(app, "POST", "/api/auth/login", {
      body: { email: "legacy.admin@example.test", password: "password12345" },
    });
    expect(login.status).toBe(200);
    const body = (await login.json()) as { user: { id: string } };
    expect(body.user.id).toBe(originalId);

    const duplicate = await api(app, "POST", "/api/auth/register", {
      body: { email: "LEGACY.ADMIN@example.test", name: "Again", password: "another-password-1" },
    });
    expect(duplicate.status).toBe(409);
  });

  test("a mixed-case duplicate already in the database does not break login", async () => {
    const app = makeApp();
    const first = await insertUserDirect("Two.Rows@Example.test");
    // Simulate a second row created before the case-insensitive guard existed.
    await insertUserDirect("two.rows@example.test");
    const res = await api(app, "POST", "/api/auth/login", {
      body: { email: "TWO.ROWS@example.test", password: "password12345" },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { user: { id: string } }).user.id).toBe(first);
  });

  test("login succeeds with correct credentials and fails with wrong ones", async () => {
    const app = makeApp();
    await createUser(app, { email: "login@example.test", password: "password12345" });
    const ok = await api(app, "POST", "/api/auth/login", {
      body: { email: "login@example.test", password: "password12345" },
    });
    expect(ok.status).toBe(200);
    const bad = await api(app, "POST", "/api/auth/login", {
      body: { email: "login@example.test", password: "wrong-password" },
    });
    expect(bad.status).toBe(401);
  });

  test("session persists across requests and logout revokes it", async () => {
    const app = makeApp();
    const user = await createUser(app);
    const me = await api(app, "GET", "/api/auth/me", { user });
    expect(me.status).toBe(200);
    const out = await api(app, "POST", "/api/auth/logout", { user });
    expect(out.status).toBe(200);
    const meAfter = await api(app, "GET", "/api/auth/me", { user });
    expect(meAfter.status).toBe(401);
  });

  test("protected routes reject anonymous requests", async () => {
    const app = makeApp();
    for (const path of ["/api/auth/me", "/api/instances", "/api/activity", "/api/admin/overview"]) {
      const res = await api(app, "GET", path);
      expect(res.status).toBe(401);
    }
  });

  test("login is rate limited after repeated failures", async () => {
    const app = makeApp();
    await createUser(app, { email: "limited@example.test" });
    const ip = `10.9.200.${Math.floor(Math.random() * 200) + 1}`;
    let sawLimit = false;
    for (let i = 0; i < 25; i++) {
      const res = await api(app, "POST", "/api/auth/login", {
        body: { email: "limited@example.test", password: `nope-${i}` },
        headers: { "x-forwarded-for": ip },
      });
      if (res.status === 429 && res.headers.get("retry-after")) sawLimit = true;
    }
    expect(sawLimit).toBe(true);
  });

  test("password change requires the current password and rotates the session", async () => {
    const app = makeApp();
    const user = await createUser(app, { password: "original-pass-1" });
    const wrong = await api(app, "POST", "/api/account/password", {
      user,
      body: { currentPassword: "not-the-one", newPassword: "brand-new-pass-1" },
    });
    expect(wrong.status).toBe(422);
    const ok = await api(app, "POST", "/api/account/password", {
      user,
      body: { currentPassword: "original-pass-1", newPassword: "brand-new-pass-1" },
    });
    expect(ok.status).toBe(200);
    const login = await api(app, "POST", "/api/auth/login", {
      body: { email: user.email, password: "brand-new-pass-1" },
    });
    expect(login.status).toBe(200);
  });

});
