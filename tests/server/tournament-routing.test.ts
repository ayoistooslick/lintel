import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { freshDb, insertUserDirect } from "./helpers";
import { config } from "../../src/server/config";
import { createInstanceRow, getInstanceBySlug, updateInstance, type InstanceRow } from "../../src/server/instances/service";
import { handleTournamentRequest } from "../../src/server/http/proxy";
import { probePublicRoute, probeTournamentAccess } from "../../src/server/tabbycat/access";
import {
  buildTournamentSignInResponse,
  scopeCookieToTournament,
  serializeTournamentSessionCookie,
} from "../../src/server/http/cookies";

const SLUG = "delta-regional-open";
const TABBYCAT_PAGE = `<!doctype html><html><head><title>Delta Regional Open</title></head><body>
<form method="post"><input type="hidden" name="csrfmiddlewaretoken" value="abc"></form>
<p>Tabbycat tournament page</p></body></html>`;

interface SeenRequest {
  path: string;
  search: string;
  host: string;
  cookie: string;
}

/** A real HTTP server standing in for gunicorn: it answers like Tabbycat. */
function startMockTabbycat(handler?: (req: Request, url: URL) => Response | Promise<Response>) {
  const seen: SeenRequest[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      seen.push({
        path: url.pathname,
        search: url.search,
        host: req.headers.get("host") ?? "",
        cookie: req.headers.get("cookie") ?? "",
      });
      if (handler) return handler(req, url);
      return new Response(TABBYCAT_PAGE, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    },
  });
  const port = server.port ?? 0;
  return { server, seen, port };
}

async function makeInstance(port: number, overrides: Partial<InstanceRow> = {}): Promise<InstanceRow> {
  await createInstanceRow({
    userId: overrides.user_id ?? await insertUserDirect(`owner-${Math.random().toString(36).slice(2)}@example.test`),
    name: "Delta Regional Open",
    slug: SLUG,
    version: config.defaultTabbycatVersion,
    rounds: 5,
    dir: path.join(config.instancesDir, SLUG),
  });
  const row = (await getInstanceBySlug(SLUG))!;
  await updateInstance(row.id, {
    status: "running",
    pid: process.pid,
    port,
    is_public: 1,
    ...overrides,
  });
  return (await getInstanceBySlug(SLUG))!;
}

async function get(pathname: string): Promise<Response> {
  const url = new URL(`http://lintel.test${pathname}`);
  const res = await handleTournamentRequest(new Request(url), url);
  if (!res) throw new Error(`no response for ${pathname}`);
  return res;
}

const servers: { stop: (force?: boolean) => void }[] = [];
afterEach(() => {
  while (servers.length > 0) servers.pop()!.stop(true);
});

