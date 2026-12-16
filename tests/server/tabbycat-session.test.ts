import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { config } from "../../src/server/config";
import { handleTournamentRequest } from "../../src/server/http/proxy";
import {
  TABBYCAT_SESSION_MAX_AGE_SECONDS,
  renderLintelSettings,
} from "../../src/server/tabbycat/settingsTemplate";
import { instanceEnv, writeInstanceSettings } from "../../src/server/tabbycat/runtime";
import type { InstanceRow } from "../../src/server/instances/service";

const SLUG = "session-cup";
const PASSWORD = "correct-horse-battery";

interface StoredSession {
  username: string;
  expiresAt: number;
}

interface MockOptions {
  slug: string;
  stateFile: string;
  env: Record<string, string>;
  clock: { offsetMs: number };
}

interface Seen {
  method: string;
  path: string;
  cookie: string;
  contentLength: string | null;
}

interface MockTabbycat {
  server: { stop: (force?: boolean) => void; port?: number };
  port: number;
  seen: Seen[];
  clock: { offsetMs: number };
}

function readState(stateFile: string): { sessions: Record<string, StoredSession> } {
  try {
    const parsed = JSON.parse(readFileSync(stateFile, "utf8")) as {
      sessions?: Record<string, StoredSession>;
    };
    return { sessions: parsed.sessions ?? {} };
  } catch {
    return { sessions: {} };
  }
}

function writeState(stateFile: string, state: { sessions: Record<string, StoredSession> }): void {
  writeFileSync(stateFile, JSON.stringify(state));
}

