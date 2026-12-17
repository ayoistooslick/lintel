import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { getDb } from "../../src/server/db";
import { verifyPassword } from "../../src/server/lib/crypto";
import { bootstrapAdministrator } from "../../src/server/admin/bootstrap";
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

function tokenFromLink(message: EmailMessage, route: "verify-email" | "reset-password"): string {
  const link = message.text.match(/https?:\/\/\S+/)?.[0];
  if (!link) throw new Error("email has no link");
  const parsed = new URL(link);
  if (!parsed.pathname.endsWith(`/${route}`)) throw new Error(`unexpected route ${parsed.pathname}`);
  return parsed.searchParams.get("token") ?? "";
}

async function auditFor(action: string, targetId?: string) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const row = targetId
      ? await getDb().get<{ action: string; actor_email: string; target_id: string; ts: number; meta: string }>(
          "SELECT action, actor_email, target_id, ts, meta FROM audit_events WHERE action = ? AND target_id = ? ORDER BY id DESC LIMIT 1",
          action,
          targetId,
        )
      : await getDb().get<{ action: string; actor_email: string; target_id: string; ts: number; meta: string }>(
          "SELECT action, actor_email, target_id, ts, meta FROM audit_events WHERE action = ? ORDER BY id DESC LIMIT 1",
          action,
        );
    if (row) return row;
    await Bun.sleep(20);
  }
  return null;
}

async function createInvitation(
  app: ReturnType<typeof makeApp>,
  admin: Awaited<ReturnType<typeof createUser>>,
  body: Record<string, unknown>,
) {
  const res = await api(app, "POST", "/api/admin/invitations", { user: admin, body });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; link: string };
}

function invitationToken(link: string): string {
  return new URL(link).searchParams.get("invite") ?? "";
}

beforeEach(async () => {
  await freshDb();
  resetEmailSenderForTests();
});

afterEach(() => {
  resetEmailSenderForTests();
});

describe("initial administrator bootstrap", () => {
  test("creates the configured administrator once, hashes the password and is repeatable", async () => {
    const first = await bootstrapAdministrator({
      email: "davidayodele847@gmail.com",
      password: "Initial-Pass-123",
      name: "David",
    });
    expect(first).toMatchObject({ created: true, promoted: false, unchanged: false, skipped: false });
    const row = await getDb().get<{
      id: string;
      email: string;
      role: string;
      password_hash: string;
      email_verified_at: number | null;
      account_status: string;
    }>("SELECT * FROM users WHERE email = ?", "davidayodele847@gmail.com");
    expect(row?.role).toBe("admin");
    expect(row?.account_status).toBe("active");
    expect(row?.email_verified_at).toBeGreaterThan(0);
    expect(row?.password_hash).not.toContain("Initial-Pass-123");
    expect(verifyPassword("Initial-Pass-123", row!.password_hash)).toBe(true);

    // Running again with another password never overwrites the existing admin.
    const second = await bootstrapAdministrator({
      email: "davidayodele847@gmail.com",
      password: "Different-Pass-456",
    });
    expect(second).toMatchObject({ created: false, promoted: false, unchanged: true, skipped: false });
    const again = await getDb().get<{ password_hash: string; role: string }>(
      "SELECT password_hash, role FROM users WHERE email = ?",
      "davidayodele847@gmail.com",
    );
    expect(again?.role).toBe("admin");
    expect(verifyPassword("Initial-Pass-123", again!.password_hash)).toBe(true);
    expect(verifyPassword("Different-Pass-456", again!.password_hash)).toBe(false);
    const count = await getDb().get<{ c: number }>("SELECT COUNT(*) AS c FROM users");
    expect(Number(count?.c)).toBe(1);
  });

  test("promotes an existing non-admin without overwriting its password and preserves other administrators", async () => {
    const existingId = await insertUserDirect("owner@example.test", "user");
    const promoted = await bootstrapAdministrator({ email: "owner@example.test", password: "Unused-Pass-123" });
    expect(promoted).toMatchObject({ promoted: true, created: false, unchanged: false });
    expect(promoted.userId).toBe(existingId);
    const row = await getDb().get<{ role: string; password_hash: string }>(
      "SELECT role, password_hash FROM users WHERE id = ?",
      existingId,
    );
    expect(row?.role).toBe("admin");
    expect(verifyPassword("password12345", row!.password_hash)).toBe(true);

    const otherAdmin = await insertUserDirect("other-admin@example.test", "admin");
    const preserved = await bootstrapAdministrator({ email: "other-admin@example.test", password: "Other-Pass-123" });
    expect(preserved).toMatchObject({ unchanged: true, created: false, promoted: false });
    const role = await getDb().get<{ role: string }>("SELECT role FROM users WHERE id = ?", otherAdmin);
    expect(role?.role).toBe("admin");
  });

  test("without a password the bootstrap does nothing", async () => {
    const result = await bootstrapAdministrator({ email: "davidayodele847@gmail.com", password: "" });
    expect(result).toMatchObject({ skipped: true, reason: "no_password" });
    const count = await getDb().get<{ c: number }>("SELECT COUNT(*) AS c FROM users");
    expect(Number(count?.c)).toBe(0);
  });
});