describe("public tournament routing", () => {
  beforeEach(async () => await freshDb());

  test("/t/delta-regional-open/ reaches the Tabbycat process", async () => {
    const { server, seen, port } = startMockTabbycat();
    servers.push(server);
    await makeInstance(port);

    const res = await get(`/t/${SLUG}/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Tabbycat tournament page");
    // The tournament root is forwarded as /<slug>/ so Django does not redirect
    // the browser to /t/<slug>/<slug>/.
    expect(seen.at(-1)?.path).toBe(`/${SLUG}/`);
  });

  test("nested tournament routes reach Tabbycat", async () => {
    const { server, seen, port } = startMockTabbycat();
    servers.push(server);
    await makeInstance(port);

    const res = await get(`/t/${SLUG}/round/1/draw/`);
    expect(res.status).toBe(200);
    // Tabbycat's URLconf is path('<slug>/', include('tournaments.urls')).
    expect(seen.at(-1)?.path).toBe(`/${SLUG}/round/1/draw/`);
  });

  test("Tabbycat's own root-level pages keep their real path", async () => {
    const { server, seen, port } = startMockTabbycat();
    servers.push(server);
    await makeInstance(port);

    await get(`/t/${SLUG}/accounts/login/`);
    expect(seen.at(-1)?.path).toBe(`/accounts/login/`);
    await get(`/t/${SLUG}/database/`);
    expect(seen.at(-1)?.path).toBe(`/database/`);
  });

  test("query strings survive proxying", async () => {
    const { server, seen, port } = startMockTabbycat();
    servers.push(server);
    await makeInstance(port);

    await get(`/t/${SLUG}/round/1/draw/?foo=bar&x=1`);
    expect(seen.at(-1)?.search).toBe("?foo=bar&x=1");
  });

  test("static assets load through the public prefix", async () => {
    const { server, seen, port } = startMockTabbycat();
    servers.push(server);
    await makeInstance(port);
    const assetDir = path.join(config.instancesDir, SLUG, "staticfiles", "styles");
    mkdirSync(assetDir, { recursive: true });
    writeFileSync(path.join(assetDir, "base.css"), ".tab { color: red; }");

    const res = await get(`/t/${SLUG}/static/styles/base.css`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/css");
    expect(await res.text()).toContain(".tab");
    // Static files are served by Lintel; Tabbycat must not be asked for them.
    expect(seen.length).toBe(0);
    rmSync(path.join(config.instancesDir, SLUG, "staticfiles"), { recursive: true, force: true });
  });

  test("Django redirects preserve the public tournament prefix", async () => {
    const { server, port } = startMockTabbycat((_req, url) => {
      if (url.pathname.endsWith("/login/")) {
        return new Response(null, { status: 302, headers: { Location: `/accounts/login/?next=/${SLUG}/` } });
      }
      return new Response(null, { status: 302, headers: { Location: `/t/${SLUG}/already-scoped/` } });
    });
    servers.push(server);
    await makeInstance(port);

    const unprefixed = await get(`/t/${SLUG}/accounts/login/`);
    expect(unprefixed.status).toBe(302);
    expect(unprefixed.headers.get("location")).toBe(`/t/${SLUG}/accounts/login/?next=/${SLUG}/`);

    const prefixed = await get(`/t/${SLUG}/`);
    expect(prefixed.headers.get("location")).toBe(`/t/${SLUG}/already-scoped/`);
  });

  test("multiple Set-Cookie headers survive proxying", async () => {
    const { server, port } = startMockTabbycat(() => {
      const headers = new Headers({ "Content-Type": "text/html; charset=utf-8" });
      headers.append("set-cookie", "sessionid=abc123; Path=/; HttpOnly; SameSite=Lax");
      headers.append("set-cookie", "csrftoken=xyz789; Path=/; SameSite=Lax");
      return new Response(TABBYCAT_PAGE, { headers });
    });
    servers.push(server);
    await makeInstance(port);

    const res = await get(`/t/${SLUG}/`);
    const cookies = res.headers.getSetCookie();
    expect(cookies.length).toBe(2);
    expect(cookies[0]).toContain("sessionid=abc123");
    expect(cookies[1]).toContain("csrftoken=xyz789");
    // Cookies with Path=/ would be sent to every tournament on the host.
    for (const cookie of cookies) expect(cookie.toLowerCase()).toContain(`path=/t/${SLUG}`);
  });

  test("a /t path never falls through to the Lintel app", async () => {
    const bare = await handleTournamentRequest(
      new Request("http://lintel.test/t"),
      new URL("http://lintel.test/t"),
    );
    expect(bare?.status).toBe(404);
    const trailing = await handleTournamentRequest(
      new Request("http://lintel.test/t/"),
      new URL("http://lintel.test/t/"),
    );
    expect(trailing?.status).toBe(404);
    expect(await trailing!.text()).toContain("No tournament was named");
  });

  test("ordinary Lintel routes and /api/* are not intercepted", async () => {
    expect(
      await handleTournamentRequest(new Request("http://lintel.test/api/health"), new URL("http://lintel.test/api/health")),
    ).toBeNull();
    expect(
      await handleTournamentRequest(new Request("http://lintel.test/hosting"), new URL("http://lintel.test/hosting")),
    ).toBeNull();
    expect(
      await handleTournamentRequest(new Request("http://lintel.test/tickets"), new URL("http://lintel.test/tickets")),
    ).toBeNull();
  });

  test("a private tournament still requires a Lintel sign-in", async () => {
    const { server, port } = startMockTabbycat();
    servers.push(server);
    await makeInstance(port, { is_public: 0 });

    const res = await get(`/t/${SLUG}/`);
    expect(res.status).toBe(401);
    expect(await res.text()).toContain("Sign in");
  });
});

describe("Tabbycat session cookie", () => {
  test("is scoped to the tournament, HttpOnly, SameSite and Secure", async () => {
    const header = serializeTournamentSessionCookie({
      name: "sessionid",
      value: "secret-key",
      slug: SLUG,
      maxAgeSeconds: 3600,
      secure: true,
    });
    expect(header).toContain("sessionid=secret-key");
    expect(header).toContain(`Path=/t/${SLUG}`);
    expect(header).toContain("HttpOnly");
    expect(header).toContain("SameSite=Lax");
    expect(header).toContain("Secure");
    expect(header.toLowerCase()).not.toContain("domain=");
  });

  test("omits Secure only when the browser connection is not HTTPS", async () => {
    const header = serializeTournamentSessionCookie({
      name: "sessionid",
      value: "v",
      slug: SLUG,
      maxAgeSeconds: 60,
      secure: false,
    });
    expect(header).not.toContain("Secure");
  });

  test("the Open Tabbycat response redirects to the tournament and hides the key", async () => {
    const res = buildTournamentSignInResponse(
      SLUG,
      { sessionKey: "secret-key", cookieName: "sessionid", expiresAt: Date.now() + 60_000 },
      true,
    );
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/t/${SLUG}/`);
    expect(res.headers.get("location")).not.toContain("secret-key");
    const cookies = res.headers.getSetCookie();
    expect(cookies.length).toBe(1);
    expect(cookies[0]).toContain("secret-key");
    expect(cookies[0]).toContain(`Path=/t/${SLUG}`);
  });

  test("cookies from Tabbycat are forced into the tournament path", async () => {
    expect(scopeCookieToTournament("sessionid=a; Path=/; HttpOnly", SLUG)).toBe(
      `sessionid=a; Path=/t/${SLUG}; HttpOnly`,
    );
    expect(scopeCookieToTournament("sessionid=a", SLUG)).toBe(`sessionid=a; Path=/t/${SLUG}`);
    expect(scopeCookieToTournament(`sessionid=a; Path=/t/${SLUG}; HttpOnly`, SLUG)).toBe(
      `sessionid=a; Path=/t/${SLUG}; HttpOnly`,
    );
  });
});

