import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import http from "node:http";
import path from "node:path";
import { config } from "../../src/server/config";
import { getDb } from "../../src/server/db";
import { createSession } from "../../src/server/auth/sessions";
import { createInstanceRow, updateInstance } from "../../src/server/instances/service";
import { handleTournamentRequest } from "../../src/server/http/proxy";
import { probeInstance } from "../../src/server/tabbycat/runtime";
import { healthCheckInstance } from "../../src/server/providers/localProcess";
import { freshDb, createUser, makeApp } from "./helpers";

const servers: http.Server[] = [];

function listen(handler: http.RequestListener): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    servers.push(server);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ server, port: typeof address === "object" && address ? address.port : 0 });
    });
  });
}

async function freePort(): Promise<number> {
  const { server, port } = await listen((_req, res) => res.end("ok"));
  await new Promise<void>((resolve) => server.close(() => resolve()));
  servers.pop();
  return port;
}

async function makeInstance(userId: string, slug: string, port: number, extra: Record<string, unknown> = {}) {
  const row = await createInstanceRow({
    userId,
    name: `Tournament ${slug}`.slice(0, 25),
    slug,
    version: config.defaultTabbycatVersion,
    rounds: 3,
    dir: path.join(config.instancesDir, slug),
  });
  // Free accounts cannot own a second living row; strip the free expiry because
  // these tests are about connectivity, not plan limits.
  await updateInstance(row.id, {
    status: "running",
    pid: 4242,
    port,
    expires_at: null,
    health_status: "healthy",
    ...extra,
  });
  return (await getDb().get<any>("SELECT * FROM instances WHERE id = ?", row.id))!;
}

beforeEach(async () => {
  await freshDb();
});

