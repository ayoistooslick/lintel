import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { config } from "../../src/server/config";
import { getDb } from "../../src/server/db";
import { getInstance, type InstanceRow } from "../../src/server/instances/service";
import { readDeployStage } from "../../src/server/instances/stages";
import { startWorker, stopWorker } from "../../src/server/jobs/worker";
import { checkoutDir } from "../../src/server/tabbycat/prepare";
import { instancePaths, probeInstance, stopInstanceProcess } from "../../src/server/tabbycat/runtime";
import {
  databaseExists,
  dropInstanceDatabase,
  instanceDbName,
  runInstanceSql,
} from "../../src/server/tabbycat/postgres";
import { handleTournamentHostRequest } from "../../src/server/http/proxy";
import { ToolError, executeTool } from "../../src/server/ai/tools";
import { api, activateSubscription, createUser, freshDb, makeApp, type TestUser } from "../server/helpers";

/**
 * A full tournament creation through the real HTTP API, queue worker,
 * PostgreSQL provisioning and subdomain proxy.
 *
 * The Tabbycat release bundle is a fixture whose Python and Gunicorn
 * executables are real processes: Python runs real SQL migrations against
 * the provisioned database, and Gunicorn is a real HTTP server that serves
 * the login form and Tabbycat pages. This exercises every process boundary
 * (spawn, cwd, env, database, health probe, subdomain route) without
 * downloading and building an entire Tabbycat release in CI.
 */
const version = config.defaultTabbycatVersion;

const FAKE_PYTHON = `#!/usr/bin/env python3
import json
import os
import subprocess
import sys


def psql(sql):
    result = subprocess.run(
        ["psql", "-v", "ON_ERROR_STOP=1", "-tAc", sql],
        check=True,
        capture_output=True,
        text=True,
        env=os.environ.copy(),
    )
    return result.stdout.strip()


def literal(value):
    return "'" + value.replace("'", "''") + "'"


args = sys.argv[1:]
if args and args[0] == "manage.py":
    command = args[1] if len(args) > 1 else ""
    slug = os.environ.get("LINTEL_TOURNAMENT_SLUG", "")
    if command == "migrate":
        if os.path.exists(os.path.join(os.getcwd(), "FAIL_MIGRATE")):
            print("simulated migration failure: FAIL_MIGRATE marker is present", file=sys.stderr)
            sys.exit(3)
        psql(
            "CREATE TABLE IF NOT EXISTS tournaments_tournament ("
            "id serial primary key, slug text unique not null, name text not null)"
        )
        print("Applied all migrations to", os.environ.get("PGDATABASE", "?"))
    elif command == "collectstatic":
        root = os.environ["LINTEL_STATIC_ROOT"]
        os.makedirs(os.path.join(root, "css"), exist_ok=True)
        with open(os.path.join(root, "css", "site.css"), "w") as handle:
            handle.write("body { font-family: sans-serif; }\\n")
        print("Collected static files")
    elif command == "importtournament":
        def option(name):
            return args[args.index(name) + 1] if name in args else ""

        target_slug = option("--slug") or slug
        psql(
            "INSERT INTO tournaments_tournament (slug, name) VALUES (%s, %s) "
            "ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name"
            % (literal(target_slug), literal(option("--name")))
        )
        print("Imported tournament", target_slug)
    elif command == "shell":
        code = args[args.index("-c") + 1] if "-c" in args else ""
        if "LINTEL_EXISTS=" in code:
            count = psql("SELECT COUNT(*) FROM tournaments_tournament WHERE slug = %s" % literal(slug))
            print("LINTEL_EXISTS=" + ("1" if count not in ("", "0") else "0"))
        elif "LINTEL_PREFERENCES_INITIALIZED" in code:
            print("LINTEL_PREFERENCES_INITIALIZED=1")
        else:
            print("ok")
    else:
        print("simulated manage.py command:", command)
    sys.exit(0)

# runInstanceScript sends the helper source on stdin: python - ensure|verify
sys.stdin.read()
action = args[1] if len(args) > 1 else ""
username = os.environ.get("LINTEL_ADMIN_USERNAME", "")
if action in ("ensure", "rotate_password"):
    payload = {"ok": True, "username": username, "created": True, "rotated": action == "rotate_password"}
elif action == "verify":
    payload = {
        "ok": True,
        "username": username,
        "accountExists": True,
        "passwordMatches": True,
        "isActive": True,
        "isStaff": True,
        "isSuperuser": True,
        "canManageDatabase": True,
    }
else:
    payload = {"ok": False, "error": "unknown action " + action}
print("LINTEL_ADMIN_JSON:" + json.dumps(payload))
`;