describe("health checks see the public interface, not just the process", () => {
  beforeEach(async () => await freshDb());

  test("healthy only when /t/<slug>/ really returns Tabbycat", async () => {
    const { server, port } = startMockTabbycat();
    servers.push(server);
    const instance = await makeInstance(port);
    const layer = await probePublicRoute(instance);
    expect(layer.status).toBe("ok");
    expect(layer.detail).toContain("Tabbycat");
  });

  test("a live process with an unreachable interface is not healthy", async () => {
    // Pick a port where nothing listens, while the process itself is "alive".
    const instance = await makeInstance(65531);
    const layer = await probePublicRoute(instance);
    expect(layer.status).toBe("failing");
    const report = await probeTournamentAccess(instance);
    expect(report.ok).toBe(false);
    expect(report.layers.publicRoute.status).toBe("failing");
  });

  test("a page from the Lintel app is not accepted as Tabbycat", async () => {
    const { server, port } = startMockTabbycat(
      () =>
        new Response('<html><body><div id="root"></div><script src="/assets/index.js"></script></body></html>', {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
    );
    servers.push(server);
    const instance = await makeInstance(port);
    const layer = await probePublicRoute(instance);
    expect(layer.status).toBe("failing");
    expect(layer.detail).toContain("did not return the Tabbycat interface");
  });
});
