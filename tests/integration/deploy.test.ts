import { beforeAll, describe, expect, test } from "bun:test";
import path from "node:path";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { config } from "../../src/server/config";
import { getDb } from "../../src/server/db";
import { runMigrations } from "../../src/server/db/migrate";
import { createInstanceRow, getInstance, updateInstance } from "../../src/server/instances/service";
import { createBackup, getBackup, restoreBackup, listBackups } from "../../src/server/maintenance/backups";
import { deployInstance, destroyInstance, healthCheckInstance } from "../../src/server/providers/localProcess";
import {
  instancePaths,
  startInstanceProcess,
  stopInstanceProcess,
  waitForHealthy,
} from "../../src/server/tabbycat/runtime";
import { checkoutDir } from "../../src/server/tabbycat/prepare";
import { readDeployStage } from "../../src/server/instances/stages";
import { instanceDbName, runInstanceSql, tableCounts } from "../../src/server/tabbycat/postgres";
import { newId } from "../../src/server/lib/ids";
import { hashPassword } from "../../src/server/lib/crypto";
import { handleTournamentRequest } from "../../src/server/http/proxy";
import { verifyTabbycatAdminCredentials } from "../../src/server/tabbycat/admin";
import { getStoredTabbycatPassword, tabbycatLoginUrl } from "../../src/server/tabbycat/credentials";
import { loginToTabbycatManually, probeTabbycatAreas } from "../../src/server/tabbycat/access";
import { runInstanceDiagnostics } from "../../src/server/diagnostics/health";


/**
 * End-to-end lifecycle against a real Tabbycat deployment on PostgreSQL.
 *
 * Each phase takes minutes, so the tests are split and run separately against
 * a persistent data directory:
 *
 *   LINTEL_DATA_DIR=/tmp/lintel-it bun test --preload ./tests/setup.ts \
 *     tests/integration/deploy.test.ts -t "<phase>"
 *
 * Phases: "deploys" → "backs up" → "destroys". Requires a warm version cache
 * (bun scripts/prepare-version.ts v2.12.1).
 */
const emit = (message: string) => {
  if (process.env.LINTEL_TEST_VERBOSE) console.log(`  · ${message}`);
};

async function insertUserDirect(email: string): Promise<string> {
  const id = newId("usr");
  await getDb().query(
      `INSERT INTO users (id, email, name, password_hash, role, disabled, created_at, updated_at)
       VALUES (?, ?, 'Integration', ?, 'user', 0, ?, ?)`,
    )
    .run(id, email, hashPassword("password12345"), Date.now(), Date.now());
  return id;
}

const slug = process.env.LINTEL_IT_SLUG ?? "it-main";
let userId: string;
let instanceId: string;

async function ensureInstanceRow(): Promise<void> {
  await runMigrations();
  const db = getDb();
  const existingUser = await db.query("SELECT id FROM users WHERE email LIKE 'it-%@example.test'").get() as
    | { id: string }
    | undefined;
  userId = existingUser?.id ?? await insertUserDirect(`it-${Date.now().toString(36)}@example.test`);

  const existing = await db.query("SELECT id FROM instances WHERE slug = ?").get(slug) as { id: string } | undefined;
  if (existing) {
    instanceId = existing.id;
    return;
  }
  const instance = await createInstanceRow({
    userId,
    name: "Integration Tournament",
    slug,
    version: config.defaultTabbycatVersion,
    rounds: 4,
    dir: path.join(config.instancesDir, slug),
  });
  instanceId = instance.id;
}

