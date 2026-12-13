import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { freshDb, insertUserDirect } from "./helpers";
import { config } from "../../src/server/config";
import { createInstanceRow, getInstanceBySlug, updateInstance, type InstanceRow } from "../../src/server/instances/service";
import {
  canonicalDomainsEnabled,
  handleTournamentHostRequest,
  handleTournamentRequest,
  rewriteCanonicalHtml,
  rewriteLocationForCanonicalHost,
} from "../../src/server/http/proxy";
import { isTournamentHost, tournamentSlugForHost } from "../../src/server/http/hosts";

const DOMAIN = config.tournamentDomain;
const SLUG_A = "regent-open";
const SLUG_B = "delta-championship";

interface Seen {
  path: string;
  host: string;
  cookie: string;
}

/** A real HTTP server standing in for one tournament's gunicorn process. */
function startTabbycat(body: string) {
  const seen: Seen[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      seen.push({
        path: url.pathname,
        host: req.headers.get("host") ?? "",
        cookie: req.headers.get("cookie") ?? "",
      });
      return new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    },
  });
  return { server, seen, port: server.port ?? 0 };
}

async function makeInstance(slug: string, port: number, overrides: Partial<InstanceRow> = {}) {
  const userId = await insertUserDirect(`owner-${slug}@example.test`);
  await createInstanceRow({
    userId,
    name: slug === SLUG_A ? "Regent Open" : "Delta Championship",
    slug,
    version: config.defaultTabbycatVersion,
    rounds: 5,
    dir: path.join(config.instancesDir, slug),
  });
  const row = (await getInstanceBySlug(slug))!;
  await updateInstance(row.id, {
    status: "running",
    pid: process.pid,
    port,
    is_public: 1,
    ...overrides,
  });
  return (await getInstanceBySlug(slug))!;
}

function request(hostname: string, pathname = "/", init: RequestInit = {}): Request {
  const url = new URL(`https://${hostname}${pathname}`);
  const headers = new Headers(init.headers);
  if (!headers.has("host")) headers.set("host", hostname);
  return new Request(url, { ...init, headers });
}

const servers: { stop: (force?: boolean) => void }[] = [];
const createdSlugs: string[] = [];

beforeEach(async () => {
  await freshDb();
  createdSlugs.length = 0;
});

afterEach(() => {
  while (servers.length > 0) servers.pop()!.stop(true);
  for (const slug of createdSlugs) {
    rmSync(path.join(config.instancesDir, slug), { recursive: true, force: true });
  }
});