const FAKE_GUNICORN = `#!/usr/bin/env python3
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

argv = sys.argv[1:]
bind = "127.0.0.1:8100"
if "--bind" in argv:
    bind = argv[argv.index("--bind") + 1]
host, port_text = bind.rsplit(":", 1)
port = int(port_text)
# Lintel mounts Tabbycat at /t and sends its slug in the generated env. Some
# Tabbycat paths are app-level (/accounts/login/) and carry no slug upstream.
DEFAULT_SLUG = os.environ.get("LINTEL_CSRF_COOKIE_NAME", "csrftoken_unknown").removeprefix("csrftoken_")


class Handler(BaseHTTPRequestHandler):
    server_version = "FakeGunicorn/1.0"

    def log_message(self, fmt, *args):
        pass

    def _route(self):
        raw = self.path.split("?", 1)[0]
        prefix = "/" + DEFAULT_SLUG
        if raw == prefix:
            rest = "/"
        elif raw.startswith(prefix + "/"):
            rest = raw[len(prefix):]
        else:
            rest = raw or "/"
        return DEFAULT_SLUG, rest

    def _send(self, status, body, headers=None):
        data = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def do_GET(self):
        slug, rest = self._route()
        if rest in ("/accounts/login/", "/accounts/login"):
            token = "csrf-" + slug
            body = (
                '<html><body><form method="post">'
                '<input type="hidden" name="csrfmiddlewaretoken" value="' + token + '">'
                "<span>tabbycat login</span></form></body></html>"
            )
            self._send(200, body, {"Set-Cookie": "csrftoken_" + slug + "=" + token + "; Path=/t"})
            return
        if rest == "/admin" or rest.startswith("/admin/"):
            cookies = self.headers.get("Cookie", "")
            if ("sessionid_" + slug + "=") not in cookies:
                self._send(
                    302,
                    "login required",
                    {"Location": "/t/" + slug + "/accounts/login/?next=/t/" + slug + "/admin/"},
                )
                return
            self._send(200, '<html><body><div id="sidebar">Tabbycat admin</div></body></html>')
            return
        if rest == "/assistant" or rest.startswith("/assistant/"):
            self._send(200, '<html><body><div id="vueMount">Tabbycat assistant</div></body></html>')
            return
        self._send(
            200,
            '<html><body><div id="pageTitle">Tabbycat tournament ' + slug + "</div>"
            '<form><input name="csrfmiddlewaretoken" value="x"></form></body></html>',
        )

    def _read_body(self):
        if "chunked" in (self.headers.get("Transfer-Encoding", "") or "").lower():
            chunks = []
            while True:
                line = self.rfile.readline()
                if not line:
                    break
                size = int(line.split(b";", 1)[0].strip() or b"0", 16)
                if size == 0:
                    self.rfile.readline()
                    break
                chunks.append(self.rfile.read(size))
                self.rfile.read(2)
            return b"".join(chunks).decode("utf-8", "replace")
        length = int(self.headers.get("Content-Length", "0") or "0")
        return self.rfile.read(length).decode("utf-8", "replace")

    def do_POST(self):
        slug, rest = self._route()
        body = self._read_body()
        if "accounts/login" in rest:
            if (
                ("username=" + slug) in body
                and "password=" in body
                and "csrfmiddlewaretoken=" in body
            ):
                self._send(
                    200,
                    "<html><body>tabbycat signed in</body></html>",
                    {"Set-Cookie": "sessionid_" + slug + "=session-" + slug + "; Path=/t; HttpOnly"},
                )
            else:
                self._send(403, "<html><body>tabbycat rejected login</body></html>")
            return
        self._send(404, "<html><body>tabbycat not found</body></html>")


print("Starting gunicorn 25.3.0 (fixture) listening on " + bind, flush=True)
ThreadingHTTPServer((host, port), Handler).serve_forever()
`;

