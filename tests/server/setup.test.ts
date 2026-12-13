import { beforeEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { writeFileSync, mkdirSync } from "node:fs";
import { activateSubscription, api, createUser, freshDb, makeApp } from "./helpers";
import { config } from "../../src/server/config";
import { createInstanceRow, getInstance, updateInstance } from "../../src/server/instances/service";
import { handlers } from "../../src/server/jobs/handlers";
import { getJob, enqueueJob } from "../../src/server/jobs/queue";
import { getDb, json } from "../../src/server/db";

async function setupInstance(userId: string) {
  const instance = await createInstanceRow({
    userId,
    name: "Setup Tourney",
    slug: "setup-tourn",
    version: config.defaultTabbycatVersion,
    rounds: 4,
    dir: path.join(config.instancesDir, "setup-tourn"),
  });
  await updateInstance(instance.id, { status: "running", pid: 99999 });
  return (await getInstance(instance.id))!;
}

describe("setup engine", () => {
  beforeEach(async () => await freshDb());

  test("import requests require uploads that belong to the instance", async () => {
    const app = makeApp();
    const user = await createUser(app);
    await activateSubscription(user);
    const instance = await setupInstance(user.id);
    const bad = await api(app, "POST", `/api/instances/${instance.id}/setup/requests`, {
      user,
      body: { kind: "import", uploadIds: ["upl_missing"] },
    });
    expect(bad.status).toBe(400);
  });

  test("apply is blocked until validation passes", async () => {
    const app = makeApp();
    const user = await createUser(app);
    await activateSubscription(user);
    const instance = await setupInstance(user.id);
    const created = await api(app, "POST", `/api/instances/${instance.id}/setup/requests`, {
      user,
      body: { kind: "configure", name: "Renamed", changes: [] },
    });
    expect(created.status).toBe(201);
    const { request } = (await created.json()) as { request: { id: string } };
    const early = await api(app, "POST", `/api/setup/requests/${request.id}/apply`, { user });
    expect(early.status).toBe(409);
  });

  test("a configure request is validated against the instance's real settings", async () => {
    // The instance has no working Tabbycat environment, so reading its
    // preferences must fail and be reported as a validation error the user can
    // act on, rather than crashing the job or claiming success.
    const app = makeApp();
    const user = await createUser(app);
    await activateSubscription(user);
    const instance = await setupInstance(user.id);
    const created = await api(app, "POST", `/api/instances/${instance.id}/setup/requests`, {
      user,
      body: { kind: "configure", changes: [{ key: "tournament__nonexistent", value: "x" }] },
    });
    const { request } = (await created.json()) as { request: { id: string } };
    const job = await enqueueJob({ type: "setup.validate", ownerId: user.id, instanceId: instance.id, payload: { requestId: request.id } });
    await handlers["setup.validate"]!({
      job: (await getJob(job.id))!,
      payload: { requestId: request.id },
      emit: () => {},
      heartbeat: () => {},
    });
    const row = await getDb().query("SELECT * FROM setup_requests WHERE id = ?").get(request.id) as {
      status: string;
      validation_report: string;
    };
    expect(row.status).toBe("invalid");
    const report = JSON.parse(row.validation_report);
    expect(report.ok).toBe(false);
    expect(report.issues.length).toBeGreaterThan(0);
  });

  test("validation handler validates uploaded CSV content for imports", async () => {
    const app = makeApp();
    const user = await createUser(app);
    await activateSubscription(user);
    const instance = await setupInstance(user.id);
    const uploadDir = path.join(config.uploadsDir, instance.id);
    mkdirSync(uploadDir, { recursive: true });
    const uploadPath = path.join(uploadDir, "upl_test-institutions.csv");
    writeFileSync(uploadPath, "code\nNARN\n\n"); // missing required 'name' column
    await getDb().query(
        `INSERT INTO uploads (id, user_id, instance_id, filename, path, kind, size_bytes, created_at)
         VALUES ('upl_test', ?, ?, 'institutions.csv', ?, 'institutions', 12, ?)`,
      )
      .run(user.id, instance.id, uploadPath, Date.now());

    const created = await api(app, "POST", `/api/instances/${instance.id}/setup/requests`, {
      user,
      body: { kind: "import", uploadIds: ["upl_test"] },
    });
    const { request } = (await created.json()) as { request: { id: string } };
    const job = await enqueueJob({ type: "setup.validate", ownerId: user.id, instanceId: instance.id, payload: { requestId: request.id } });
    await handlers["setup.validate"]!({
      job: (await getJob(job.id))!,
      payload: { requestId: request.id },
      emit: () => {},
      heartbeat: () => {},
    });
    const row = await getDb().query("SELECT status, validation_report FROM setup_requests WHERE id = ?").get(request.id) as {
      status: string;
      validation_report: string;
    };
    expect(row.status).toBe("invalid");
    const report = JSON.parse(row.validation_report);
    expect(report.issues.some((i: { field: string }) => i.field === "name")).toBe(true);
  });

  test("a validated import request can be applied and failures are recorded", async () => {
    const app = makeApp();
    const user = await createUser(app);
    await activateSubscription(user);
    const instance = await setupInstance(user.id);
    const uploadDir = path.join(config.uploadsDir, instance.id);
    mkdirSync(uploadDir, { recursive: true });
    const uploadPath = path.join(uploadDir, "upl_ok-institutions.csv");
    writeFileSync(uploadPath, "code,name\nNARN,University of Narnia\n\n");
    await getDb().query(
        `INSERT INTO uploads (id, user_id, instance_id, filename, path, kind, size_bytes, created_at)
         VALUES ('upl_ok', ?, ?, 'institutions.csv', ?, 'institutions', 12, ?)`,
      )
      .run(user.id, instance.id, uploadPath, Date.now());
    const created = await api(app, "POST", `/api/instances/${instance.id}/setup/requests`, {
      user,
      body: { kind: "import", uploadIds: ["upl_ok"] },
    });
    const { request } = (await created.json()) as { request: { id: string } };
    // Mark validated (as the validate job would).
    await getDb().query("UPDATE setup_requests SET status = 'validated', validation_report = ? WHERE id = ?")
      .run(json({ ok: true, checkedAt: Date.now(), files: [], issues: [] }), request.id);
    const applied = await api(app, "POST", `/api/setup/requests/${request.id}/apply`, { user });
    expect(applied.status).toBe(201);
    const job = await enqueueJob({ type: "setup.import", ownerId: user.id, instanceId: instance.id, payload: { requestId: request.id } });
    // The instance has no code tree: the import must fail cleanly and record
    // the error on the request instead of reporting success.
    let failed = false;
    try {
      await handlers["setup.import"]!({
        job: (await getJob(job.id))!,
        payload: { requestId: request.id },
        emit: () => {},
        heartbeat: () => {},
      });
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
    const row = await getDb().query("SELECT status, error FROM setup_requests WHERE id = ?").get(request.id) as {
      status: string;
      error: string;
    };
    expect(row.status).toBe("failed");
    expect(row.error).toBeTruthy();
  });

  test("malformed setup requests are rejected before anything is stored", async () => {
    const app = makeApp();
    const user = await createUser(app);
    await activateSubscription(user);
    const instance = await setupInstance(user.id);

    const noKind = await api(app, "POST", `/api/instances/${instance.id}/setup/requests`, {
      user,
      body: { changes: [] },
    });
    expect(noKind.status).toBe(400);

    const badKind = await api(app, "POST", `/api/instances/${instance.id}/setup/requests`, {
      user,
      body: { kind: "delete-everything" },
    });
    expect(badKind.status).toBe(400);

    const emptyName = await api(app, "POST", `/api/instances/${instance.id}/setup/requests`, {
      user,
      body: { kind: "configure", name: "   ", changes: [] },
    });
    expect(emptyName.status).toBe(422);

    const longName = await api(app, "POST", `/api/instances/${instance.id}/setup/requests`, {
      user,
      body: { kind: "configure", name: "Regent Debate Championship", changes: [] },
    });
    expect(longName.status).toBe(422);
    expect(await longName.text()).toContain("25 characters or fewer");

    const namelessChange = await api(app, "POST", `/api/instances/${instance.id}/setup/requests`, {
      user,
      body: { kind: "configure", changes: [{ key: "", value: 1 }] },
    });
    expect(namelessChange.status).toBe(422);

    const tooManyChanges = await api(app, "POST", `/api/instances/${instance.id}/setup/requests`, {
      user,
      body: {
        kind: "configure",
        changes: Array.from({ length: 201 }, (_, i) => ({ key: `setting__${i}`, value: "x" })),
      },
    });
    expect(tooManyChanges.status).toBe(422);

    const noUploads = await api(app, "POST", `/api/instances/${instance.id}/setup/requests`, {
      user,
      body: { kind: "import", uploadIds: [] },
    });
    expect(noUploads.status).toBe(422);

    // Nothing was recorded for any of the rejected attempts.
    const rows = await getDb().query("SELECT COUNT(*) AS c FROM setup_requests WHERE instance_id = ?")
      .get(instance.id) as { c: number };
    expect(rows.c).toBe(0);

    // 25 characters is allowed, and the surrounding whitespace is removed
    // before the check and before the value is stored.
    const trimmed = await api(app, "POST", `/api/instances/${instance.id}/setup/requests`, {
      user,
      body: { kind: "configure", name: `  ${"x".repeat(25)}  `, changes: [] },
    });
    expect(trimmed.status).toBe(201);
    const stored = (await trimmed.json()) as { request: { payload: { name: string } } };
    expect(stored.request.payload.name).toBe("x".repeat(25));
  });

  test("upload endpoint only accepts supported csv names", async () => {
    const app = makeApp();
    const user = await createUser(app);
    await activateSubscription(user);
    const instance = await setupInstance(user.id);
    const form = new FormData();
    form.append("file", new Blob(["code,name\nA,B\n\n"], { type: "text/csv" }), "institutions.csv");
    const ok = await app.request(`/api/instances/${instance.id}/uploads`, {
      method: "POST",
      headers: { cookie: user.cookie },
      body: form,
    });
    expect(ok.status).toBe(201);

    const form2 = new FormData();
    form2.append("file", new Blob(["rm -rf /"], { type: "text/csv" }), "evil.sh");
    const bad = await app.request(`/api/instances/${instance.id}/uploads`, {
      method: "POST",
      headers: { cookie: user.cookie },
      body: form2,
    });
    expect(bad.status).toBe(400);
  });
});