function parseCookies(header: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

function cookiePair(setCookie: string): string {
  return setCookie.split(";")[0]!.trim();
}

function escapeHeaderValue(value: string): string {
  return value.replace(/[\r\n]/g, " ");
}

/**
 * A small but faithful stand-in for Django's database-backed session store and
 * its login/logout views. Sessions are written to a file so they survive a
 * stopped and restarted "Tabbycat process"; the cookie names, path, lifetime,
 * HttpOnly, SameSite and Secure attributes come from the same instanceEnv that
 * drives the generated Django settings.
 */
function startMockTabbycat(opts: MockOptions): MockTabbycat {
  const names = {
    session: opts.env.LINTEL_SESSION_COOKIE_NAME!,
    csrf: opts.env.LINTEL_CSRF_COOKIE_NAME!,
  };
  const cookiePath = opts.env.LINTEL_COOKIE_PATH ?? "/t";
  const secure = opts.env.LINTEL_COOKIE_SECURE === "1";
  const now = () => Date.now() + opts.clock.offsetMs;
  const seen: Seen[] = [];

  function cookieHeader(name: string, value: string, maxAge: number, expires?: Date): string {
    const parts = [
      `${name}=${value}`,
      `Path=${cookiePath}`,
      `Max-Age=${maxAge}`,
      "HttpOnly",
      "SameSite=Lax",
    ];
    if (expires) parts.push(`Expires=${expires.toUTCString()}`);
    if (secure) parts.push("Secure");
    return parts.join("; ");
  }

  function validSession(req: Request): { token: string; username: string } | null {
    const cookies = parseCookies(req.headers.get("cookie") ?? "");
    const token = cookies[names.session];
    if (!token) return null;
    const state = readState(opts.stateFile);
    const session = state.sessions[token];
    if (!session || session.expiresAt <= now()) return null;
    return { token, username: session.username };
  }

  function refreshSession(token: string): string {
    const state = readState(opts.stateFile);
    const session = state.sessions[token];
    if (!session) return "";
    const expiresAt = now() + TABBYCAT_SESSION_MAX_AGE_SECONDS * 1000;
    session.expiresAt = expiresAt;
    writeState(opts.stateFile, state);
    return cookieHeader(
      names.session,
      token,
      TABBYCAT_SESSION_MAX_AGE_SECONDS,
      new Date(expiresAt),
    );
  }

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      seen.push({
        method: req.method,
        path: url.pathname,
        cookie: req.headers.get("cookie") ?? "",
        contentLength: req.headers.get("content-length"),
      });

      if (url.pathname === "/accounts/login/" && req.method === "GET") {
        const csrf = `csrf-${crypto.randomUUID()}`;
        const html = `<!doctype html><html><body><form method="post" action="/accounts/login/">
<input type="hidden" name="csrfmiddlewaretoken" value="${csrf}">
<input name="username"><input name="password" type="password"></form></body></html>`;
        return new Response(html, {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Set-Cookie": `${names.csrf}=${csrf}; Path=${cookiePath}; SameSite=Lax${secure ? "; Secure" : ""}`,
          },
        });
      }

      if (url.pathname === "/accounts/login/" && req.method === "POST") {
        const raw = await req.text();
        const form = new URLSearchParams(raw);
        const cookies = parseCookies(req.headers.get("cookie") ?? "");
        const lengthMatches = req.headers.get("content-length") === String(Buffer.byteLength(raw));
        const csrfOk =
          Boolean(form.get("csrfmiddlewaretoken")) &&
          form.get("csrfmiddlewaretoken") === cookies[names.csrf];
        if (
          !lengthMatches ||
          !csrfOk ||
          form.get("username") !== opts.slug ||
          form.get("password") !== PASSWORD
        ) {
          return new Response("CSRF failed", { status: 403 });
        }
        const token = crypto.randomUUID().replace(/-/g, "");
        const state = readState(opts.stateFile);
        const expiresAt = now() + TABBYCAT_SESSION_MAX_AGE_SECONDS * 1000;
        state.sessions[token] = { username: opts.slug, expiresAt };
        writeState(opts.stateFile, state);
        return new Response(null, {
          status: 302,
          headers: {
            Location: `/t/${opts.slug}/admin/`,
            "Set-Cookie": cookieHeader(
              names.session,
              token,
              TABBYCAT_SESSION_MAX_AGE_SECONDS,
              new Date(expiresAt),
            ),
          },
        });
      }

      if (url.pathname === "/accounts/logout/") {
        if (req.method !== "POST") {
          return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
        }
        const cookies = parseCookies(req.headers.get("cookie") ?? "");
        const token = cookies[names.session];
        if (token) {
          const state = readState(opts.stateFile);
          delete state.sessions[token];
          writeState(opts.stateFile, state);
        }
        return new Response(null, {
          status: 302,
          headers: {
            Location: `/t/${opts.slug}/`,
            "Set-Cookie": cookieHeader(names.session, "", 0, new Date(0)),
          },
        });
      }

      const adminPath = `/${opts.slug}/admin/`;
      const assistantPath = `/${opts.slug}/assistant/`;
      const publicPath = `/${opts.slug}/`;
      if (url.pathname === adminPath || url.pathname === assistantPath) {
        const session = validSession(req);
        if (!session) {
          const next = `${cookiePath === "/" ? "" : `/t/${opts.slug}`}${url.pathname}`;
          return new Response(null, {
            status: 302,
            headers: {
              Location: `${cookiePath === "/" ? "" : `/t/${opts.slug}`}/accounts/login/?next=${encodeURIComponent(next)}`,
            },
          });
        }
        const refreshed = refreshSession(session.token);
        const html =
          url.pathname === adminPath
            ? `<!doctype html><html><body><div id="sidebar">admin</div></body></html>`
            : `<!doctype html><html><body><div id="vueMount"></div></body></html>`;
        return new Response(html, {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            ...(refreshed ? { "Set-Cookie": refreshed } : {}),
          },
        });
      }
      if (url.pathname === publicPath) {
        return new Response(
          `<!doctype html><html><body><div id="pageTitle">public</div></body></html>`,
          { headers: { "Content-Type": "text/html; charset=utf-8" } },
        );
      }

      return new Response(escapeHeaderValue("Not found"), { status: 404 });
    },
  });

  return { server, port: server.port ?? 0, seen, clock: opts.clock };
}

function makeInstance(port: number, dir: string): InstanceRow {
  return {
    id: "ins_session_test",
    user_id: "usr_session_test",
    name: "Session Cup",
    slug: SLUG,
    tabbycat_version: config.defaultTabbycatVersion,
    rounds: 4,
    port,
    status: "running",
    pid: process.pid,
    admin_username: SLUG,
    admin_password_enc: "encrypted-placeholder",
    is_public: 1,
    dir,
    health_status: "healthy",
    health_message: "",
    health_checked_at: Date.now(),
    last_error: null,
    deploy_job_id: null,
    deploy_stage: "health",
    deploy_stage_at: Date.now(),
    deploy_stage_history: "[]",
    created_at: Date.now(),
    updated_at: Date.now(),
    deleted_at: null,
    access_token: "atk_test",
    expires_at: null,
  };
}

function canonicalUrl(pathname: string): URL {
  return new URL(`https://${SLUG}.${config.tournamentDomain}/t/${SLUG}${pathname}`);
}