function buildFakeBundle(root: string): void {
  const code = path.join(root, version, "code");
  const venv = path.join(root, version, "venv");
  mkdirSync(path.join(code, "tabbycat", "static", "vue", "js"), { recursive: true });
  mkdirSync(path.join(code, "tabbycat", "static", "css"), { recursive: true });
  mkdirSync(path.join(code, "tabbycat", "static", "js", "vendor"), { recursive: true });
  mkdirSync(path.join(code, "tabbycat", "settings"), { recursive: true });
  mkdirSync(path.join(venv, "bin"), { recursive: true });

  writeFileSync(path.join(code, "tabbycat", "manage.py"), "# fixture manage.py\n");
  writeFileSync(path.join(code, "tabbycat", "static", "vue", "js", "app.js"), 'const asset = "/static/vue/";\n');
  writeFileSync(path.join(code, "tabbycat", "static", "css", "style.css"), "body{}\n");
  writeFileSync(path.join(code, "tabbycat", "static", "js", "vendor", "jquery.js"), "// jquery\n");
  writeFileSync(path.join(code, "tabbycat", "settings", "__init__.py"), "");

  const python = path.join(venv, "bin", "python");
  const gunicorn = path.join(venv, "bin", "gunicorn");
  writeFileSync(python, FAKE_PYTHON);
  writeFileSync(gunicorn, FAKE_GUNICORN);
  chmodSync(python, 0o755);
  chmodSync(gunicorn, 0o755);
}

interface JobResponse {
  job: { id: string; status: string; error: string | null };
  events: { level: string; step: string; message: string }[];
}

async function waitForJob(
  app: ReturnType<typeof makeApp>,
  user: TestUser,
  jobId: string,
  timeoutMs = 30_000,
): Promise<JobResponse> {
  const deadline = Date.now() + timeoutMs;
  let last: JobResponse | null = null;
  for (;;) {
    const res = await api(app, "GET", `/api/jobs/${jobId}`, { user });
    expect(res.status).toBe(200);
    last = (await res.json()) as JobResponse;
    if (["succeeded", "failed", "canceled"].includes(last.job.status)) return last;
    if (Date.now() > deadline) {
      throw new Error(`job ${jobId} did not settle in ${timeoutMs}ms (status ${last.job.status})`);
    }
    await Bun.sleep(100);
  }
}

async function paidUser(app: ReturnType<typeof makeApp>): Promise<TestUser> {
  const user = await createUser(app);
  await activateSubscription(user);
  return user;
}

let workRoot = "";
let bundleRoot = "";
let previousBundle: string | undefined;
let saved: {
  instancesDir: string;
  cacheDir: string;
  portRangeStart: number;
  portRangeEnd: number;
  jobPollIntervalMs: number;
  jobConcurrency: number;
} | null = null;
const createdIds: string[] = [];

beforeAll(() => {
  workRoot = mkdtempSync(path.join(tmpdir(), "lintel-create-e2e-"));
  bundleRoot = path.join(workRoot, "bundle");
  buildFakeBundle(bundleRoot);
  saved = {
    instancesDir: config.instancesDir,
    cacheDir: config.cacheDir,
    portRangeStart: config.portRangeStart,
    portRangeEnd: config.portRangeEnd,
    jobPollIntervalMs: config.jobPollIntervalMs,
    jobConcurrency: config.jobConcurrency,
  };
  config.instancesDir = path.join(workRoot, "instances");
  config.cacheDir = path.join(workRoot, "cache");
  config.portRangeStart = 18200;
  config.portRangeEnd = 18299;
  config.jobPollIntervalMs = 50;
  config.jobConcurrency = 1;
  mkdirSync(config.instancesDir, { recursive: true });
  mkdirSync(config.cacheDir, { recursive: true });
  previousBundle = process.env.LINTEL_TABBYCAT_BUNDLE_DIR;
  process.env.LINTEL_TABBYCAT_BUNDLE_DIR = bundleRoot;
});

beforeEach(async () => {
  await freshDb();
});

afterEach(async () => {
  stopWorker();
  rmSync(path.join(checkoutDir(version), "tabbycat", "FAIL_MIGRATE"), { force: true });
  for (const id of createdIds.splice(0)) {
    const row = await getInstance(id).catch(() => null);
    if (!row) continue;
    await stopInstanceProcess(row).catch(() => undefined);
    await dropInstanceDatabase(row).catch(() => undefined);
    rmSync(row.dir, { recursive: true, force: true });
  }
});

afterAll(() => {
  stopWorker();
  if (previousBundle === undefined) delete process.env.LINTEL_TABBYCAT_BUNDLE_DIR;
  else process.env.LINTEL_TABBYCAT_BUNDLE_DIR = previousBundle;
  if (saved) {
    config.instancesDir = saved.instancesDir;
    config.cacheDir = saved.cacheDir;
    config.portRangeStart = saved.portRangeStart;
    config.portRangeEnd = saved.portRangeEnd;
    config.jobPollIntervalMs = saved.jobPollIntervalMs;
    config.jobConcurrency = saved.jobConcurrency;
  }
  rmSync(workRoot, { recursive: true, force: true });
});

