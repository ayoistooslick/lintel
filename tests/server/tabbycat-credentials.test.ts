import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { api, createUser, freshDb, makeApp } from "./helpers";
import { config } from "../../src/server/config";
import { getDb } from "../../src/server/db";
import { createInstanceRow, getInstance, updateInstance } from "../../src/server/instances/service";
import {
  decryptTabbycatPassword,
  encryptTabbycatPassword,
  generateTabbycatPassword,
  generateUniqueTabbycatPassword,
  getStoredTabbycatPassword,
  tabbycatLoginUrl,
  TabbycatCredentialError,
} from "../../src/server/tabbycat/credentials";
import { ensureTabbycatAdmin, verifyTabbycatAdminCredentials } from "../../src/server/tabbycat/admin";
import { venvDir } from "../../src/server/tabbycat/prepare";

const createdDirs: string[] = [];
const originalBundleDir = process.env.LINTEL_TABBYCAT_BUNDLE_DIR;

/**
 * A stand-in Python executable that behaves like the Tabbycat helper for the
 * credential actions. It stores the password in a file only this test reads,
 * so a rotation can be proven to update the "Tabbycat account" rather than
 * just the Lintel row.
 */
function installFakeTabbycatPython(version: string): { passwordFile: string; userFile: string } {
  const bin = path.join(venvDir(version), "bin");
  mkdirSync(bin, { recursive: true });
  const passwordFile = path.join(bin, "fake-password.txt");
  const userFile = path.join(bin, "fake-user.txt");
  const script = `#!/bin/sh
cat >/dev/null
action="$2"
username="$LINTEL_ADMIN_USERNAME"
password="$LINTEL_ADMIN_PASSWORD"
saved_password=""
saved_user=""
[ -f ${JSON.stringify(passwordFile)} ] && saved_password=$(cat ${JSON.stringify(passwordFile)})
[ -f ${JSON.stringify(userFile)} ] && saved_user=$(cat ${JSON.stringify(userFile)})
if [ "$action" = "ensure" ] || [ "$action" = "rotate_password" ]; then
  created=false
  [ "$saved_user" != "$username" ] && created=true
  printf '%s' "$password" > ${JSON.stringify(passwordFile)}
  printf '%s' "$username" > ${JSON.stringify(userFile)}
  rotated=false
  [ "$action" = "rotate_password" ] && rotated=true
  printf 'LINTEL_ADMIN_JSON:{"ok":true,"username":"%s","created":%s,"rotated":%s}\\n' "$username" "$created" "$rotated"
elif [ "$action" = "verify" ]; then
  exists=false
  matches=false
  [ "$saved_user" = "$username" ] && [ -n "$saved_password" ] && exists=true
  [ "$exists" = "true" ] && [ "$saved_password" = "$password" ] && matches=true
  if [ "$exists" = "true" ] && [ "$matches" = "true" ]; then
    printf 'LINTEL_ADMIN_JSON:{"ok":true,"username":"%s","accountExists":true,"passwordMatches":true,"isActive":true,"isStaff":true,"isSuperuser":true,"canManageDatabase":true,"error":""}\\n' "$username"
  else
    printf 'LINTEL_ADMIN_JSON:{"ok":false,"username":"%s","accountExists":%s,"passwordMatches":false,"isActive":false,"isStaff":false,"isSuperuser":false,"canManageDatabase":false,"error":"Fake Tabbycat rejected the stored credentials."}\\n' "$username" "$exists"
  fi
else
  printf 'LINTEL_ADMIN_JSON:{"ok":false,"error":"Unknown action"}\\n'
fi
`;
  const pythonPath = path.join(bin, "python");
  writeFileSync(pythonPath, script);
  chmodSync(pythonPath, 0o755);
  createdDirs.push(bin);
  return { passwordFile, userFile };
}

async function makeInstance(userId: string, slug: string) {
  const dir = path.join(config.instancesDir, `cred-${slug}`);
  mkdirSync(path.join(dir, "code", "tabbycat"), { recursive: true });
  createdDirs.push(dir);
  return createInstanceRow({
    userId,
    name: "Credential Test",
    slug,
    version: config.defaultTabbycatVersion,
    rounds: 4,
    dir,
  });
}

