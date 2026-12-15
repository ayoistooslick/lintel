import { beforeEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { api, createUser, freshDb, makeApp } from "./helpers";
import { config } from "../../src/server/config";
import { createInstanceRow, getInstance, updateInstance } from "../../src/server/instances/service";
import { enqueueJob } from "../../src/server/jobs/queue";
import { getDb } from "../../src/server/db";

async function createDeployedInstance(userId: string, slug: string) {
  const instance = await createInstanceRow({
    userId,
    name: "Test Tournament",
    slug,
    version: config.defaultTabbycatVersion,
    rounds: 4,
    dir: path.join(config.instancesDir, slug),
  });
  await updateInstance(instance.id, { status: "running", pid: 12345, health_status: "healthy" });
  return (await getInstance(instance.id))!;
}

describe("authorization", () => {
  beforeEach(async () => await freshDb());

  test("users cannot see or act on another user's instance", async () => {
    const app = makeApp();
    const alice = await createUser(app, { email: "alice@example.test" });
    const bob = await createUser(app, { email: "bob@example.test" });
    const instance = await createDeployedInstance(alice.id, "alice-tourn");

    const list = await api(app, "GET", "/api/instances", { user: bob });
    const listBody = (await list.json()) as { instances: unknown[] };
    expect(listBody.instances.length).toBe(0);

    const detail = await api(app, "GET", `/api/instances/${instance.id}`, { user: bob });
    expect(detail.status).toBe(403);

    const action = await api(app, "POST", `/api/instances/${instance.id}/actions`, {
      user: bob,
      body: { action: "stop" },
    });
    expect(action.status).toBe(403);

    const del = await api(app, "DELETE", `/api/instances/${instance.id}`, {
      user: bob,
      body: { confirm: "alice-tourn" },
    });
    expect(del.status).toBe(403);

    // Reading or resetting someone else's Tabbycat credentials, reading its
    // settings, or creating a setup request for it must all be refused.
    const creds = await api(app, "GET", `/api/instances/${instance.id}/tabbycat-credentials`, { user: bob });
    expect(creds.status).toBe(403);
    const rotate = await api(app, "POST", `/api/instances/${instance.id}/tabbycat-credentials/rotate`, {
      user: bob,
    });
    expect(rotate.status).toBe(403);
    const verify = await api(app, "POST", `/api/instances/${instance.id}/tabbycat-credentials/verify`, {
      user: bob,
    });
    expect(verify.status).toBe(403);
    // Automatic login endpoints are gone, not merely hidden from the UI.
    const autoSignIn = await api(app, "POST", `/api/instances/${instance.id}/tabbycat-session`, { user: bob });
    expect(autoSignIn.status).toBe(404);
    const autoOpen = await api(app, "POST", `/api/instances/${instance.id}/tabbycat-open`, { user: bob });
    expect(autoOpen.status).toBe(404);
    const settings = await api(app, "GET", `/api/instances/${instance.id}/tournament-settings`, { user: bob });
    expect(settings.status).toBe(403);
    const setup = await api(app, "POST", `/api/instances/${instance.id}/setup/requests`, {
      user: bob,
      body: { kind: "configure", changes: [] },
    });
    expect(setup.status).toBe(403);
  });

  test("admins can inspect any instance but role changes cannot self-demote", async () => {
    const app = makeApp();
    const admin = await createUser(app, { email: "root@example.test", role: "admin" });
    const user = await createUser(app, { email: "member@example.test" });
    const instance = await createDeployedInstance(user.id, "member-tourn");

    const detail = await api(app, "GET", `/api/instances/${instance.id}`, { user: admin });
    expect(detail.status).toBe(200);

    const selfDemote = await api(app, "PATCH", `/api/admin/users/${admin.id}`, {
      user: admin,
      body: { role: "user" },
    });
    expect(selfDemote.status).toBe(403);

    const selfDisable = await api(app, "PATCH", `/api/admin/users/${admin.id}`, {
      user: admin,
      body: { disabled: true },
    });
    expect(selfDisable.status).toBe(403);

    const promote = await api(app, "PATCH", `/api/admin/users/${user.id}`, {
      user: admin,
      body: { role: "admin" },
    });
    expect(promote.status).toBe(200);
    const row = await getDb().query("SELECT role FROM users WHERE id = ?").get(user.id) as { role: string };
    expect(row.role).toBe("admin");
  });

  test("ordinary users cannot reach admin endpoints", async () => {
    const app = makeApp();
    // The first account bootstraps as admin; pin this one to the user role.
    const user = await createUser(app, { email: "plain@example.test", role: "user" });
    for (const path of ["/api/admin/overview", "/api/admin/users", "/api/admin/system", "/api/admin/audit", "/api/admin/jobs"]) {
      const res = await api(app, "GET", path, { user });
      expect(res.status).toBe(403);
    }
  });

  test("non-admins cannot elevate themselves through profile updates", async () => {
    const app = makeApp();
    // The first account bootstraps as admin; pin this one to the user role.
    const user = await createUser(app, { email: "sneaky@example.test", role: "user" });
    const res = await api(app, "PATCH", "/api/account", { user, body: { name: "New Name", role: "admin" } });
    expect(res.status).toBe(200);
    const row = await getDb().query("SELECT role, name FROM users WHERE id = ?").get(user.id) as { role: string; name: string };
    expect(row.role).toBe("user");
    expect(row.name).toBe("New Name");
  });

  test("job details are restricted to their owner", async () => {
    const app = makeApp();
    const alice = await createUser(app, { email: "j1@example.test" });
    const bob = await createUser(app, { email: "j2@example.test" });
    const instance = await createDeployedInstance(alice.id, "jobs-tourn");
    const job = await enqueueJob({ type: "instance.restart", ownerId: alice.id, instanceId: instance.id });
    const asOwner = await api(app, "GET", `/api/jobs/${job.id}`, { user: alice });
    expect(asOwner.status).toBe(200);
    const asOther = await api(app, "GET", `/api/jobs/${job.id}`, { user: bob });
    expect(asOther.status).toBe(403);
  });

  test("cross-origin state-changing requests are rejected", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: "csrf@example.test" });
    const res = await app.request("/api/instances", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        cookie: user.cookie,
        origin: "https://evil.example",
        host: "localhost:3000",
      },
      body: JSON.stringify({ name: "x", slug: "csrf-test" }),
    });
    expect(res.status).toBe(403);
  });
});