describe("email verification gate", () => {
  test("an unverified account gets a pending session but no normal authenticated access", async () => {
    const emails = captureEmails();
    const app = makeApp();
    const reg = await api(app, "POST", "/api/auth/register", {
      body: { email: "pending@example.test", name: "Pending", password: "pending-pass-123" },
      headers: { "x-forwarded-for": "10.120.0.1" },
    });
    expect(reg.status).toBe(201);
    const body = (await reg.json()) as { user: { emailVerified: boolean } };
    expect(body.user.emailVerified).toBe(false);
    const cookie = (reg.headers.get("set-cookie") ?? "").split(";")[0]!;
    const pending = { id: "", email: "pending@example.test", cookie, role: "user" as const };

    const me = await api(app, "GET", "/api/auth/me", { user: pending });
    expect(me.status).toBe(200);
    expect(((await me.json()) as { user: { emailVerified: boolean } }).user.emailVerified).toBe(false);

    const blocked = await api(app, "GET", "/api/instances", { user: pending });
    expect(blocked.status).toBe(403);
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe("email_verification_required");

    const verification = emails.find((m) => m.to === "pending@example.test" && m.subject.toLowerCase().includes("verify"))!;
    const verify = await api(app, "POST", "/api/auth/verify-email", {
      body: { token: tokenFromLink(verification, "verify-email") },
      headers: { "x-forwarded-for": "10.120.0.2" },
    });
    expect(verify.status).toBe(200);
    const allowed = await api(app, "GET", "/api/instances", { user: pending });
    expect(allowed.status).toBe(200);
  });
});