describe("Tabbycat credentials", () => {
  beforeEach(async () => {
    await freshDb();
    process.env.LINTEL_TABBYCAT_BUNDLE_DIR = "";
  });

  afterEach(() => {
    if (originalBundleDir === undefined) delete process.env.LINTEL_TABBYCAT_BUNDLE_DIR;
    else process.env.LINTEL_TABBYCAT_BUNDLE_DIR = originalBundleDir;
    while (createdDirs.length > 0) rmSync(createdDirs.pop()!, { recursive: true, force: true });
  });

  test("generates strong unique passwords and encrypts them with a unique nonce", async () => {
    const first = generateTabbycatPassword();
    const second = generateTabbycatPassword();
    expect(first.length).toBeGreaterThanOrEqual(32);
    expect(first).not.toBe(second);
    expect(first).not.toMatch(/[+/=]/);

    const encrypted = encryptTabbycatPassword(first);
    const encryptedAgain = encryptTabbycatPassword(first);
    expect(encrypted).not.toContain(first);
    expect(encrypted).not.toBe(encryptedAgain);
    expect(decryptTabbycatPassword(encrypted)).toBe(first);
    expect(decryptTabbycatPassword(encryptedAgain)).toBe(first);

    const app = makeApp();
    const owner = await createUser(app, { email: "unique-owner-one@example.test" });
    const otherOwner = await createUser(app, { email: "unique-owner-two@example.test" });
    const one = await makeInstance(owner.id, "unique-one");
    const two = await makeInstance(otherOwner.id, "unique-two");
    await updateInstance(one.id, { admin_username: one.slug, admin_password_enc: encryptTabbycatPassword(first) });
    const next = await generateUniqueTabbycatPassword(two.id);
    expect(next).not.toBe(first);
    expect(decryptTabbycatPassword(encryptTabbycatPassword(next))).toBe(next);
  });

  test("missing credentials return a real error and repair/rotation updates the account and encrypted row", async () => {
    const version = config.defaultTabbycatVersion;
    const { passwordFile, userFile } = installFakeTabbycatPython(version);
    const app = makeApp();
    const owner = await createUser(app, { email: "repair-owner@example.test" });
    const instance = await makeInstance(owner.id, "repair-cup");
    await updateInstance(instance.id, { status: "running", pid: process.pid });

    // Missing credential: the endpoint fails truthfully and public DTOs do not
    // expose any password field.
    const missing = await api(app, "GET", `/api/instances/${instance.id}/tabbycat-credentials`, { user: owner });
    expect(missing.status).toBe(409);
    expect(await missing.text()).toContain("No Tabbycat password is stored");

    const detail = await api(app, "GET", `/api/instances/${instance.id}`, { user: owner });
    const detailText = await detail.text();
    expect(detailText).not.toContain("password");
    const list = await api(app, "GET", "/api/instances", { user: owner });
    expect(await list.text()).not.toContain("password");
    expect(tabbycatLoginUrl(instance)).toMatch(/accounts\/login\/$/);

    // Repair: rotate endpoint creates the actual fake Tabbycat account with
    // username = slug, verifies it, and stores the encrypted password.
    const rotated = await api(app, "POST", `/api/instances/${instance.id}/tabbycat-credentials/rotate`, {
      user: owner,
    });
    expect(rotated.status).toBe(200);
    const body = (await rotated.json()) as { username: string; password: string; loginUrl: string; verified: boolean };
    expect(body.username).toBe(instance.slug);
    expect(body.verified).toBe(true);
    expect(body.password.length).toBeGreaterThanOrEqual(32);
    expect(body.loginUrl).toMatch(/accounts\/login\/$/);
    expect(readFileSync(passwordFile, "utf8")).toBe(body.password);
    expect(readFileSync(userFile, "utf8")).toBe(instance.slug);

    const row = (await getInstance(instance.id))!;
    expect(row.admin_username).toBe(instance.slug);
    expect(row.admin_password_enc).toBeTruthy();
    expect(row.admin_password_enc).not.toContain(body.password);
    expect(getStoredTabbycatPassword(row)).toBe(body.password);
    expect((await verifyTabbycatAdminCredentials(row, body.password)).ok).toBe(true);

    // Authenticated owner can retrieve the real stored password, no-store.
    const got = await api(app, "GET", `/api/instances/${instance.id}/tabbycat-credentials`, { user: owner });
    expect(got.status).toBe(200);
    expect(got.headers.get("cache-control")).toContain("no-store");
    expect(await got.json()).toMatchObject({
      slug: instance.slug,
      username: instance.slug,
      password: body.password,
      loginUrl: body.loginUrl,
    });

    // A second rotation replaces both the actual account and stored value.
    const rotatedAgain = await api(app, "POST", `/api/instances/${instance.id}/tabbycat-credentials/rotate`, {
      user: owner,
    });
    const second = (await rotatedAgain.json()) as { password: string };
    expect(second.password).not.toBe(body.password);
    expect(readFileSync(passwordFile, "utf8")).toBe(second.password);
    expect(getStoredTabbycatPassword((await getInstance(instance.id))!)).toBe(second.password);

    // A corrupted encrypted value is a real error, not a pretend password.
    await getDb().run("UPDATE instances SET admin_password_enc = 'not-valid-ciphertext' WHERE id = ?", instance.id);
    const corrupted = await api(app, "GET", `/api/instances/${instance.id}/tabbycat-credentials`, { user: owner });
    expect(corrupted.status).toBe(409);
    expect(await corrupted.text()).toContain("cannot be read");
    expect(() => getStoredTabbycatPassword({ ...instance, admin_password_enc: "not-valid-ciphertext" }))
      .toThrow(TabbycatCredentialError);
  });

  test("provisioning preserves an existing credential and rejects a missing one instead of replacing it", async () => {
    const version = config.defaultTabbycatVersion;
    const { passwordFile } = installFakeTabbycatPython(version);
    const app = makeApp();
    const owner = await createUser(app, { email: "ensure-owner@example.test" });
    const instance = await makeInstance(owner.id, "ensure-cup");
    const stored = generateTabbycatPassword();
    const encrypted = encryptTabbycatPassword(stored);
    await updateInstance(instance.id, { admin_username: instance.slug, admin_password_enc: encrypted });

    const row = (await getInstance(instance.id))!;
    const existingPassword = getStoredTabbycatPassword(row);
    const admin = await ensureTabbycatAdmin(row, existingPassword);
    expect(admin.username).toBe(instance.slug);
    expect(admin.password).toBe(stored);
    // The encrypted database value was not rewritten by provisioning.
    expect((await getInstance(instance.id))!.admin_password_enc).toBe(encrypted);
    expect(readFileSync(passwordFile, "utf8")).toBe(stored);
    expect((await verifyTabbycatAdminCredentials(row, stored)).ok).toBe(true);
    expect((await verifyTabbycatAdminCredentials(row, generateTabbycatPassword())).passwordMatches).toBe(false);
  });

  test("owner-only access and response secrecy", async () => {
    const app = makeApp();
    const owner = await createUser(app, { email: "owner-creds@example.test" });
    const stranger = await createUser(app, { email: "stranger-creds@example.test" });
    const instance = await makeInstance(owner.id, "owner-cup");
    const password = generateTabbycatPassword();
    await updateInstance(instance.id, {
      admin_username: instance.slug,
      admin_password_enc: encryptTabbycatPassword(password),
    });
    const anonymous = await api(app, "GET", `/api/instances/${instance.id}/tabbycat-credentials`);
    expect(anonymous.status).toBe(401);
    const forbidden = await api(app, "GET", `/api/instances/${instance.id}/tabbycat-credentials`, {
      user: stranger,
    });
    expect(forbidden.status).toBe(403);
    expect(await forbidden.text()).not.toContain(password);
    const ownerRes = await api(app, "GET", `/api/instances/${instance.id}/tabbycat-credentials`, { user: owner });
    expect(ownerRes.status).toBe(200);
    expect((await ownerRes.json()) as { password: string }).toMatchObject({ password });
    expect(existsSync(path.join(config.instancesDir, "owner-cup"))).toBe(false);
  });
});
