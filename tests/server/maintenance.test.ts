import { beforeEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { activateSubscription, api, createUser, freshDb, makeApp } from "./helpers";
import { config } from "../../src/server/config";
import { createInstanceRow, getInstance, updateInstance } from "../../src/server/instances/service";
import { getDb, now } from "../../src/server/db";

async function runningInstance(userId: string, slug: string) {
  const instance = await createInstanceRow({
    userId,
    name: "Maintenance Tourney",
    slug,
    version: config.defaultTabbycatVersion,
    rounds: 4,
    dir: path.join(config.instancesDir, slug),
  });
  await updateInstance(instance.id, { status: "running", pid: 4242, health_status: "healthy" });
  return (await getInstance(instance.id))!;
}

async function insertBackup(input: {
  instanceId: string;
  userId: string;
  status?: "creating" | "available" | "failed" | "deleted";
}) {
  const id = `bkp_test_${Math.random().toString(36).slice(2, 10)}`;
  await getDb().query(
      `INSERT INTO backups (id, instance_id, user_id, job_id, label, kind, status, path, size_bytes,
        sha256, verified, verification_report, tabbycat_version, created_at, deleted_at)
       VALUES (?, ?, ?, NULL, 'test backup', 'manual', ?, NULL, 0, NULL, 0, NULL, ?, ?, NULL)`,
    )
    .run(id, input.instanceId, input.userId, input.status ?? "available", config.defaultTabbycatVersion, now());
  return id;
}

async function jobsOfType(type: string): Promise<number> {
  return (
    await getDb().query("SELECT COUNT(*) AS c FROM jobs WHERE type = ?").get(type) as { c: number }
  ).c;
}

describe("maintenance operation guards", () => {
  beforeEach(async () => await freshDb());

  test("an update requires both a real version and the identifier typed back", async () => {
    const app = makeApp();
    const user = await createUser(app);
    await activateSubscription(user);
    const instance = await runningInstance(user.id, "update-tourn");
    // A second release has to be configured for an update to be possible at all.
    const extra = "v9.9.9-test";
    config.tabbycatVersions.push(extra);
    try {
      const wrongConfirm = await api(app, "POST", `/api/instances/${instance.id}/update`, {
        user,
        body: { targetVersion: extra, confirm: "not-the-identifier" },
      });
      expect(wrongConfirm.status).toBe(400);
      expect(await jobsOfType("maintenance.update")).toBe(0);

      const sameVersion = await api(app, "POST", `/api/instances/${instance.id}/update`, {
        user,
        body: { targetVersion: instance.tabbycat_version, confirm: instance.slug },
      });
      expect(sameVersion.status).toBe(400);

      const unavailable = await api(app, "POST", `/api/instances/${instance.id}/update`, {
        user,
        body: { targetVersion: "v0.0.0-not-real", confirm: instance.slug },
      });
      expect(unavailable.status).toBe(400);
      expect(await jobsOfType("maintenance.update")).toBe(0);

      // A stopped tournament cannot be updated: nothing is queued.
      await updateInstance(instance.id, { status: "stopped" });
      const stopped = await api(app, "POST", `/api/instances/${instance.id}/update`, {
        user,
        body: { targetVersion: extra, confirm: instance.slug },
      });
      expect(stopped.status).toBe(409);
      expect(await jobsOfType("maintenance.update")).toBe(0);

      await updateInstance(instance.id, { status: "running" });
      const ok = await api(app, "POST", `/api/instances/${instance.id}/update`, {
        user,
        body: { targetVersion: extra, confirm: instance.slug },
      });
      expect(ok.status).toBe(201);
      expect(await jobsOfType("maintenance.update")).toBe(1);
    } finally {
      config.tabbycatVersions.splice(config.tabbycatVersions.indexOf(extra), 1);
    }
  });

  test("repeated clicks do not queue the same maintenance job twice", async () => {
    const app = makeApp();
    const user = await createUser(app);
    await activateSubscription(user);
    const instance = await runningInstance(user.id, "dupe-tourn");

    const firstCheck = await api(app, "POST", `/api/instances/${instance.id}/health-check`, { user });
    expect(firstCheck.status).toBe(201);
    const secondCheck = await api(app, "POST", `/api/instances/${instance.id}/health-check`, { user });
    expect(secondCheck.status).toBe(409);
    expect(await jobsOfType("maintenance.health_check")).toBe(1);

    const firstBackup = await api(app, "POST", `/api/instances/${instance.id}/backups`, { user });
    expect(firstBackup.status).toBe(201);
    const secondBackup = await api(app, "POST", `/api/instances/${instance.id}/backups`, { user });
    expect(secondBackup.status).toBe(409);
    expect(await jobsOfType("maintenance.backup")).toBe(1);
  });

  test("a restore needs the identifier and refuses a second concurrent one", async () => {
    const app = makeApp();
    const user = await createUser(app);
    await activateSubscription(user);
    const instance = await runningInstance(user.id, "restore-tourn");
    const backupId = await insertBackup({ instanceId: instance.id, userId: user.id });

    const wrong = await api(app, "POST", `/api/backups/${backupId}/restore`, {
      user,
      body: { confirm: "wrong-slug" },
    });
    expect(wrong.status).toBe(400);
    expect(await jobsOfType("maintenance.restore")).toBe(0);

    const ok = await api(app, "POST", `/api/backups/${backupId}/restore`, {
      user,
      body: { confirm: instance.slug },
    });
    expect(ok.status).toBe(201);

    const again = await api(app, "POST", `/api/backups/${backupId}/restore`, {
      user,
      body: { confirm: instance.slug },
    });
    expect(again.status).toBe(409);
    expect(await jobsOfType("maintenance.restore")).toBe(1);
  });

  test("another user's backup cannot be downloaded, verified or deleted", async () => {
    const app = makeApp();
    const alice = await createUser(app, { email: "owner-backup@example.test" });
    await activateSubscription(alice);
    const bob = await createUser(app, { email: "other-backup@example.test" });
    await activateSubscription(bob);
    const instance = await runningInstance(alice.id, "private-backup");
    const backupId = await insertBackup({ instanceId: instance.id, userId: alice.id });

    for (const [method, url, body] of [
      ["GET", `/api/backups/${backupId}/download`, undefined],
      ["POST", `/api/backups/${backupId}/verify`, undefined],
      ["DELETE", `/api/backups/${backupId}`, undefined],
      ["POST", `/api/backups/${backupId}/restore`, { confirm: instance.slug }],
    ] as const) {
      const res = await api(app, method, url, { user: bob, body });
      expect(res.status).toBe(403);
    }

    // A backup that does not exist is a plain 404, not a leak.
    const missing = await api(app, "DELETE", "/api/backups/bkp_nope", { user: alice });
    expect(missing.status).toBe(404);
  });

  test("a rename the tournament cannot confirm is refused instead of diverging", async () => {
    const app = makeApp();
    const user = await createUser(app);
    await activateSubscription(user);
    const instance = await runningInstance(user.id, "rename-tourn");
    // A code tree with no working environment: renaming has to go through the
    // tournament, so this must fail loudly and leave Lintel's own record alone.
    mkdirSync(path.join(instance.dir, "code", "tabbycat"), { recursive: true });
    writeFileSync(path.join(instance.dir, "code", "tabbycat", "manage.py"), "");

    const res = await api(app, "PATCH", `/api/instances/${instance.id}`, {
      user,
      body: { name: "New Name" },
    });
    expect(res.status).toBe(409);
    expect((await getInstance(instance.id))!.name).toBe("Maintenance Tourney");
  });

  test("an instance that is not deployed yet can still be renamed", async () => {
    const app = makeApp();
    const user = await createUser(app);
    await activateSubscription(user);
    const instance = await runningInstance(user.id, "early-rename");
    const res = await api(app, "PATCH", `/api/instances/${instance.id}`, {
      user,
      body: { name: "Renamed Early" },
    });
    expect(res.status).toBe(200);
    expect((await getInstance(instance.id))!.name).toBe("Renamed Early");
  });

  test("visibility can be switched and is reported back", async () => {
    const app = makeApp();
    const user = await createUser(app);
    await activateSubscription(user);
    const instance = await runningInstance(user.id, "public-tourn");
    const madePublic = await api(app, "PATCH", `/api/instances/${instance.id}`, {
      user,
      body: { isPublic: true },
    });
    expect(madePublic.status).toBe(200);
    expect(((await madePublic.json()) as { instance: { isPublic: boolean } }).instance.isPublic).toBe(true);
    const madePrivate = await api(app, "PATCH", `/api/instances/${instance.id}`, {
      user,
      body: { isPublic: false },
    });
    expect(((await madePrivate.json()) as { instance: { isPublic: boolean } }).instance.isPublic).toBe(false);
  });
});