afterEach(async () => {
  while (servers.length) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe("connection probes and health state", () => {
  test("a transient refused/reset probe is retried with backoff and recovers", async () => {
    let calls = 0;
    const { port } = await listen((req, res) => {
      calls += 1;
      if (calls === 1) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><body>Tabbycat ok</body></html>");
    });
    const app = makeApp();
    const user = await createUser(app);
    const sleeper = Bun.spawn(["sleep", "30"]);
    try {
      const instance = await makeInstance(user.id, "probe-retry", port, { pid: sleeper.pid });
      const probe = await probeInstance(instance);
      expect(probe.ok).toBe(true);
      expect(probe.attempts).toBe(2);
      expect(calls).toBe(2);
    } finally {
      sleeper.kill();
    }
  });

  test("a genuine outage still fails honestly after the retry budget", async () => {
    const app = makeApp();
    const user = await createUser(app);
    const port = await freePort();
    const sleeper = Bun.spawn(["sleep", "30"]);
    try {
      const instance = await makeInstance(user.id, "probe-down", port, { pid: sleeper.pid });
      const probe = await probeInstance(instance);
      expect(probe.ok).toBe(false);
      expect(probe.attempts).toBe(3);
      expect(probe.message.length).toBeGreaterThan(0);
    } finally {
      sleeper.kill();
    }
  });

  test("one failed health check degrades; consecutive failures mark it unhealthy; a live probe restores it", async () => {
    const app = makeApp();
    const user = await createUser(app);
    const port = await freePort();
    const sleeper = Bun.spawn(["sleep", "60"]);
    const instance = await makeInstance(user.id, "health-streak", port, {
      pid: sleeper.pid,
      health_status: "healthy",
    });

    try {
      // Nothing is listening yet: first failure is a temporary degraded state.
      await healthCheckInstance(instance.id);
      let row = await getDb().get<any>("SELECT * FROM instances WHERE id = ?", instance.id);
      expect(row.health_status).toBe("degraded");
      expect(row.status).toBe("running");
      expect(row.health_failure_count).toBe(1);
      expect(row.last_error).toBeNull();
      expect(row.health_message).toContain("Temporary connection failure");

      // A second failed check is a genuine disconnection and is recorded plainly.
      await healthCheckInstance(instance.id);
      row = await getDb().get<any>("SELECT * FROM instances WHERE id = ?", instance.id);
      expect(row.health_status).toBe("unhealthy");
      expect(row.status).toBe("error");
      expect(row.health_failure_count).toBe(2);
      expect(row.last_error).toBeTruthy();

      // Tabbycat is available again: the next check recovers immediately.
      await listen((_req, res) => {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><body>Tabbycat ok</body></html>");
      });

      // The second listener got a random port, so bind the original port for the recovery check.
      await new Promise<void>((resolve) => {
        const server = http.createServer((_req, res) => {
          res.writeHead(200, { "content-type": "text/html" });
          res.end("<html><body>Tabbycat ok</body></html>");
        });
        servers.push(server);
        server.listen(port, "127.0.0.1", () => resolve());
      });
      await healthCheckInstance(instance.id);
      row = await getDb().get<any>("SELECT * FROM instances WHERE id = ?", instance.id);
      expect(row.health_status).toBe("healthy");
      expect(row.status).toBe("running");
      expect(row.health_failure_count).toBe(0);
      expect(row.last_error).toBeNull();
    } finally {
      sleeper.kill();
    }
  });
});

describe("proxy retries, timeout and state healing", () => {
  test("a GET survives one dropped upstream connection and succeeds without logging the user out", async () => {
    let calls = 0;
    const { port } = await listen((_req, res) => {
      calls += 1;
      if (calls === 1) {
        res.socket?.destroy();
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><body><div id=\"sidebar\">Tabbycat admin</div></body></html>");
    });
    const app = makeApp();
    const user = await createUser(app);
    const instance = await makeInstance(user.id, "proxy-retry", port);
    const session = await createSession(user.id, "test");

    const url = new URL(`http://localhost/t/${instance.slug}/admin/`);
    const res = await handleTournamentRequest(
      new Request(url, { headers: { cookie: `lintel_session=${session.token}` } }),
      url,
    );
    expect(res?.status).toBe(200);
    expect(await res!.text()).toContain("Tabbycat admin");
    expect(calls).toBe(2);
  });

  test("a POST is never replayed after a dropped connection", async () => {
    let calls = 0;
    const { port } = await listen((_req, res) => {
      calls += 1;
      res.socket?.destroy();
    });
    const app = makeApp();
    const user = await createUser(app);
    const instance = await makeInstance(user.id, "proxy-post", port);
    const session = await createSession(user.id, "test");

    const url = new URL(`http://localhost/t/${instance.slug}/admin/`);
    const res = await handleTournamentRequest(
      new Request(url, {
        method: "POST",
        headers: {
          cookie: `lintel_session=${session.token}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "name=changed",
      }),
      url,
    );
    expect(res?.status).toBe(502);
    expect(calls).toBe(1);
  });

  test("a slow upstream times out with a clear error page", async () => {
    const { port } = await listen(() => {
      /* never respond */
    });
    const app = makeApp();
    const user = await createUser(app);
    const instance = await makeInstance(user.id, "proxy-timeout", port);
    const session = await createSession(user.id, "test");
    const oldTimeout = config.proxyTimeoutMs;
    const oldRetries = config.proxyRetries;
    config.proxyTimeoutMs = 80;
    config.proxyRetries = 0;
    try {
      const url = new URL(`http://localhost/t/${instance.slug}/`);
      const res = await handleTournamentRequest(
        new Request(url, { headers: { cookie: `lintel_session=${session.token}` } }),
        url,
      );
      expect(res?.status).toBe(502);
      expect(await res!.text()).toContain("The tournament server is not responding");
    } finally {
      config.proxyTimeoutMs = oldTimeout;
      config.proxyRetries = oldRetries;
    }
  });

  test("a successful proxied request clears a stale degraded warning", async () => {
    const { port } = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><body>Tabbycat ok</body></html>");
    });
    const app = makeApp();
    const user = await createUser(app);
    const instance = await makeInstance(user.id, "proxy-heal", port, {
      health_status: "degraded",
      health_failure_count: 1,
      health_message: "Temporary connection failure; retrying automatically.",
    });
    const session = await createSession(user.id, "test");

    const url = new URL(`http://localhost/t/${instance.slug}/`);
    const res = await handleTournamentRequest(
      new Request(url, { headers: { cookie: `lintel_session=${session.token}` } }),
      url,
    );
    expect(res?.status).toBe(200);
    // The healing write is fire-and-forget; give it a moment to land.
    for (let i = 0; i < 20; i += 1) {
      const row = await getDb().get<any>("SELECT health_status, health_failure_count FROM instances WHERE id = ?", instance.id);
      if (row.health_status === "healthy") break;
      await Bun.sleep(25);
    }
    const row = await getDb().get<any>("SELECT health_status, health_failure_count, last_error FROM instances WHERE id = ?", instance.id);
    expect(row.health_status).toBe("healthy");
    expect(row.health_failure_count).toBe(0);
    expect(row.last_error).toBeNull();
  });
});