async function callCanonical(
  instance: InstanceRow,
  pathname: string,
  init: RequestInit = {},
): Promise<Response> {
  const url = canonicalUrl(pathname);
  const headers = new Headers(init.headers);
  if (!headers.has("host")) headers.set("host", url.host);
  const res = await handleTournamentRequest(new Request(url, { ...init, headers }), url, {
    instance,
    canonicalHost: true,
  });
  if (!res) throw new Error(`Lintel did not route ${pathname}`);
  return res;
}

async function callMain(instance: InstanceRow, pathname: string, init: RequestInit = {}): Promise<Response> {
  const url = new URL(`https://lintel.test${pathname}`);
  const headers = new Headers(init.headers);
  if (!headers.has("host")) headers.set("host", url.host);
  const res = await handleTournamentRequest(new Request(url, { ...init, headers }), url, { instance });
  if (!res) throw new Error(`Lintel did not route ${pathname}`);
  return res;
}

interface LoginResult {
  sessionPair: string;
  sessionToken: string;
  setCookies: string[];
  response: Response;
}

async function login(
  instance: InstanceRow,
  canonical = true,
  password = PASSWORD,
): Promise<LoginResult> {
  const requestFn = canonical ? callCanonical : callMain;
  const loginPath = canonical ? "/accounts/login/" : `/t/${SLUG}/accounts/login/`;
  const adminPath = canonical ? "/admin/" : `/t/${SLUG}/admin/`;
  const origin = canonical ? `https://${SLUG}.${config.tournamentDomain}` : "https://lintel.test";
  const csrfRes = await requestFn(instance, loginPath);
  expect(csrfRes.status).toBe(200);
  const csrfSet = csrfRes.headers.getSetCookie();
  const csrfPair = csrfSet.map(cookiePair).find((c) => c.startsWith(`csrftoken_${SLUG}=`))!;
  expect(csrfPair).toBeTruthy();
  const html = await csrfRes.text();
  const csrfToken =
    /name="csrfmiddlewaretoken"[^>]*value="([^"]+)"/i.exec(html)?.[1] ?? "";
  expect(csrfToken).not.toBe("");

  const form = new URLSearchParams({
    username: instance.slug,
    password,
    csrfmiddlewaretoken: csrfToken,
    next: adminPath,
  }).toString();
  const res = await requestFn(instance, loginPath, {
    method: "POST",
    headers: {
      cookie: csrfPair,
      origin,
      referer: `${origin}${loginPath}`,
      "content-type": "application/x-www-form-urlencoded",
      "content-length": String(Buffer.byteLength(form)),
    },
    body: form,
  });
  expect(res.status).toBe(302);
  const setCookies = res.headers.getSetCookie();
  const sessionSet = setCookies.find((c) => c.startsWith(`sessionid_${SLUG}=`))!;
  expect(sessionSet).toBeTruthy();
  const sessionPair = cookiePair(sessionSet);
  const sessionToken = decodeURIComponent(sessionPair.slice(`sessionid_${SLUG}=`.length));
  return { sessionPair, sessionToken, setCookies, response: res };
}

const servers: MockTabbycat[] = [];
const tempDirs: string[] = [];

beforeEach(() => {
  servers.length = 0;
  tempDirs.length = 0;
});

afterEach(() => {
  while (servers.length > 0) servers.pop()!.server.stop(true);
  while (tempDirs.length > 0) {
    try {
      // Leave temp data for the OS to clean; these directories are tiny.
    } finally {
      tempDirs.pop();
    }
  }
});

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), "lintel-session-instance-"));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, "code", "tabbycat", "settings"), { recursive: true });
  const stateFile = path.join(dir, "django-session-store.json");
  writeFileSync(stateFile, JSON.stringify({ sessions: {} }));
  const clock = { offsetMs: 0 };
  const base = makeInstance(0, dir);
  const env = instanceEnv(base);
  const start = () => {
    const mock = startMockTabbycat({ slug: SLUG, stateFile, env, clock });
    servers.push(mock);
    return mock;
  };
  const mock = start();
  const instance = { ...base, port: mock.port };
  return { dir, stateFile, clock, env, mock, instance, start };
}

