import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { getDb } from "../../src/server/db";
import {
  resetEmailSenderForTests,
  setEmailSenderForTests,
  type EmailMessage,
} from "../../src/server/email/service";
import { api, createUser, freshDb, insertUserDirect, makeApp } from "./helpers";

function captureEmails(): EmailMessage[] {
  const messages: EmailMessage[] = [];
  setEmailSenderForTests(async (message) => {
    messages.push(message);
    return { sent: true, provider: "test", id: `test-${messages.length}` };
  });
  return messages;
}

function linkFrom(message: EmailMessage): string {
  const match = message.text.match(/https?:\/\/\S+/);
  if (!match) throw new Error("email has no link");
  return match[0];
}

function tokenFrom(message: EmailMessage): string {
  return new URL(linkFrom(message)).searchParams.get("token") ?? "";
}

async function registerRaw(app: ReturnType<typeof makeApp>, email: string, ip: string) {
  return api(app, "POST", "/api/auth/register", {
    body: { email, name: "Recovery Tester", password: "correct-horse-battery" },
    headers: { "x-forwarded-for": ip },
  });
}

beforeEach(async () => {
  await freshDb();
  resetEmailSenderForTests();
});

afterEach(() => {
  resetEmailSenderForTests();
});

describe("administrator bootstrap concurrency", () => {
  test("simultaneous first registrations create exactly one administrator", async () => {
    const app = makeApp();
    const responses = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        registerRaw(app, `race-${i}@example.test`, `10.71.0.${i + 1}`),
      ),
    );
    for (const res of responses) expect(res.status).toBe(201);
    const bodies = await Promise.all(responses.map((res) => res.json() as Promise<{ user: { role: string } }>));
    const roles = bodies.map((body) => body.user.role).sort();
    expect(roles.filter((role) => role === "admin")).toHaveLength(1);
    expect(roles.filter((role) => role === "user")).toHaveLength(7);

    const admins = await getDb().all<{ email: string }>("SELECT email FROM users WHERE role = 'admin'");
    expect(admins).toHaveLength(1);
    const total = await getDb().get<{ c: number }>("SELECT COUNT(*) AS c FROM users");
    expect(Number(total?.c)).toBe(8);
  });

  test("an existing administrator keeps the role and later registrations are ordinary users", async () => {
    const app = makeApp();
    await insertUserDirect("existing-admin@example.test", "admin");
    const res = await registerRaw(app, "later@example.test", "10.72.0.1");
    expect(res.status).toBe(201);
    const body = (await res.json()) as { user: { role: string } };
    expect(body.user.role).toBe("user");
    const admins = await getDb().all<{ email: string }>("SELECT email FROM users WHERE role = 'admin'");
    expect(admins.map((row) => row.email)).toEqual(["existing-admin@example.test"]);
  });
});

describe("email verification", () => {
  test("registration sends a single-use verification link and marks the address verified", async () => {
    const emails = captureEmails();
    const app = makeApp();
    const res = await registerRaw(app, "verify@example.test", "10.73.0.1");
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      user: { emailVerified: boolean };
      emailVerification: { sent: boolean; emailConfigured: boolean };
    };
    expect(body.user.emailVerified).toBe(false);
    expect(body.emailVerification).toEqual({ sent: true, emailConfigured: true });
    expect(emails).toHaveLength(1);
    expect(emails[0]!.subject.toLowerCase()).toContain("verify");
    const token = tokenFrom(emails[0]!);
    expect(token.length).toBeGreaterThan(20);

    const verified = await api(app, "POST", "/api/auth/verify-email", {
      body: { token },
      headers: { "x-forwarded-for": "10.73.0.2" },
    });
    expect(verified.status).toBe(200);
    const row = await getDb().get<{ email_verified_at: number | null }>(
      "SELECT email_verified_at FROM users WHERE email = 'verify@example.test'",
    );
    expect(row?.email_verified_at).toBeGreaterThan(0);

    // The same link cannot be used twice.
    const reused = await api(app, "POST", "/api/auth/verify-email", {
      body: { token },
      headers: { "x-forwarded-for": "10.73.0.3" },
    });
    expect(reused.status).toBe(400);
  });

  test("resending invalidates the previous verification token", async () => {
    const emails = captureEmails();
    const app = makeApp();
    await registerRaw(app, "resend@example.test", "10.74.0.1");
    const firstToken = tokenFrom(emails[0]!);

    const resend = await api(app, "POST", "/api/auth/resend-verification", {
      body: { email: "resend@example.test" },
      headers: { "x-forwarded-for": "10.74.0.2" },
    });
    expect(resend.status).toBe(202);
    expect(emails).toHaveLength(2);
    const secondToken = tokenFrom(emails[1]!);
    expect(secondToken).not.toBe(firstToken);

    const old = await api(app, "POST", "/api/auth/verify-email", {
      body: { token: firstToken },
      headers: { "x-forwarded-for": "10.74.0.3" },
    });
    expect(old.status).toBe(400);
    const fresh = await api(app, "POST", "/api/auth/verify-email", {
      body: { token: secondToken },
      headers: { "x-forwarded-for": "10.74.0.4" },
    });
    expect(fresh.status).toBe(200);
  });

  test("expired verification tokens are rejected", async () => {
    const emails = captureEmails();
    const app = makeApp();
    await registerRaw(app, "expired@example.test", "10.75.0.1");
    const token = tokenFrom(emails[0]!);
    await getDb().run("UPDATE auth_tokens SET expires_at = ? WHERE purpose = 'email_verification'", Date.now() - 1000);
    const res = await api(app, "POST", "/api/auth/verify-email", {
      body: { token },
      headers: { "x-forwarded-for": "10.75.0.2" },
    });
    expect(res.status).toBe(400);
  });

  test("without an email provider registration reports that no email was sent", async () => {
    const app = makeApp();
    const res = await registerRaw(app, "noprovider@example.test", "10.76.0.1");
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      emailVerification: { sent: boolean; emailConfigured: boolean; reason: string };
    };
    expect(body.emailVerification.sent).toBe(false);
    expect(body.emailVerification.emailConfigured).toBe(false);
    expect(body.emailVerification.reason).toBe("not_configured");

    const forgot = await api(app, "POST", "/api/auth/forgot-password", {
      body: { email: "noprovider@example.test" },
      headers: { "x-forwarded-for": "10.76.0.2" },
    });
    expect(forgot.status).toBe(503);
    const bodyForgot = (await forgot.json()) as { error: { code: string } };
    expect(bodyForgot.error.code).toBe("service_unavailable");
  });
});