describe("admin account states, restrictions and audit", () => {
  test("ban, unban, suspend, restore and session revocation work with audit reasons", async () => {
    const app = makeApp();
    const admin = await createUser(app, { email: "admin@example.test", role: "admin" });
    const target = await createUser(app, { email: "member@example.test", password: "member-pass-123" });

    const ban = await api(app, "POST", `/api/admin/users/${target.id}/status`, {
      user: admin,
      body: { status: "banned", reason: "Abuse report" },
    });
    expect(ban.status).toBe(200);
    expect(((await ban.json()) as { user: { accountStatus: string } }).user.accountStatus).toBe("banned");
    expect((await api(app, "GET", "/api/instances", { user: target })).status).toBe(401);
    const bannedLogin = await api(app, "POST", "/api/auth/login", {
      body: { email: target.email, password: "member-pass-123" },
      headers: { "x-forwarded-for": "10.121.0.1" },
    });
    expect(bannedLogin.status).toBe(403);
    expect(((await bannedLogin.json()) as { error: { code: string } }).error.code).toBe("account_banned");
    const banAudit = await auditFor("admin.user.ban", target.id);
    expect(banAudit?.actor_email).toBe(admin.email);
    expect(JSON.parse(banAudit!.meta).reason).toBe("Abuse report");

    const unban = await api(app, "POST", `/api/admin/users/${target.id}/status`, {
      user: admin,
      body: { status: "active", reason: "Appeal accepted" },
    });
    expect(unban.status).toBe(200);
    const login = await api(app, "POST", "/api/auth/login", {
      body: { email: target.email, password: "member-pass-123" },
      headers: { "x-forwarded-for": "10.121.0.2" },
    });
    expect(login.status).toBe(200);
    const newCookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    const restored = { ...target, cookie: newCookie };
    expect((await api(app, "GET", "/api/instances", { user: restored })).status).toBe(200);

    const suspend = await api(app, "POST", `/api/admin/users/${target.id}/status`, {
      user: admin,
      body: { status: "suspended", reason: "Payment investigation", durationDays: 2 },
    });
    expect(suspend.status).toBe(200);
    const suspended = (await suspend.json()) as { user: { suspendedUntil: number | null } };
    expect(suspended.user.suspendedUntil).toBeGreaterThan(Date.now());
    expect((await api(app, "GET", "/api/instances", { user: restored })).status).toBe(401);
    const suspendedLogin = await api(app, "POST", "/api/auth/login", {
      body: { email: target.email, password: "member-pass-123" },
      headers: { "x-forwarded-for": "10.121.0.3" },
    });
    expect(suspendedLogin.status).toBe(403);
    expect(((await suspendedLogin.json()) as { error: { code: string } }).error.code).toBe("account_suspended");

    // A timed suspension ends automatically once its end timestamp passes.
    await getDb().run(
      "UPDATE users SET suspended_until = ? WHERE id = ?",
      Date.now() - 1000,
      target.id,
    );
    const afterExpiry = await api(app, "POST", "/api/auth/login", {
      body: { email: target.email, password: "member-pass-123" },
      headers: { "x-forwarded-for": "10.121.0.4" },
    });
    expect(afterExpiry.status).toBe(200);

    const restore = await api(app, "POST", `/api/admin/users/${target.id}/status`, {
      user: admin,
      body: { status: "active", reason: "Investigation finished" },
    });
    expect(restore.status).toBe(200);
  });

  test("permission restrictions block only the restricted server actions and can be restored", async () => {
    const app = makeApp();
    const admin = await createUser(app, { email: "admin2@example.test", role: "admin" });
    const target = await createUser(app, { email: "restricted@example.test" });

    const restrict = await api(app, "PATCH", `/api/admin/users/${target.id}/restrictions`, {
      user: admin,
      body: { restrictions: ["tournament.create"], reason: "Temporary restriction" },
    });
    expect(restrict.status).toBe(200);
    expect(((await restrict.json()) as { user: { restrictions: string[] } }).user.restrictions).toEqual(["tournament.create"]);

    // The account keeps normal login/read access.
    expect((await api(app, "GET", "/api/instances", { user: target })).status).toBe(200);
    const blocked = await api(app, "POST", "/api/instances", {
      user: target,
      body: { name: "Blocked Cup", slug: "blocked-cup", rounds: 3 },
    });
    expect(blocked.status).toBe(403);
    expect(((await blocked.json()) as { error: { code: string; details: { permission: string } } }).error).toMatchObject({
      code: "permission_restricted",
      details: { permission: "tournament.create" },
    });
    const audit = await auditFor("admin.user.restrictions", target.id);
    expect(JSON.parse(audit!.meta)).toMatchObject({ restrictions: ["tournament.create"], reason: "Temporary restriction" });

    const restore = await api(app, "DELETE", `/api/admin/users/${target.id}/restrictions`, { user: admin });
    expect(restore.status).toBe(200);
    const after = await api(app, "POST", "/api/instances", {
      user: target,
      body: { name: "Allowed Cup", slug: "allowed-cup", rounds: 3 },
    });
    expect(after.status).not.toBe(403);
    const restoreAudit = await auditFor("admin.user.restore_permissions", target.id);
    expect(restoreAudit).not.toBeNull();
  });

  test("administrators cannot remove their own access or the last active administrator", async () => {
    const app = makeApp();
    const admin = await createUser(app, { email: "admin3@example.test", role: "admin" });
    const selfDemote = await api(app, "PATCH", `/api/admin/users/${admin.id}`, { user: admin, body: { role: "user" } });
    expect(selfDemote.status).toBe(403);
    const selfBan = await api(app, "POST", `/api/admin/users/${admin.id}/status`, {
      user: admin,
      body: { status: "banned", reason: "test" },
    });
    expect(selfBan.status).toBe(403);
    const selfSuspend = await api(app, "POST", `/api/admin/users/${admin.id}/status`, {
      user: admin,
      body: { status: "suspended", reason: "test" },
    });
    expect(selfSuspend.status).toBe(403);
    const selfDisable = await api(app, "PATCH", `/api/admin/users/${admin.id}`, {
      user: admin,
      body: { disabled: true, reason: "test" },
    });
    expect(selfDisable.status).toBe(403);

    // A second admin row that is not active must not be treated as an active
    // fallback administrator; demoting it would leave the system with one
    // active admin only through an invalid state transition, so the guard
    // protects the last active admin.
    const inactiveAdmin = await insertUserDirect("inactive-admin@example.test", "admin");
    await getDb().run(
      "UPDATE users SET account_status = 'banned', disabled = 1 WHERE id = ?",
      inactiveAdmin,
    );
    const demoteInactive = await api(app, "PATCH", `/api/admin/users/${inactiveAdmin}`, {
      user: admin,
      body: { role: "user" },
    });
    expect(demoteInactive.status).toBe(403);
  });

  test("ordinary users cannot reach admin account-management endpoints", async () => {
    const app = makeApp();
    const admin = await createUser(app, { email: "admin4@example.test", role: "admin" });
    const user = await createUser(app, { email: "ordinary@example.test", role: "user" });
    for (const path of [
      `/api/admin/users/${admin.id}`,
      "/api/admin/users?q=ordinary",
      "/api/admin/invitations",
    ]) {
      const res = await api(app, "GET", path, { user });
      expect(res.status).toBe(403);
    }
    const change = await api(app, "POST", `/api/admin/users/${admin.id}/status`, {
      user,
      body: { status: "banned", reason: "nope" },
    });
    expect(change.status).toBe(403);
    const invite = await api(app, "POST", "/api/admin/invitations", { user, body: { email: "x@example.test" } });
    expect(invite.status).toBe(403);
  });
});