describe("tournament hostnames", () => {
  test("map one label under the wildcard domain to a slug", () => {
    expect(isTournamentHost(`${SLUG_A}.${DOMAIN}`)).toBe(true);
    expect(tournamentSlugForHost(`${SLUG_A}.${DOMAIN}`)).toBe(SLUG_A);
    expect(tournamentSlugForHost(`a.b.${DOMAIN}`)).toBeNull();
    expect(tournamentSlugForHost(`www.${DOMAIN}`)).toBeNull();
    expect(tournamentSlugForHost(DOMAIN)).toBeNull();
    expect(tournamentSlugForHost(`other.example.test`)).toBeNull();
  });

  test("the bare subdomain serves the tournament's home page", async () => {
    const a = startTabbycat("<html><body>Regent Open home</body></html>");
    servers.push(a.server);
    await makeInstance(SLUG_A, a.port);
    createdSlugs.push(SLUG_A);

    const res = await handleTournamentHostRequest(
      request(`${SLUG_A}.${DOMAIN}`, "/"),
      new URL(`https://${SLUG_A}.${DOMAIN}/`),
    );
    expect(res?.status).toBe(200);
    expect(await res!.text()).toContain("Regent Open home");
    expect(a.seen.at(-1)?.path).toBe(`/${SLUG_A}/`);
  });

  test("a forwarded hostname from the front proxy is used when Host is the upstream", async () => {
    const a = startTabbycat("<html><body>forwarded</body></html>");
    servers.push(a.server);
    await makeInstance(SLUG_A, a.port);
    createdSlugs.push(SLUG_A);

    const req = request("lintel-api-m9iw.onrender.com", "/", {
      headers: { "x-forwarded-host": `${SLUG_A}.${DOMAIN}`, "x-forwarded-proto": "https" },
    });
    const res = await handleTournamentHostRequest(req, new URL("https://lintel-api-m9iw.onrender.com/"));
    expect(res?.status).toBe(200);
    expect(await res!.text()).toContain("forwarded");
  });

  test("two tournaments cannot reach each other's pages", async () => {
    const a = startTabbycat("<html><body>A</body></html>");
    const b = startTabbycat("<html><body>B</body></html>");
    servers.push(a.server, b.server);
    await makeInstance(SLUG_A, a.port);
    await makeInstance(SLUG_B, b.port);
    createdSlugs.push(SLUG_A, SLUG_B);

    const own = await handleTournamentHostRequest(
      request(`${SLUG_A}.${DOMAIN}`, `/t/${SLUG_A}/round/1/`),
      new URL(`https://${SLUG_A}.${DOMAIN}/t/${SLUG_A}/round/1/`),
    );
    expect(own?.status).toBe(200);
    expect(a.seen.at(-1)?.path).toBe(`/${SLUG_A}/round/1/`);

    const cross = await handleTournamentHostRequest(
      request(`${SLUG_A}.${DOMAIN}`, `/t/${SLUG_B}/round/1/`),
      new URL(`https://${SLUG_A}.${DOMAIN}/t/${SLUG_B}/round/1/`),
    );
    expect(cross?.status).toBe(404);
    expect(await cross!.text()).toContain("serves one tournament");
    // The other tournament's process was never contacted.
    expect(b.seen.length).toBe(0);
  });

  test("a root-level Tabbycat page stays inside its tournament", async () => {
    const a = startTabbycat("<html><body>login</body></html>");
    servers.push(a.server);
    await makeInstance(SLUG_A, a.port);
    createdSlugs.push(SLUG_A);

    const res = await handleTournamentHostRequest(
      request(`${SLUG_A}.${DOMAIN}`, "/accounts/login/"),
      new URL(`https://${SLUG_A}.${DOMAIN}/accounts/login/`),
    );
    expect(res?.status).toBe(200);
    expect(a.seen.at(-1)?.path).toBe("/accounts/login/");
  });

  test("rendered links on a tournament host drop the shared mount", async () => {
    const html = [
      `<a href="/t/${SLUG_A}/admin/">Admin</a>`,
      `<form action="/t/${SLUG_A}/admin/participants/team/add/"><input name="csrfmiddlewaretoken"></form>`,
      `<link rel="stylesheet" href="/t/${SLUG_A}/static/styles/base.css">`,
      `<img src="/t/${SLUG_A}/media/logo.png">`,
      `<a href="/t/${SLUG_A}/">Home</a>`,
      `<a href="/t/another-tournament/round/1/">Other</a>`,
      `<a href="/t/accounts/login/?next=/t/${SLUG_A}/admin/">Sign in</a>`,
      `<script>fetch("/t/${SLUG_A}/admin/participants/search/")</script>`,
    ].join("\n");
    const a = startTabbycat(html);
    servers.push(a.server);
    await makeInstance(SLUG_A, a.port);
    createdSlugs.push(SLUG_A);

    const res = await handleTournamentHostRequest(
      request(`${SLUG_A}.${DOMAIN}`, "/admin/"),
      new URL(`https://${SLUG_A}.${DOMAIN}/admin/`),
    );
    expect(res?.status).toBe(200);
    const body = await res!.text();
    expect(body).toContain('href="/admin/"');
    expect(body).toContain('action="/admin/participants/team/add/"');
    expect(body).toContain('href="/static/styles/base.css"');
    expect(body).toContain('src="/media/logo.png"');
    expect(body).toContain('href="/"');
    expect(body).toContain('href="/accounts/login/?next=/admin/"');
    expect(body).toContain('fetch("/admin/participants/search/")');
    // A link to a different tournament is not this tournament's mount.
    expect(body).toContain('href="/t/another-tournament/round/1/"');
    expect(body).not.toContain(`/t/${SLUG_A}`);
  });

  test("the mount is removed from every generated link, but not other tournaments", () => {
    const html =
      `<a href="/t/${SLUG_A}/admin/">a</a>` +
      `<a href="/t/${SLUG_A}-other/">b</a>` +
      `<a href="/t/${SLUG_A}?x=1">c</a>` +
      `<a href="https://primary.test/t/${SLUG_A}/draw/">d</a>` +
      `<a href="/t/summernote/editor/">e</a>`;
    const rewritten = rewriteCanonicalHtml(html, SLUG_A);
    expect(rewritten).toContain('href="/admin/"');
    expect(rewritten).toContain(`href="/t/${SLUG_A}-other/"`);
    expect(rewritten).toContain('href="?x=1"');
    expect(rewritten).toContain('href="https://primary.test/draw/"');
    expect(rewritten).toContain('href="/summernote/editor/"');
  });

  test("a hostname path that repeats the tournament slug is canonicalised", async () => {
    const a = startTabbycat("<html><body>round</body></html>");
    servers.push(a.server);
    await makeInstance(SLUG_A, a.port);
    createdSlugs.push(SLUG_A);

    const res = await handleTournamentHostRequest(
      request(`${SLUG_A}.${DOMAIN}`, `/${SLUG_A}/round/1/?x=1`),
      new URL(`https://${SLUG_A}.${DOMAIN}/${SLUG_A}/round/1/?x=1`),
    );
    expect(res?.status).toBe(301);
    expect(res?.headers.get("location")).toBe(`https://${SLUG_A}.${DOMAIN}/round/1/?x=1`);
    expect(a.seen.length).toBe(0);
  });

  test("Tabbycat's admin and assistant pages are served on the tournament host", async () => {
    const a = startTabbycat("<html><body>Tabbycat admin</body></html>");
    servers.push(a.server);
    await makeInstance(SLUG_A, a.port);
    createdSlugs.push(SLUG_A);

    for (const [path, upstream] of [
      ["/admin/", `/${SLUG_A}/admin/`],
      ["/admin/participants/list/", `/${SLUG_A}/admin/participants/list/`],
      ["/assistant/", `/${SLUG_A}/assistant/`],
    ] as const) {
      const res = await handleTournamentHostRequest(
        request(`${SLUG_A}.${DOMAIN}`, path),
        new URL(`https://${SLUG_A}.${DOMAIN}${path}`),
      );
      expect(res?.status).toBe(200);
      expect(a.seen.at(-1)?.path).toBe(upstream);
    }
  });

  test("a tournament with no current round gets a clear page, not a redirect loop", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(null, { status: 302, headers: { Location: "/t/?redirect=false" } }),
    });
    servers.push(server);
    await makeInstance(SLUG_A, server.port ?? 0);
    createdSlugs.push(SLUG_A);

    const res = await handleTournamentHostRequest(
      request(`${SLUG_A}.${DOMAIN}`, "/"),
      new URL(`https://${SLUG_A}.${DOMAIN}/`),
    );
    expect(res?.status).toBe(200);
    expect(await res!.text()).toContain("has no current round yet");
  });

  test("static files are served by Lintel, without asking the tournament process", async () => {
    const a = startTabbycat("<html><body>A</body></html>");
    servers.push(a.server);
    await makeInstance(SLUG_A, a.port);
    createdSlugs.push(SLUG_A);
    const dir = path.join(config.instancesDir, SLUG_A, "staticfiles", "styles");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "base.css"), ".tab { color: red; }");

    const res = await handleTournamentHostRequest(
      request(`${SLUG_A}.${DOMAIN}`, "/static/styles/base.css"),
      new URL(`https://${SLUG_A}.${DOMAIN}/static/styles/base.css`),
    );
    expect(res?.status).toBe(200);
    expect(res!.headers.get("content-type")).toContain("text/css");
    expect(await res!.text()).toContain(".tab");
    expect(a.seen.length).toBe(0);
  });

  test("an unknown subdomain is a clean 404 with no tournament process", async () => {
    const res = await handleTournamentHostRequest(
      request(`missing-cup.${DOMAIN}`, "/"),
      new URL(`https://missing-cup.${DOMAIN}/`),
    );
    expect(res?.status).toBe(404);
    const body = await res!.text();
    expect(body).toContain("No tournament is hosted");
    expect(body).toContain(`missing-cup.${DOMAIN}`);
  });

  test("dashboard addresses are sent to the primary site", async () => {
    const a = startTabbycat("<html><body>A</body></html>");
    servers.push(a.server);
    await makeInstance(SLUG_A, a.port);
    createdSlugs.push(SLUG_A);

    const res = await handleTournamentHostRequest(
      request(`${SLUG_A}.${DOMAIN}`, "/hosting"),
      new URL(`https://${SLUG_A}.${DOMAIN}/hosting`),
    );
    expect(res?.status).toBe(302);
    expect(res!.headers.get("location")).toBe(`${config.baseUrl}/hosting`);
  });

  test("the API and the app bundle are left to the normal app", async () => {
    const a = startTabbycat("<html><body>A</body></html>");
    servers.push(a.server);
    await makeInstance(SLUG_A, a.port);
    createdSlugs.push(SLUG_A);

    expect(
      await handleTournamentHostRequest(
        request(`${SLUG_A}.${DOMAIN}`, "/api/health"),
        new URL(`https://${SLUG_A}.${DOMAIN}/api/health`),
      ),
    ).toBeNull();
    expect(
      await handleTournamentHostRequest(
        request(`${SLUG_A}.${DOMAIN}`, "/assets/index.js"),
        new URL(`https://${SLUG_A}.${DOMAIN}/assets/index.js`),
      ),
    ).toBeNull();
  });

  test("a private tournament still requires a sign-in on its own hostname", async () => {
    const a = startTabbycat("<html><body>A</body></html>");
    servers.push(a.server);
    await makeInstance(SLUG_A, a.port, { is_public: 0 });
    createdSlugs.push(SLUG_A);

    const res = await handleTournamentHostRequest(
      request(`${SLUG_A}.${DOMAIN}`, "/"),
      new URL(`https://${SLUG_A}.${DOMAIN}/`),
    );
    expect(res?.status).toBe(401);
    expect(await res!.text()).toContain("Sign in");
  });

  test("an old /t path is permanently redirected to the tournament hostname", async () => {
    const originalBase = config.baseUrl;
    config.baseUrl = `https://${DOMAIN}`;
    try {
      expect(canonicalDomainsEnabled()).toBe(true);
      const a = startTabbycat("<html><body>A</body></html>");
      servers.push(a.server);
      await makeInstance(SLUG_A, a.port);
      createdSlugs.push(SLUG_A);

      const url = new URL(`https://${DOMAIN}/t/${SLUG_A}/round/1/draw/?foo=bar`);
      const res = await handleTournamentRequest(
        new Request(url, { headers: { host: DOMAIN } }),
        url,
      );
      expect(res?.status).toBe(301);
      expect(res?.headers.get("location")).toBe(
        `https://${SLUG_A}.${DOMAIN}/round/1/draw/?foo=bar`,
      );
      // The tournament process is not contacted for an old address.
      expect(a.seen.length).toBe(0);

      // Lintel's own health checks use loopback and must see Tabbycat, not a
      // public redirect, even when the canonical domain is configured.
      const healthUrl = new URL(`http://127.0.0.1/t/${SLUG_A}/`);
      const health = await handleTournamentRequest(new Request(healthUrl), healthUrl);
      expect(health?.status).toBe(200);
      expect(a.seen.at(-1)?.path).toBe(`/${SLUG_A}/`);
    } finally {
      config.baseUrl = originalBase;
    }
  });

  test("a POST to an old address is redirected without losing the method", async () => {
    const originalBase = config.baseUrl;
    config.baseUrl = `https://${DOMAIN}`;
    try {
      const a = startTabbycat("<html><body>A</body></html>");
      servers.push(a.server);
      await makeInstance(SLUG_A, a.port);
      createdSlugs.push(SLUG_A);
      const url = new URL(`https://${DOMAIN}/t/${SLUG_A}/admin/`);
      const res = await handleTournamentRequest(
        new Request(url, { method: "POST", headers: { host: DOMAIN } }),
        url,
      );
      expect(res?.status).toBe(308);
    } finally {
      config.baseUrl = originalBase;
    }
  });

  test("a local base URL does not invent a redirect to a public domain", () => {
    expect(canonicalDomainsEnabled()).toBe(false);
  });

  test("redirects on a tournament hostname are stripped to the root", () => {
    expect(rewriteLocationForCanonicalHost(`/t/${SLUG_A}/admin/`, SLUG_A)).toBe("/admin/");
    expect(rewriteLocationForCanonicalHost(`/t/${SLUG_A}/`, SLUG_A)).toBe("/");
    expect(rewriteLocationForCanonicalHost(`/t/${SLUG_A}`, SLUG_A)).toBe("/");
    expect(rewriteLocationForCanonicalHost("/accounts/login/?next=/admin/", SLUG_A)).toBe(
      "/accounts/login/?next=/admin/",
    );
    expect(
      rewriteLocationForCanonicalHost(`https://${SLUG_A}.${DOMAIN}/t/${SLUG_A}/admin/`, SLUG_A),
    ).toBe(`https://${SLUG_A}.${DOMAIN}/admin/`);
    const login = rewriteLocationForCanonicalHost(`/accounts/login/?next=/t/${SLUG_A}/admin/`, SLUG_A);
    expect(new URL(login, "https://host.invalid").searchParams.get("next")).toBe("/admin/");
    expect(login).not.toContain(`/t/${SLUG_A}`);
    // Root-level Tabbycat pages are mounted at /t and have no slug.
    expect(rewriteLocationForCanonicalHost("/t/database/auth/user/1/change/", SLUG_A)).toBe(
      "/database/auth/user/1/change/",
    );
    expect(rewriteLocationForCanonicalHost("/t/accounts/login/?next=/t/database/", SLUG_A)).toBe(
      "/accounts/login/?next=%2Fdatabase%2F",
    );
  });

  test("ordinary hosts are not treated as tournaments", async () => {
    expect(
      await handleTournamentHostRequest(
        request("lintel-ayoistooslicks-projects.vercel.app", "/"),
        new URL("https://lintel-ayoistooslicks-projects.vercel.app/"),
      ),
    ).toBeNull();
    expect(
      await handleTournamentHostRequest(request(DOMAIN, "/"), new URL(`https://${DOMAIN}/`)),
    ).toBeNull();
    expect(
      await handleTournamentHostRequest(
        request(`www.${DOMAIN}`, "/"),
        new URL(`https://www.${DOMAIN}/`),
      ),
    ).not.toBeNull();
  });
});