describe("password recovery", () => {
  test("forgot-password does not reveal whether an account exists", async () => {
    const emails = captureEmails();
    const app = makeApp();
    await registerRaw(app, "known@example.test", "10.77.0.1");
    emails.length = 0;

    const known = await api(app, "POST", "/api/auth/forgot-password", {
      body: { email: "known@example.test" },
      headers: { "x-forwarded-for": "10.77.0.2" },
    });
    const unknown = await api(app, "POST", "/api/auth/forgot-password", {
      body: { email: "unknown@example.test" },
      headers: { "x-forwarded-for": "10.77.0.3" },
    });
    expect(known.status).toBe(202);
    expect(unknown.status).toBe(202);
    expect(await known.json()).toEqual(await unknown.json());
    expect(emails).toHaveLength(1);
    expect(emails[0]!.to).toBe("known@example.test");
    expect(emails[0]!.subject.toLowerCase()).toContain("reset");
  });

  test("reset changes the password, revokes sessions, and is single-use", async () => {
    const emails = captureEmails();
    const app = makeApp();
    const user = await createUser(app, { email: "reset@example.test", password: "original-pass-1" });
    // createUser uses register; send a reset email.
    const forgot = await api(app, "POST", "/api/auth/forgot-password", {
      body: { email: user.email },
      headers: { "x-forwarded-for": "10.78.0.1" },
    });
    expect(forgot.status).toBe(202);
    const resetEmail = emails.find((m) => m.to === user.email && m.subject.toLowerCase().includes("reset"))!;
    const token = tokenFrom(resetEmail);
    expect(token).not.toBe("");

    const reset = await api(app, "POST", "/api/auth/reset-password", {
      body: { token, password: "brand-new-pass-1" },
      headers: { "x-forwarded-for": "10.78.0.2" },
    });
    expect(reset.status).toBe(200);
    expect(reset.headers.get("set-cookie")).toContain("lintel_session=");

    // Existing session was invalidated.
    const me = await api(app, "GET", "/api/auth/me", { user });
    expect(me.status).toBe(401);

    // Old password no longer works; new password works.
    const oldLogin = await api(app, "POST", "/api/auth/login", {
      body: { email: user.email, password: "original-pass-1" },
      headers: { "x-forwarded-for": "10.78.0.3" },
    });
    expect(oldLogin.status).toBe(401);
    const newLogin = await api(app, "POST", "/api/auth/login", {
      body: { email: user.email, password: "brand-new-pass-1" },
      headers: { "x-forwarded-for": "10.78.0.4" },
    });
    expect(newLogin.status).toBe(200);

    // The reset link cannot be reused.
    const reuse = await api(app, "POST", "/api/auth/reset-password", {
      body: { token, password: "another-pass-2" },
      headers: { "x-forwarded-for": "10.78.0.5" },
    });
    expect(reuse.status).toBe(400);
  });

  test("password reset endpoints are rate limited", async () => {
    const app = makeApp();
    let sawLimit = false;
    for (let i = 0; i < 8; i++) {
      const res = await api(app, "POST", "/api/auth/forgot-password", {
        body: { email: `rate-${i}@example.test` },
        headers: { "x-forwarded-for": "10.79.9.9" },
      });
      if (res.status === 429 && res.headers.get("retry-after")) sawLimit = true;
    }
    expect(sawLimit).toBe(true);
  });
});