describe("account invitations", () => {
  test("creates hashed single-use tokens, validates, revokes and refuses expired invitations", async () => {
    const app = makeApp();
    const admin = await createUser(app, { email: "inv-admin@example.test", role: "admin" });
    const expiresAt = Date.now() + 60 * 60 * 1000;
    const created = await createInvitation(app, admin, {
      email: "invitee@example.test",
      label: "Sibling test",
      note: "Complimentary week",
      complimentaryDays: 7,
      expiresAt,
    });
    expect(created.link).toContain("/auth?invite=");
    const rawToken = invitationToken(created.link);
    expect(rawToken.length).toBeGreaterThan(30);
    const row = await getDb().get<{ token_hash: string; email: string; label: string; complimentary_access: number }>(
      "SELECT token_hash, email, label, complimentary_access FROM invitations WHERE id = ?",
      created.id,
    );
    expect(row?.token_hash).not.toBe(rawToken);
    expect(row?.email).toBe("invitee@example.test");
    expect(row?.label).toBe("Sibling test");
    expect(row?.complimentary_access).toBe(1);
    const audit = await auditFor("admin.invitation.create", created.id);
    expect(audit).not.toBeNull();
    expect(audit!.meta).not.toContain(rawToken);

    const valid = await api(app, "POST", "/api/auth/invitation/validate", { body: { token: rawToken } });
    expect(valid.status).toBe(200);
    expect(await valid.json()).toMatchObject({ valid: true, status: "pending", email: "invitee@example.test" });

    const revoke = await api(app, "POST", `/api/admin/invitations/${created.id}/revoke`, { user: admin, body: { reason: "no longer needed" } });
    expect(revoke.status).toBe(200);
    const afterRevoke = await api(app, "POST", "/api/auth/invitation/validate", { body: { token: rawToken } });
    expect(await afterRevoke.json()).toMatchObject({ valid: false, status: "revoked" });
    const acceptRevoked = await api(app, "POST", "/api/auth/accept-invitation", {
      body: { token: rawToken, name: "Invitee", password: "invitee-pass-123" },
    });
    expect(acceptRevoked.status).toBe(409);

    const expired = await createInvitation(app, admin, { email: "old@example.test" });
    await getDb().run("UPDATE invitations SET expires_at = ? WHERE id = ?", Date.now() - 1000, expired.id);
    const expiredToken = invitationToken(expired.link);
    const validation = await api(app, "POST", "/api/auth/invitation/validate", { body: { token: expiredToken } });
    expect(await validation.json()).toMatchObject({ valid: false, status: "expired" });
    const acceptExpired = await api(app, "POST", "/api/auth/accept-invitation", {
      body: { token: expiredToken, name: "Old", password: "old-pass-12345" },
    });
    expect(acceptExpired.status).toBe(409);
  });

  test("accepting a bound invitation creates the account, establishes a session, applies the entitlement and is single-use", async () => {
    const emails = captureEmails();
    const app = makeApp();
    const admin = await createUser(app, { email: "inv-admin2@example.test", role: "admin" });
    const created = await createInvitation(app, admin, {
      email: "newinvite@example.test",
      label: "Complimentary 5 days",
      complimentaryDays: 5,
      expiresAt: Date.now() + 24 * 60 * 60 * 1000,
    });
    const token = invitationToken(created.link);
    const accepted = await api(app, "POST", "/api/auth/accept-invitation", {
      body: { token, name: "New Invitee", password: "new-invitee-pass" },
      headers: { "x-forwarded-for": "10.122.0.1" },
    });
    expect(accepted.status).toBe(201);
    const body = (await accepted.json()) as {
      user: { id: string; email: string; emailVerified: boolean };
      created: boolean;
      complimentaryDays: number;
      entitlementExpiresAt: number;
      emailVerification: { sent: boolean; emailConfigured: boolean };
    };
    expect(body.created).toBe(true);
    expect(body.user.email).toBe("newinvite@example.test");
    expect(body.user.emailVerified).toBe(false);
    expect(body.complimentaryDays).toBe(5);
    expect(body.entitlementExpiresAt).toBeGreaterThan(Date.now() + 4 * 24 * 60 * 60 * 1000);
    expect(body.emailVerification).toMatchObject({ sent: true, emailConfigured: true });
    const cookie = (accepted.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect(cookie).toContain("lintel_session=");
    const invitee = { id: body.user.id, email: "newinvite@example.test", cookie, role: "user" as const };

    const invRow = await getDb().get<{ used_at: number | null; used_by_user_id: string | null }>(
      "SELECT used_at, used_by_user_id FROM invitations WHERE id = ?",
      created.id,
    );
    expect(invRow?.used_at).toBeGreaterThan(0);
    expect(invRow?.used_by_user_id).toBe(body.user.id);

    // The complimentary entitlement is stored in the normal billing table.
    const sub = await getDb().get<{ source: string; status: string; amount_minor: number; grant_expires_at: number; granted_by: string }>(
      "SELECT source, status, amount_minor, grant_expires_at, granted_by FROM billing_subscriptions WHERE user_id = ?",
      body.user.id,
    );
    expect(sub?.source).toBe("complimentary");
    expect(sub?.status).toBe("active");
    expect(Number(sub?.amount_minor)).toBe(0);
    expect(sub?.granted_by).toBe(admin.id);

    // Verification is still required before normal access, and the accept link is single-use.
    expect((await api(app, "GET", "/api/instances", { user: invitee })).status).toBe(403);
    const verifyEmail = emails.find((m) => m.to === "newinvite@example.test" && m.subject.toLowerCase().includes("verify"))!;
    expect(verifyEmail).toBeTruthy();
    const secondAccept = await api(app, "POST", "/api/auth/accept-invitation", {
      body: { token, name: "Again", password: "another-pass-123" },
      headers: { "x-forwarded-for": "10.122.0.2" },
    });
    expect(secondAccept.status).toBe(409);
    const verify = await api(app, "POST", "/api/auth/verify-email", {
      body: { token: tokenFromLink(verifyEmail, "verify-email") },
      headers: { "x-forwarded-for": "10.122.0.3" },
    });
    expect(verify.status).toBe(200);
    const access = await api(app, "GET", "/api/billing/access", { user: invitee });
    expect(access.status).toBe(200);
    expect(await access.json()).toMatchObject({
      active: true,
      entitlements: { planId: "complimentary", paid: true },
    });

    // Once the configured duration passes, the complimentary entitlement ends.
    await getDb().run(
      "UPDATE billing_subscriptions SET grant_expires_at = ? WHERE user_id = ?",
      Date.now() - 1000,
      body.user.id,
    );
    const expiredAccess = await api(app, "GET", "/api/billing/access", { user: invitee });
    expect(await expiredAccess.json()).toMatchObject({ active: false, entitlements: { planId: "free" } });
  });

  test("associates an existing eligible account only after proving its password, and supports unrestricted invitations", async () => {
    const emails = captureEmails();
    const app = makeApp();
    const admin = await createUser(app, { email: "inv-admin3@example.test", role: "admin" });
    const existing = await createUser(app, { email: "existing-invitee@example.test", password: "existing-pass-123" });
    const bound = await createInvitation(app, admin, {
      email: existing.email,
      complimentaryDays: 0,
      expiresAt: Date.now() + 24 * 60 * 60 * 1000,
    });
    const boundToken = invitationToken(bound.link);

    const wrong = await api(app, "POST", "/api/auth/accept-invitation", {
      body: { token: boundToken, email: existing.email, name: "Existing", password: "wrong-password" },
      headers: { "x-forwarded-for": "10.123.0.1" },
    });
    expect(wrong.status).toBe(401);
    const stillPending = await getDb().get<{ used_at: number | null }>(
      "SELECT used_at FROM invitations WHERE id = ?",
      bound.id,
    );
    expect(stillPending?.used_at).toBeNull();

    const accepted = await api(app, "POST", "/api/auth/accept-invitation", {
      body: { token: boundToken, email: existing.email, name: "Ignored", password: "existing-pass-123" },
      headers: { "x-forwarded-for": "10.123.0.2" },
    });
    expect(accepted.status).toBe(201);
    const acceptedBody = (await accepted.json()) as {
      user: { id: string; emailVerified: boolean };
      created: boolean;
      entitlementExpiresAt: number | null;
    };
    expect(acceptedBody.created).toBe(false);
    expect(acceptedBody.user.id).toBe(existing.id);
    expect(acceptedBody.user.emailVerified).toBe(true);
    expect(acceptedBody.entitlementExpiresAt).toBeNull();
    const existingCount = await getDb().get<{ c: number }>("SELECT COUNT(*) AS c FROM users WHERE lower(email) = ?", existing.email);
    expect(Number(existingCount?.c)).toBe(1);
    const cookie = (accepted.headers.get("set-cookie") ?? "").split(";")[0]!;
    const sub = await getDb().get<{ source: string; grant_expires_at: number | null }>(
      "SELECT source, grant_expires_at FROM billing_subscriptions WHERE user_id = ?",
      existing.id,
    );
    expect(sub?.source).toBe("complimentary");
    expect(sub?.grant_expires_at).toBeNull();
    const verifiedAccess = await api(app, "GET", "/api/billing/access", {
      user: { ...existing, cookie },
    });
    expect(await verifiedAccess.json()).toMatchObject({ active: true, entitlements: { planId: "complimentary" } });

    // Unrestricted invitation: no bound email; the recipient supplies one.
    const open = await createInvitation(app, admin, {
      label: "Open link",
      complimentaryDays: 3,
      expiresAt: Date.now() + 24 * 60 * 60 * 1000,
    });
    const openToken = invitationToken(open.link);
    const openValidation = await api(app, "POST", "/api/auth/invitation/validate", { body: { token: openToken } });
    expect(await openValidation.json()).toMatchObject({ valid: true, email: null });
    const openAccepted = await api(app, "POST", "/api/auth/accept-invitation", {
      body: { token: openToken, email: "open-claimant@example.test", name: "Open Claimant", password: "open-pass-12345" },
      headers: { "x-forwarded-for": "10.123.0.3" },
    });
    expect(openAccepted.status).toBe(201);
    const openBody = (await openAccepted.json()) as { user: { id: string; email: string }; created: boolean };
    expect(openBody.created).toBe(true);
    expect(openBody.user.email).toBe("open-claimant@example.test");
    const openEmail = emails.find((m) => m.to === "open-claimant@example.test")!;
    expect(openEmail).toBeTruthy();
    const openVerify = await api(app, "POST", "/api/auth/verify-email", {
      body: { token: tokenFromLink(openEmail, "verify-email") },
      headers: { "x-forwarded-for": "10.123.0.4" },
    });
    expect(openVerify.status).toBe(200);
  });
});

describe("admin complimentary access", () => {
  test("grants timed or no-expiry access through billing and revokes it", async () => {
    const app = makeApp();
    const admin = await createUser(app, { email: "comp-admin@example.test", role: "admin" });
    const target = await createUser(app, { email: "comp-user@example.test" });

    const timed = await api(app, "POST", `/api/admin/users/${target.id}/complimentary`, {
      user: admin,
      body: { days: 10, reason: "Community helper" },
    });
    expect(timed.status).toBe(200);
    const timedBody = (await timed.json()) as { expiresAt: number; subscription: { planId: string; active: boolean } };
    expect(timedBody.expiresAt).toBeGreaterThan(Date.now() + 9 * 24 * 60 * 60 * 1000);
    expect(timedBody.subscription).toMatchObject({ planId: "complimentary", active: true });
    const audit = await auditFor("admin.user.complimentary_grant", target.id);
    expect(JSON.parse(audit!.meta).reason).toBe("Community helper");

    const revoke = await api(app, "DELETE", `/api/admin/users/${target.id}/complimentary`, { user: admin });
    expect(revoke.status).toBe(200);
    expect(((await revoke.json()) as { subscription: { active: boolean } }).subscription.active).toBe(false);
    expect((await api(app, "GET", "/api/billing/access", { user: target }).then((r) => r.json()))).toMatchObject({
      active: false,
      entitlements: { planId: "free" },
    });

    const openEnded = await api(app, "POST", `/api/admin/users/${target.id}/complimentary`, {
      user: admin,
      body: { days: null, reason: "No expiry" },
    });
    expect(openEnded.status).toBe(200);
    const openBody = (await openEnded.json()) as { expiresAt: number | null };
    expect(openBody.expiresAt).toBeNull();
    expect((await api(app, "GET", "/api/billing/access", { user: target }).then((r) => r.json()))).toMatchObject({
      active: true,
      entitlements: { planId: "complimentary" },
    });
    const revokeAudit = await auditFor("admin.user.complimentary_revoke", target.id);
    expect(revokeAudit).not.toBeNull();
  });
});