describe("realistic tournament creation", () => {
  test("a creation request provisions a database, migrates, starts Gunicorn, becomes healthy and serves its subdomain", async () => {
    const app = makeApp();
    const user = await paidUser(app);
    const slug = "creation-cup";

    const res = await api(app, "POST", "/api/instances", {
      user,
      body: { name: "Creation Test Cup", slug, version, rounds: 3 },
    });
    expect(res.status).toBe(201);
    const payload = (await res.json()) as {
      instance: { id: string; status: string };
      job: { id: string; status: string };
    };
    createdIds.push(payload.instance.id);
    // The request records an asynchronous deployment, not a finished tournament.
    expect(payload.instance.status).toBe("deploying");
    expect(payload.job.status).toBe("queued");

    startWorker();
    const result = await waitForJob(app, user, payload.job.id, 30_000);
    expect(result.job.status).toBe("succeeded");

    const instance = (await getInstance(payload.instance.id))!;
    expect(instance.status).toBe("running");
    expect(instance.health_status).toBe("healthy");
    expect(instance.deploy_stage).toBe("health");
    expect(instance.pid).toBeGreaterThan(0);

    // 2. The tournament database was really provisioned in PostgreSQL.
    const dbName = instanceDbName(instance);
    expect(await databaseExists(dbName)).toBe(true);

    // 3. The release bundle was seeded from the image into the writable cache.
    expect(existsSync(path.join(checkoutDir(version), "tabbycat", "manage.py"))).toBe(true);
    expect(existsSync(path.join(instancePaths(instance).djangoDir, "manage.py"))).toBe(true);

    // 4. Migrations ran as a subprocess and changed the real database.
    expect(
      await runInstanceSql(
        dbName,
        `SELECT name FROM tournaments_tournament WHERE slug = '${slug}'`,
      ),
    ).toBe("Creation Test Cup");
    expect(await runInstanceSql(dbName, "SELECT COUNT(*) FROM tournaments_tournament")).toBe("1");

    // Static files were collected into the instance tree.
    expect(existsSync(path.join(instancePaths(instance).staticRoot, "css", "site.css"))).toBe(true);

    // 5. Gunicorn is alive and answering on its own port.
    const probe = await probeInstance(instance);
    expect(probe.ok).toBe(true);

    const messages = result.events.map((event) => event.message).join("\n");
    expect(messages).toContain("Provisioning the PostgreSQL database");
    expect(messages).toContain("Creating database schema (migrate)");
    expect(messages).toContain("Starting the application server");
    expect(messages).toContain(`Instance is live at /t/${slug}/`);

    // 6. Health/readiness reports the live process and the stored credentials.
    const diagnostics = await api(app, "GET", `/api/instances/${instance.id}/diagnostics`, { user });
    expect(diagnostics.status).toBe(200);
    const { report } = (await diagnostics.json()) as {
      report: {
        status: string;
        summary: string;
        checks: { id: string; status: string; detail: string }[];
      };
    };
    expect(report.status).not.toBe("failing");
    expect(report.checks.find((check) => check.id === "process")?.status).toBe("ok");
    expect(report.checks.find((check) => check.id === "port")?.status).toBe("ok");
    expect(report.checks.find((check) => check.id === "route")?.status).toBe("ok");
    expect(report.checks.find((check) => check.id === "signin")?.status).toBe("ok");
    expect(report.checks.some((check) => check.status === "failing")).toBe(false);

    // 7. The assigned subdomain serves the tournament, including its static files.
    const madePublic = await api(app, "PATCH", `/api/instances/${instance.id}`, {
      user,
      body: { isPublic: true },
    });
    expect(madePublic.status).toBe(200);

    const host = `${slug}.${config.tournamentDomain}`;
    const pageUrl = new URL(`https://${host}/`);
    const page = await handleTournamentHostRequest(
      new Request(pageUrl, { headers: { host } }),
      pageUrl,
    );
    expect(page?.status).toBe(200);
    const html = await page!.text();
    expect(html).toContain('id="pageTitle"');
    expect(html.toLowerCase()).toContain("tabbycat");

    const loginUrl = new URL(`https://${host}/accounts/login/`);
    const loginPage = await handleTournamentHostRequest(
      new Request(loginUrl, { headers: { host } }),
      loginUrl,
    );
    expect(loginPage?.status).toBe(200);
    expect(await loginPage!.text()).toContain("csrfmiddlewaretoken");

    const assetUrl = new URL(`https://${host}/static/css/site.css`);
    const asset = await handleTournamentHostRequest(
      new Request(assetUrl, { headers: { host } }),
      assetUrl,
    );
    expect(asset?.status).toBe(200);
    expect(await asset!.text()).toContain("font-family");
  }, 45_000);

  test("a failed deployment is recorded as failed and never as a running tournament", async () => {
    const app = makeApp();
    const user = await paidUser(app);
    const marker = path.join(checkoutDir(version), "tabbycat", "FAIL_MIGRATE");
    expect(existsSync(path.join(checkoutDir(version), "tabbycat", "manage.py"))).toBe(true);
    writeFileSync(marker, "fail this migration\n");

    try {
      const res = await api(app, "POST", "/api/instances", {
        user,
        body: { name: "Broken Cup", slug: "broken-cup", version, rounds: 3 },
      });
      expect(res.status).toBe(201);
      const payload = (await res.json()) as {
        instance: { id: string; status: string };
        job: { id: string; status: string };
      };
      createdIds.push(payload.instance.id);
      startWorker();
      const result = await waitForJob(app, user, payload.job.id, 30_000);
      expect(result.job.status).toBe("failed");

      const instance = (await getInstance(payload.instance.id))!;
      expect(instance.status).toBe("failed");
      expect(instance.status).not.toBe("running");
      expect(instance.pid).toBeNull();
      expect(instance.health_status).toBe("unhealthy");
      expect(instance.deploy_stage).toBe("migrate");
      expect(instance.last_error).toContain("simulated migration failure");

      const history = readDeployStage(instance).history;
      expect(history.find((entry) => entry.stage === "migrate")?.ok).toBe(false);
      expect(history.some((entry) => entry.stage === "start")).toBe(false);
      expect(result.events.some((event) => event.message.includes("simulated migration failure"))).toBe(true);

      // It is not reported as a healthy/running tournament by the API.
      const detailRes = await api(app, "GET", `/api/instances/${instance.id}`, { user });
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as {
        instance: { status: string; healthStatus: string; lastError: string | null };
      };
      expect(detail.instance.status).toBe("failed");
      expect(detail.instance.healthStatus).toBe("unhealthy");
      expect(detail.instance.lastError).toContain("simulated migration failure");

      // No Gunicorn process was left behind and the database was provisioned
      // but never migrated to a usable schema.
      const probe = await probeInstance(instance);
      expect(probe.ok).toBe(false);
      expect(await databaseExists(instanceDbName(instance))).toBe(true);
      expect(
        await runInstanceSql(instanceDbName(instance), "SELECT to_regclass('public.tournaments_tournament')"),
      ).toBe("");
    } finally {
      rmSync(marker, { force: true });
    }
  }, 45_000);

  test("the assistant reports a failed deployment as a failure instead of claiming it is still being created", async () => {
    const app = makeApp();
    const user = await paidUser(app);
    const marker = path.join(checkoutDir(version), "tabbycat", "FAIL_MIGRATE");
    expect(existsSync(path.join(checkoutDir(version), "tabbycat", "manage.py"))).toBe(true);
    writeFileSync(marker, "fail this migration\n");

    startWorker();
    try {
      let caught: unknown = null;
      try {
        await executeTool(
          "create_tournament",
          JSON.stringify({ name: "Assistant Broken", slug: "assistant-broken", version, rounds: 3 }),
          user.id,
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ToolError);
      const message = (caught as Error).message;
      expect(message.toLowerCase()).toContain("could not be deployed");
      expect(message).toContain("simulated migration failure");
      expect(message).not.toContain("is still being deployed");

      const row = await getDb().get<InstanceRow>(
        "SELECT * FROM instances WHERE slug = ? AND deleted_at IS NULL",
        "assistant-broken",
      );
      expect(row).toBeTruthy();
      createdIds.push(row!.id);
      expect(row!.status).toBe("failed");
      expect(row!.status).not.toBe("running");
      expect(row!.last_error).toContain("simulated migration failure");
    } finally {
      stopWorker();
      rmSync(marker, { force: true });
    }
  }, 45_000);
});