describe("real Tabbycat deployment lifecycle", () => {
  beforeAll(async () => {
    await ensureInstanceRow();
  });

  test("deploys a real Tabbycat instance and reports it healthy", async () => {
    const current = (await getInstance(instanceId))!;
    if (current.status !== "running") {
      const result = await deployInstance(instanceId, emit);
      expect(result.url).toBe(`/t/${slug}/`);
      expect(result.pid).toBeGreaterThan(0);
    }

    const running = (await getInstance(instanceId))!;
    expect(running.status).toBe("running");
    expect(running.health_status).toBe("healthy");
    // The administrator account uses the slug and Lintel keeps its unique
    // password encrypted so the owner can copy it and sign in by hand.
    expect(running.admin_username).toBe(slug);
    expect(running.admin_password_enc).toBeTruthy();
    expect(tabbycatLoginUrl(running)).toContain("/accounts/login/");
    const password = getStoredTabbycatPassword(running);
    const verified = await verifyTabbycatAdminCredentials(running, password);
    expect(verified.ok).toBe(true);
    expect(verified.username).toBe(slug);
    expect(verified.passwordMatches).toBe(true);
    expect(verified.canManageDatabase).toBe(true);
    expect(existsSync(path.join(instancePaths(running).djangoDir, "manage.py"))).toBe(true);
    expect(existsSync(running.dir)).toBe(true);

    // The instance really serves the tournament over HTTP (directly on its
    // port; Lintel's proxy strips the /t/<slug>/ prefix before forwarding).
    const res = await fetch(`http://127.0.0.1:${running.port}/${slug}/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html.toLowerCase()).toContain("<html");

    // Health check reports the live process.
    const health = await healthCheckInstance(instanceId);
    expect(health.healthy).toBe(true);
    expect(health.processAlive).toBe(true);
    // The root path redirects to the tournament; any non-5xx is healthy.
    expect(health.httpStatus).toBeLessThan(500);
  }, 600_000);

  test("serves the tournament at /t/<slug>/ and accepts a manual credential login", async () => {
    const running = (await getInstance(instanceId))!;
    expect(running.status).toBe("running");
    await updateInstance(instanceId, { is_public: 1 });
    const publicRow = (await getInstance(instanceId))!;

    // 1. The public tournament address returns Tabbycat, not the Lintel app.
    const rootUrl = new URL(`https://lintel.example/t/${slug}/`);
    const root = await handleTournamentRequest(new Request(rootUrl), rootUrl);
    expect(root?.status).toBe(200);
    const rootHtml = await root!.text();
    expect(rootHtml.toLowerCase()).toContain("<html");
    expect(rootHtml).toContain("csrfmiddlewaretoken");
    expect(rootHtml).not.toContain('data-lintel-proxy-error="true"');

    // 2. Nested pages are forwarded under the tournament slug, and Tabbycat's
    //    own login redirect stays inside /t/<slug>/.
    const adminUrl = new URL(`https://lintel.example/t/${slug}/admin/`);
    const signedOut = await handleTournamentRequest(new Request(adminUrl), adminUrl);
    expect(signedOut?.status).toBe(302);
    expect(signedOut!.headers.get("location")).toMatch(new RegExp(`^/t/${slug}/accounts/login/`));

    // 3. Django static assets load through the public prefix, served by Lintel.
    const styleUrl = new URL(`https://lintel.example/t/${slug}/static/css/style.css`);
    const style = await handleTournamentRequest(new Request(styleUrl), styleUrl);
    expect(style?.status).toBe(200);
    expect(style!.headers.get("content-type")).toContain("text/css");

    // 4. Query strings survive the public prefix.
    const queryUrl = new URL(`https://lintel.example/t/${slug}/?q=test`);
    const query = await handleTournamentRequest(new Request(queryUrl), queryUrl);
    expect(query?.status).toBe(200);

    // 5. Manual login: post the stored username and password through the real
    //    Tabbycat login form, then use that session for admin and assistant.
    const password = getStoredTabbycatPassword(publicRow);
    const session = await loginToTabbycatManually(publicRow, password);
    expect(session.cookie).toContain(`sessionid_${slug}=`);
    const signedIn = await handleTournamentRequest(
      new Request(adminUrl, { headers: { cookie: session.cookie } }),
      adminUrl,
    );
    expect(signedIn?.status).toBe(200);
    expect((await signedIn!.text()).toLowerCase()).toContain("<html");
    const areas = await probeTabbycatAreas(publicRow, session);
    expect(areas.public.status).toBe("ok");
    expect(areas.assistant.status).toBe("ok");
    expect(areas.admin.status).toBe("ok");

    // 6. Health describes what was actually checked.
    const report = await runInstanceDiagnostics((await getInstance(instanceId))!);
    const route = report.checks.find((c) => c.id === "route")!;
    const signin = report.checks.find((c) => c.id === "signin")!;
    expect(route.status).toBe("ok");
    expect(route.detail).toContain("Tabbycat");
    expect(signin.status).toBe("ok");

    await updateInstance(instanceId, { is_public: 0 });
  }, 600_000);

  test("deploys a second tournament and reuses the prepared release", async () => {
    // The first deployment must already have run, so the release is prepared.
    const first = (await getInstance(instanceId))!;
    expect(first.status).toBe("running");
    const prepared = checkoutDir(first.tabbycat_version);
    const builtAt = statSync(path.join(prepared, "tabbycat", "static", "vue", "js", "app.js")).mtimeMs;

    const secondSlug = process.env.LINTEL_IT_SLUG_2 ?? "it-second";
    const existing = await getDb().query("SELECT id FROM instances WHERE slug = ?").get(secondSlug) as
      | { id: string }
      | undefined;
    const second = existing
      ? (await getInstance(existing.id))!
      : await createInstanceRow({
          userId,
          name: "Second Integration Tournament",
          slug: secondSlug,
          version: first.tabbycat_version,
          rounds: 3,
          dir: path.join(config.instancesDir, secondSlug),
        });

    // Serialized per instance, but this is a separate tournament: deploying it
    // must not touch the first one's files or database.
    await deployInstance(second.id, emit);
    const running = (await getInstance(second.id))!;
    expect(running.status).toBe("running");
    expect(running.health_status).toBe("healthy");
    expect(instanceDbName(running)).not.toBe(instanceDbName((await getInstance(instanceId))!));
    expect(running.dir).not.toBe((await getInstance(instanceId))!.dir);

    const res = await fetch(`http://127.0.0.1:${running.port}/${secondSlug}/`);
    expect(res.status).toBe(200);

    // The shared release was used, not rebuilt: the built bundle is untouched,
    // no node_modules is shipped into either instance, and the stage history
    // shows the assets came from the image bundle.
    expect(statSync(path.join(prepared, "tabbycat", "static", "vue", "js", "app.js")).mtimeMs).toBe(builtAt);
    expect(existsSync(path.join(instancePaths(running).code, "node_modules"))).toBe(false);
    expect(existsSync(path.join(instancePaths((await getInstance(instanceId))!).code, "node_modules"))).toBe(false);
    const stages = readDeployStage(running).history.map((entry) => entry.stage);
    expect(stages).toContain("frontend");
    expect(stages.at(-1)).toBe("health");

    // Each instance rewrites the Vue asset prefix for its own address.
    const bundle = readFileSync(path.join(instancePaths(running).code, "tabbycat", "static", "vue", "js", "app.js"), "utf8");
    expect(bundle).toContain(`/t/${secondSlug}/static/vue/`);
    const firstBundle = readFileSync(
      path.join(instancePaths((await getInstance(instanceId))!).code, "tabbycat", "static", "vue", "js", "app.js"),
      "utf8",
    );
    expect(firstBundle).toContain(`/t/${slug}/static/vue/`);
  }, 600_000);

  test("rebuilds a failed tournament without dropping its data", async () => {
    const running = (await getInstance(instanceId))!;
    expect(running.status).toBe("running");
    const dbName = instanceDbName(running);

    // A change the organiser made after deployment. A rebuild must keep it.
    await runInstanceSql(dbName, "UPDATE tournaments_tournament SET name = 'REBUILD-KEEP'");
    expect(await runInstanceSql(dbName, "SELECT name FROM tournaments_tournament")).toBe("REBUILD-KEEP");

    // A session created before the rebuild must still authenticate after it.
    // The rebuild regenerates settings and restarts gunicorn, but keeps the
    // session table, signing key and administrator password.
    const password = getStoredTabbycatPassword(running);
    const session = await loginToTabbycatManually(running, password);
    const adminUrl = new URL(`https://lintel.example/t/${slug}/admin/`);
    const beforeRebuild = await handleTournamentRequest(
      new Request(adminUrl, { headers: { cookie: session.cookie } }),
      adminUrl,
      { instance: running, internal: true },
    );
    expect(beforeRebuild?.status).toBe(200);
    expect(await beforeRebuild!.text()).toContain('id="sidebar"');

    // Fail the record the way a late deployment failure would, and remove the
    // local marker to simulate a hosted instance that lost its disk. The
    // persisted stage history must still protect the existing database.
    await updateInstance(instanceId, { status: "failed", pid: null, last_error: "forced failure for the rebuild test" });
    rmSync(path.join(running.dir, "deployed.json"), { force: true });
    await deployInstance(instanceId, emit);

    const after = (await getInstance(instanceId))!;
    expect(after.status).toBe("running");
    expect(instanceDbName(after)).toBe(dbName);
    expect(await runInstanceSql(dbName, "SELECT name FROM tournaments_tournament")).toBe("REBUILD-KEEP");
    // The importer must not have re-run and reset the tournament.
    expect(existsSync(path.join(after.dir, "deployed.json"))).toBe(true);
    expect(after.deploy_stage).toBe("health");
    expect(after.health_status).toBe("healthy");

    const afterRebuild = await handleTournamentRequest(
      new Request(adminUrl, { headers: { cookie: session.cookie } }),
      adminUrl,
      { instance: after, internal: true },
    );
    expect(afterRebuild?.status).toBe(200);
    expect(await afterRebuild!.text()).toContain('id="sidebar"');
  }, 600_000);

  test("keeps a Tabbycat session across a process restart", async () => {
    const running = (await getInstance(instanceId))!;
    expect(running.status).toBe("running");
    const password = getStoredTabbycatPassword(running);
    const session = await loginToTabbycatManually(running, password);
    const adminUrl = new URL(`https://lintel.example/t/${slug}/admin/`);
    const beforeRestart = await handleTournamentRequest(
      new Request(adminUrl, { headers: { cookie: session.cookie } }),
      adminUrl,
      { instance: running, internal: true },
    );
    expect(beforeRestart?.status).toBe(200);

    await stopInstanceProcess(running);
    const pid = await startInstanceProcess(running);
    const probe = await waitForHealthy({ ...running, pid }, 60_000);
    expect(probe.ok).toBe(true);
    await updateInstance(instanceId, { status: "running", pid, health_status: "healthy", last_error: null });
    const restarted = (await getInstance(instanceId))!;

    const afterRestart = await handleTournamentRequest(
      new Request(adminUrl, { headers: { cookie: session.cookie } }),
      adminUrl,
      { instance: restarted, internal: true },
    );
    expect(afterRestart?.status).toBe(200);
    expect(await afterRestart!.text()).toContain('id="sidebar"');
  }, 300_000);

  test("backs up, verifies, and restores the tournament data", async () => {
    const running = (await getInstance(instanceId))!;
    expect(running.status).toBe("running");

    const backup = await createBackup(instanceId, userId, "manual", emit, "integration");
    expect(backup.status).toBe("available");
    expect(backup.verified).toBe(1);
    expect(backup.size_bytes).toBeGreaterThan(0);
    expect(backup.sha256).toHaveLength(64);
    expect(backup.path && existsSync(backup.path)).toBe(true);
    const report = JSON.parse(backup.verification_report ?? "{}") as { integrityCheck: string };
    expect(report.integrityCheck).toBe("ok");
    expect((await listBackups(instanceId)).some((b) => b.id === backup.id)).toBe(true);

    // Mutate data, then restore it away.
    const dbName = instanceDbName((await getInstance(instanceId))!);
    const nameAtBackup = await runInstanceSql(dbName, "SELECT name FROM tournaments_tournament");
    await runInstanceSql(dbName, "UPDATE tournaments_tournament SET name = 'WRECKED-BY-TEST'");
    expect(await runInstanceSql(dbName, "SELECT name FROM tournaments_tournament")).toBe("WRECKED-BY-TEST");

    await updateInstance(instanceId, { status: "stopped", pid: null });
    const restored = await restoreBackup(backup.id, slug, emit);
    expect(restored.restoredTables.tournaments_tournament).toBeGreaterThanOrEqual(1);

    const afterRestore = await tableCounts(dbName);
    expect(afterRestore.tournaments_tournament ?? 0).toBeGreaterThanOrEqual(1);
    expect(await runInstanceSql(dbName, "SELECT name FROM tournaments_tournament")).toBe(nameAtBackup);

    // The restored instance serves again.
    const health = await healthCheckInstance(instanceId);
    expect(health.healthy).toBe(true);
  }, 600_000);

  test("destroys the instance and removes its files and database", async () => {
    const dir = (await getInstance(instanceId))!.dir;
    await destroyInstance(instanceId, emit);
    expect(existsSync(dir)).toBe(false);
    await updateInstance(instanceId, { status: "deleted" });
    expect(await getBackup((await listBackups(instanceId))[0]!.id)).not.toBeNull();
  }, 300_000);
});