describe("Tabbycat session persistence", () => {
  test("login sets a persistent cookie and survives a browser restart", async () => {
    const { instance, mock, stateFile } = setup();
    const loginResult = await login(instance);

    expect(loginResult.response.headers.get("location")).toBe("/admin/");
    const sessionSet = loginResult.setCookies.find((c) => c.startsWith(`sessionid_${SLUG}=`))!;
    expect(sessionSet).toContain("Path=/");
    expect(sessionSet).toContain("HttpOnly");
    expect(sessionSet).toContain("SameSite=Lax");
    expect(sessionSet).toContain(`Max-Age=${TABBYCAT_SESSION_MAX_AGE_SECONDS}`);
    expect(sessionSet).toContain("Secure");
    expect(sessionSet).not.toContain("Max-Age=0");
    // It is a persistent cookie, not one that dies when the browser closes.
    expect(sessionSet).toMatch(/Expires=/i);

    // A fresh browser process has no memory, only the stored persistent cookie.
    const restartedBrowser = await callCanonical(instance, "/admin/", {
      headers: { cookie: loginResult.sessionPair },
    });
    expect(restartedBrowser.status).toBe(200);
    expect(await restartedBrowser.text()).toContain('id="sidebar"');
    // The browser sent the cookie to Lintel, and Lintel forwarded it to Tabbycat.
    expect(mock.seen.at(-1)?.path).toBe(`/${SLUG}/admin/`);
    expect(mock.seen.at(-1)?.cookie).toContain(loginResult.sessionPair);
    // The session record lives on disk in the persistent store, not in memory.
    expect(readState(stateFile).sessions[loginResult.sessionToken]?.username).toBe(SLUG);
  });

  test("login survives a Lintel backend restart", async () => {
    const { instance } = setup();
    const loginResult = await login(instance);

    // A backend restart creates fresh module state; only persisted cookies and
    // the database session remain.
    const freshProxy = (await import(
      `../../src/server/http/proxy.ts?backend-restart=${Date.now()}`
    )) as typeof import("../../src/server/http/proxy");
    const url = canonicalUrl("/admin/");
    const headers = new Headers({ host: url.host, cookie: loginResult.sessionPair });
    const res = await freshProxy.handleTournamentRequest(new Request(url, { headers }), url, {
      instance,
      canonicalHost: true,
    });
    expect(res?.status).toBe(200);
    expect(await res!.text()).toContain('id="sidebar"');
  });

  test("login survives a Tabbycat process restart", async () => {
    const { instance, mock, start } = setup();
    const loginResult = await login(instance);

    mock.server.stop(true);
    servers.pop();
    const restarted = start();
    const restartedInstance = { ...instance, port: restarted.port };
    const res = await callCanonical(restartedInstance, "/admin/", {
      headers: { cookie: loginResult.sessionPair },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('id="sidebar"');
    expect(restarted.seen.at(-1)?.path).toBe(`/${SLUG}/admin/`);
  });

  test("login survives a tournament rebuild and settings regeneration", async () => {
    const { instance, env, start } = setup();
    const loginResult = await login(instance);

    // A rebuild regenerates lintel_settings.py and starts a new process with
    // the same deterministic signing key, cookie configuration and database.
    writeInstanceSettings(instance);
    expect(writeInstanceSettings(instance)).toBe(false);
    expect(renderLintelSettings()).toContain('SESSION_ENGINE = "django.contrib.sessions.backends.db"');
    const rebuiltEnv = instanceEnv(instance);
    expect(rebuiltEnv.LINTEL_DJANGO_SECRET_KEY).toBe(env.LINTEL_DJANGO_SECRET_KEY);
    expect(rebuiltEnv.LINTEL_SESSION_COOKIE_NAME).toBe(env.LINTEL_SESSION_COOKIE_NAME);
    expect(rebuiltEnv.LINTEL_COOKIE_PATH).toBe(env.LINTEL_COOKIE_PATH);

    const rebuilt = start();
    const res = await callCanonical({ ...instance, port: rebuilt.port }, "/admin/", {
      headers: { cookie: loginResult.sessionPair },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('id="sidebar"');
  });

  test("routine inactivity keeps the session and moves expiry forward, never backward", async () => {
    const { instance, clock, stateFile } = setup();
    const loginResult = await login(instance);
    const initialExpiry = readState(stateFile).sessions[loginResult.sessionToken]!.expiresAt;

    // 30 days of inactivity is well beyond Django's old two-week default.
    clock.offsetMs = 30 * 24 * 60 * 60 * 1000;
    const afterIdle = await callCanonical(instance, "/admin/", {
      headers: { cookie: loginResult.sessionPair },
    });
    expect(afterIdle.status).toBe(200);
    const refreshed = afterIdle.headers.getSetCookie().find((c) => c.startsWith(`sessionid_${SLUG}=`))!;
    expect(refreshed).toContain(`Max-Age=${TABBYCAT_SESSION_MAX_AGE_SECONDS}`);
    const extendedExpiry = readState(stateFile).sessions[loginResult.sessionToken]!.expiresAt;
    expect(extendedExpiry).toBeGreaterThan(initialExpiry);

    // Another 300 days with activity keeps the same valid session.
    clock.offsetMs += 300 * 24 * 60 * 60 * 1000;
    const afterMoreActivity = await callCanonical(instance, "/admin/", {
      headers: { cookie: loginResult.sessionPair },
    });
    expect(afterMoreActivity.status).toBe(200);

    // Activity never revoked the session or changed its identifier.
    expect(readState(stateFile).sessions[loginResult.sessionToken]).toBeTruthy();
  });

  test("an expired session requires authentication again", async () => {
    const { instance, clock, stateFile } = setup();
    const loginResult = await login(instance);
    const session = readState(stateFile).sessions[loginResult.sessionToken]!;
    clock.offsetMs = session.expiresAt - Date.now() + 1000;
    const res = await callCanonical(instance, "/admin/", {
      headers: { cookie: loginResult.sessionPair },
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("/accounts/login/");
  });

  test("cookie forwarding preserves the session cookie through the Lintel proxy", async () => {
    const { instance, mock } = setup();
    const csrfRes = await callCanonical(instance, "/accounts/login/");
    const csrfPair = csrfRes.headers.getSetCookie().map(cookiePair).find((c) => c.startsWith(`csrftoken_${SLUG}=`))!;
    const csrfToken = /name="csrfmiddlewaretoken"[^>]*value="([^"]+)"/i.exec(await csrfRes.text())?.[1] ?? "";
    const form = new URLSearchParams({
      username: SLUG,
      password: PASSWORD,
      csrfmiddlewaretoken: csrfToken,
    }).toString();
    const res = await callCanonical(instance, "/accounts/login/", {
      method: "POST",
      headers: {
        cookie: csrfPair,
        origin: `https://${SLUG}.${config.tournamentDomain}`,
        "content-type": "application/x-www-form-urlencoded",
        "content-length": String(Buffer.byteLength(form)),
      },
      body: form,
    });
    expect(res.status).toBe(302);
    // Both directions: the CSRF cookie reached Django, and the session cookie
    // Django sent reached the browser with its attributes and root path.
    const loginPost = mock.seen.find((entry) => entry.method === "POST");
    expect(loginPost?.cookie).toContain(csrfPair);
    expect(loginPost?.contentLength).toBe(String(Buffer.byteLength(form)));
    const sessionSet = res.headers.getSetCookie().find((c) => c.startsWith(`sessionid_${SLUG}=`))!;
    expect(sessionSet).not.toContain("Path=/t");
    expect(sessionSet).toContain("Path=/;");
    expect(sessionSet).toContain("HttpOnly");
    expect(sessionSet).toContain("SameSite=Lax");
    expect(sessionSet).toContain("Secure");
  });

  test("the main-site mount keeps the /t cookie path", async () => {
    const { instance } = setup();
    const loginResult = await login(instance, false);
    const sessionSet = loginResult.setCookies.find((c) => c.startsWith(`sessionid_${SLUG}=`))!;
    expect(sessionSet).toContain("Path=/t");
    expect(sessionSet).toContain(`Max-Age=${TABBYCAT_SESSION_MAX_AGE_SECONDS}`);
    const res = await callMain(instance, `/t/${SLUG}/admin/`, {
      headers: { cookie: loginResult.sessionPair },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('id="sidebar"');
  });

  test("independent browsers keep independent sessions", async () => {
    const { instance, stateFile } = setup();
    const laptop = await login(instance);
    const phone = await login(instance);
    expect(laptop.sessionToken).not.toBe(phone.sessionToken);
    expect(Object.keys(readState(stateFile).sessions).sort()).toEqual(
      [laptop.sessionToken, phone.sessionToken].sort(),
    );

    for (const session of [laptop, phone]) {
      const res = await callCanonical(instance, "/admin/", {
        headers: { cookie: session.sessionPair },
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('id="sidebar"');
    }
  });

  test("logout revokes only that device and clears its cookies", async () => {
    const { instance, mock, stateFile } = setup();
    const laptop = await login(instance);
    const phone = await login(instance);
    const origin = `https://${SLUG}.${config.tournamentDomain}`;

    const logout = await callCanonical(instance, "/accounts/logout/", {
      method: "POST",
      headers: {
        cookie: laptop.sessionPair,
        origin,
        referer: `${origin}/admin/`,
        "content-length": "0",
      },
    });
    expect(logout.status).toBe(303);
    expect(logout.headers.get("location")).toBe("/");
    const cleared = logout.headers.getSetCookie();
    for (const name of [`sessionid_${SLUG}`, `csrftoken_${SLUG}`]) {
      const header = cleared.find((c) => c.startsWith(`${name}=`))!;
      expect(header).toContain("Max-Age=0");
      expect(header).toContain("Path=/");
      expect(header).toContain("HttpOnly");
      expect(header).toContain("SameSite=Lax");
      expect(header).toContain("Secure");
    }
    // The proxy really asked Django to log out, which deleted only this session.
    expect(mock.seen.at(-1)?.method).toBe("POST");
    expect(mock.seen.at(-1)?.path).toBe("/accounts/logout/");
    const sessions = readState(stateFile).sessions;
    expect(sessions[laptop.sessionToken]).toBeUndefined();
    expect(sessions[phone.sessionToken]).toBeTruthy();

    // The logged-out browser cannot reuse its old cookie.
    const reused = await callCanonical(instance, "/admin/", {
      headers: { cookie: laptop.sessionPair },
    });
    expect(reused.status).toBe(302);
    expect(reused.headers.get("location")).toContain("/accounts/login/");

    // The other device is still signed in.
    const stillIn = await callCanonical(instance, "/admin/", {
      headers: { cookie: phone.sessionPair },
    });
    expect(stillIn.status).toBe(200);
    expect(await stillIn.text()).toContain('id="sidebar"');
  });

  test("the shared root-level logout address also forwards to Django and clears /t", async () => {
    const { instance, mock, stateFile } = setup();
    const laptop = await login(instance, false);
    const phone = await login(instance, false);
    const url = new URL(`https://lintel.test/t/accounts/logout/`);
    const res = await handleTournamentRequest(
      new Request(url, {
        method: "POST",
        headers: {
          host: url.host,
          cookie: laptop.sessionPair,
          referer: `https://lintel.test/t/${SLUG}/admin/`,
          "content-length": "0",
        },
      }),
      url,
      { instance },
    );
    expect(res?.status).toBe(303);
    expect(res?.headers.get("location")).toBe(`/t/${SLUG}/`);
    expect(mock.seen.at(-1)?.path).toBe("/accounts/logout/");
    expect(mock.seen.at(-1)?.cookie).toContain(laptop.sessionPair);
    const cleared = res!.headers.getSetCookie().find((c) => c.startsWith(`sessionid_${SLUG}=`))!;
    expect(cleared).toContain("Max-Age=0");
    expect(cleared).toContain("Path=/t");
    expect(readState(stateFile).sessions[laptop.sessionToken]).toBeUndefined();
    expect(readState(stateFile).sessions[phone.sessionToken]).toBeTruthy();
  });

  test("GET logout does not revoke a valid session", async () => {
    const { instance, stateFile } = setup();
    const laptop = await login(instance);
    const res = await callCanonical(instance, "/accounts/logout/", {
      headers: { cookie: laptop.sessionPair },
    });
    expect(res.status).toBe(405);
    expect(readState(stateFile).sessions[laptop.sessionToken]).toBeTruthy();
    const stillIn = await callCanonical(instance, "/admin/", {
      headers: { cookie: laptop.sessionPair },
    });
    expect(stillIn.status).toBe(200);
  });

  test("a deliberately revoked session requires authentication again", async () => {
    const { instance, stateFile } = setup();
    const laptop = await login(instance);
    const phone = await login(instance);

    // Simulate a server-side revocation or credential reset for one session.
    const state = readState(stateFile);
    delete state.sessions[laptop.sessionToken];
    writeState(stateFile, state);

    const revoked = await callCanonical(instance, "/admin/", {
      headers: { cookie: laptop.sessionPair },
    });
    expect(revoked.status).toBe(302);
    expect(revoked.headers.get("location")).toContain("/accounts/login/");
    const other = await callCanonical(instance, "/admin/", {
      headers: { cookie: phone.sessionPair },
    });
    expect(other.status).toBe(200);
  });
});
