import { config } from "../config";
import type { InstanceRow } from "../instances/service";
import { PROXY_ERROR_MARKER, handleTournamentRequest } from "../http/proxy";
import { isProcessAlive } from "./exec";
import { probeInstance } from "./runtime";
import { InstanceScriptError } from "./python";
import { getStoredTabbycatPassword, TabbycatCredentialError } from "./credentials";
import { tabbycatCookieNames } from "../http/cookies";

/**
 * Health checks for the tournament interface.
 *
 * "Gunicorn is listening" is not health. A tournament is healthy only when its
 * public `/t/<slug>/` route really serves Tabbycat — not the Lintel app shell,
 * not a proxy error page — and when Lintel can still sign in to it. Each layer
 * is reported on its own so a failure names the layer that broke.
 */
export type AccessStatus = "ok" | "attention" | "failing" | "unknown";

export interface AccessLayer {
  status: AccessStatus;
  detail: string;
}

export interface TournamentAccessReport {
  layers: {
    process: AccessLayer;
    local: AccessLayer;
    publicRoute: AccessLayer;
    authenticated: AccessLayer;
  };
  /**
   * The three interfaces an organiser actually uses. A tournament can serve its
   * welcome page and still 404 on /admin/ or /assistant/, so each one is
   * checked by name instead of being assumed to follow from the public page.
   */
  areas?: {
    public: AccessLayer;
    assistant: AccessLayer;
    admin: AccessLayer;
  };
  /** True when every layer that must work is working. */
  ok: boolean;
  summary: string;
}

const HTML_MARKERS = ["csrfmiddlewaretoken", "tabbycat"];
const LINTEL_SPA_MARKER = /<div id="root"|src="\/assets\//i;

export interface ManualTabbycatSession {
  /** Cookie header that authenticates as the tournament's own administrator. */
  cookie: string;
  username: string;
}

function responseCookies(res: Response): string[] {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  const single = res.headers.get("set-cookie");
  return single ? [single] : [];
}

function cookiePair(cookies: string[], name: string): string | null {
  for (const cookie of cookies) {
    const first = cookie.split(";")[0]?.trim() ?? "";
    if (first.startsWith(`${name}=`)) return first;
  }
  return null;
}

/**
 * Sign in the way a person does: load the login form, send the username and
 * password to Tabbycat's login endpoint with its CSRF token, and keep the
 * session cookie Tabbycat returns. No Django session is minted behind its back.
 */
export async function loginToTabbycatManually(
  instance: InstanceRow,
  password: string,
): Promise<ManualTabbycatSession> {
  const loginPath = `/t/${instance.slug}/accounts/login/`;
  const names = tabbycatCookieNames(instance.slug);
  const getUrl = new URL(`http://127.0.0.1${loginPath}`);
  const getRes = await handleTournamentRequest(
    new Request(getUrl, { headers: { "user-agent": "lintel-health-check" } }),
    getUrl,
    { instance, internal: true },
  );
  if (!getRes) throw new Error("Lintel did not route the Tabbycat login page.");
  if (getRes.status >= 400) throw new Error(`The Tabbycat login page returned HTTP ${getRes.status}.`);
  const getCookies = responseCookies(getRes);
  const csrfCookie = cookiePair(getCookies, names.csrf);
  const csrfValue = csrfCookie ? csrfCookie.slice(names.csrf.length + 1) : "";
  const body = await getRes.text().catch(() => "");
  const formToken =
    /name="csrfmiddlewaretoken"[^>]*value="([^"]+)"/i.exec(body)?.[1] ??
    /value="([^"]+)"[^>]*name="csrfmiddlewaretoken"/i.exec(body)?.[1] ??
    csrfValue;
  if (!formToken) throw new Error("The Tabbycat login form did not include a CSRF token.");

  const postUrl = new URL(`http://127.0.0.1${loginPath}`);
  const form = new URLSearchParams({
    username: instance.slug,
    password,
    csrfmiddlewaretoken: formToken,
    next: `/t/${instance.slug}/admin/`,
  });
  const formBody = form.toString();
  const headers: Record<string, string> = {
    "user-agent": "lintel-health-check",
    "content-type": "application/x-www-form-urlencoded",
    // Django reads exactly CONTENT_LENGTH bytes from a form body. A Request
    // built from a string has no content-length header, so without this the
    // proxy sends a chunked body, Django sees an empty form, and the CSRF
    // check rejects the sign-in with HTTP 403.
    "content-length": String(Buffer.byteLength(formBody)),
    origin: config.baseUrl,
    referer: `http://127.0.0.1${loginPath}`,
  };
  if (csrfCookie) headers.cookie = csrfCookie;
  const postRes = await handleTournamentRequest(
    new Request(postUrl, { method: "POST", headers, body: formBody }),
    postUrl,
    { instance, internal: true },
  );
  if (!postRes) throw new Error("Lintel did not route the Tabbycat login request.");
  const cookies = responseCookies(postRes);
  const sessionCookie = cookiePair(cookies, names.session);
  if (!sessionCookie) {
    if (postRes.status >= 400) {
      throw new Error(`Tabbycat did not create a session at login (HTTP ${postRes.status}).`);
    }
    throw new Error("Tabbycat rejected the stored username and password at its login page.");
  }
  return { cookie: sessionCookie, username: instance.slug };
}

async function manualSession(
  instance: InstanceRow,
  existing?: ManualTabbycatSession,
): Promise<ManualTabbycatSession> {
  if (existing) return existing;
  return loginToTabbycatManually(instance, getStoredTabbycatPassword(instance));
}

async function readHtml(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "";
  }
}

/**
 * True when a response came from Tabbycat rather than from Lintel's own error
 * page or the single-page app.
 */
export async function looksLikeTabbycat(res: Response): Promise<boolean> {
  if (res.status >= 400) return false;
  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.includes("text/html")) return res.status < 400;
  const body = await readHtml(res);
  if (body.includes(PROXY_ERROR_MARKER)) return false;
  if (LINTEL_SPA_MARKER.test(body)) return false;
  return HTML_MARKERS.some((marker) => body.toLowerCase().includes(marker));
}

async function probeRoute(
  instance: InstanceRow,
  pathname: string,
  opts: { cookie?: string; internal?: boolean } = {},
): Promise<{ layer: AccessLayer; response: Response | null }> {
  const url = new URL(`http://127.0.0.1${pathname}`);
  const headers: Record<string, string> = { "user-agent": "lintel-health-check" };
  if (opts.cookie) headers.cookie = opts.cookie;
  try {
    const res = await handleTournamentRequest(new Request(url, { headers }), url, {
      instance,
      internal: opts.internal === true,
    });
    if (!res) {
      return {
        layer: { status: "failing", detail: `Lintel did not route ${pathname} to the tournament at all.` },
        response: null,
      };
    }
    return { layer: { status: "ok", detail: "" }, response: res };
  } catch (err) {
    return {
      layer: {
        status: "failing",
        detail: `Checking ${pathname} failed: ${err instanceof Error ? err.message : String(err)}`,
      },
      response: null,
    };
  }
}

/**
 * The public route, exercised through the same function the HTTP server uses.
 * This is the check that was missing before: a listening gunicorn used to be
 * enough to report "healthy" even when the browser got the Lintel dashboard.
 */
export async function probePublicRoute(instance: InstanceRow): Promise<AccessLayer> {
  const path = `/t/${instance.slug}/`;
  let probe = await probeRoute(instance, path, { internal: false });

  if (!instance.is_public) {
    // Anonymous visitors must be stopped by the Lintel gate on a private
    // tournament. That is correct behaviour, not a broken route.
    if (probe.response && probe.response.status !== 401) {
      return {
        status: "failing",
        detail: `A private tournament answered an anonymous visitor with HTTP ${probe.response.status} instead of asking them to sign in.`,
      };
    }
    // Behind the gate, prove the tournament itself is served.
    probe = await probeRoute(instance, path, { internal: true });
  }

  const { layer, response } = probe;
  if (!response) return layer;
  if (response.status === 401) {
    return { status: "attention", detail: "The address asks visitors to sign in to Lintel, but Tabbycat could not be reached behind it." };
  }
  if (await looksLikeTabbycat(response)) {
    return { status: "ok", detail: `Served by Tabbycat (HTTP ${response.status}) through /t/${instance.slug}/.` };
  }
  return {
    status: "failing",
    detail: `The address answered with HTTP ${response.status}, but it did not return the Tabbycat interface. Visitors would see a Lintel page, not the tournament.`,
  };
}

/**
 * Check the stored credentials by logging in through Tabbycat's own login form.
 * This is what the credentials card relies on, so it is checked separately
 * from the public page. It never mints a session outside the login flow.
 */
export async function probeAuthenticatedAccess(
  instance: InstanceRow,
  existing?: ManualTabbycatSession,
): Promise<AccessLayer> {
  let session: ManualTabbycatSession;
  try {
    session = await manualSession(instance, existing);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      status: "failing",
      detail:
        err instanceof TabbycatCredentialError || err instanceof InstanceScriptError
          ? reason
          : `Tabbycat manual sign-in failed: ${reason}`,
    };
  }
  const { layer, response } = await probeRoute(instance, `/t/${instance.slug}/admin/`, {
    cookie: session.cookie,
    internal: true,
  });
  if (!response) return layer;
  if (response.status === 404) {
    return {
      status: "attention",
      detail: "The stored credentials signed in, but this tournament has no /admin/ page to prove it is accepted.",
    };
  }
  const location = response.headers.get("location") ?? "";
  if (response.status >= 300 && response.status < 400 && /login/i.test(location)) {
    return {
      status: "failing",
      detail: `Tabbycat did not keep the manual login session: it redirected to ${location}.`,
    };
  }
  if (response.status >= 400) {
    return {
      status: "failing",
      detail: `Tabbycat answered the signed-in request with HTTP ${response.status}.`,
    };
  }
  return { status: "ok", detail: "The stored username and password signed in through Tabbycat's login page as an administrator." };
}

/**
 * Check the three Tabbycat areas through the same proxy a browser uses, with
 * one real session. Each area is reported separately: this is what catches an
 * instance whose welcome page works but whose admin or assistant page 404s.
 */
export type AreaName = "public" | "assistant" | "admin";

export async function probeTabbycatAreas(
  instance: InstanceRow,
  existing?: ManualTabbycatSession,
): Promise<{ public: AccessLayer; assistant: AccessLayer; admin: AccessLayer }> {
  const unavailable = (detail: string): AccessLayer => ({ status: "failing", detail });
  let session: ManualTabbycatSession;
  try {
    session = await manualSession(instance, existing);
  } catch (err) {
    const detail = `Could not sign in with the stored Tabbycat credentials: ${err instanceof Error ? err.message : String(err)}`;
    return { public: unavailable(detail), assistant: unavailable(detail), admin: unavailable(detail) };
  }
  const cookie = session.cookie;
  /**
   * A status code alone is not proof. Each area must return the page that
   * belongs to it, so a redirect to the site index, a Lintel page or an empty
   * shell is reported as broken instead of healthy.
   */
  const pageMarkers: Record<AreaName, string> = {
    public: 'id="pageTitle"',
    assistant: 'id="vueMount"',
    admin: 'id="sidebar"',
  };
  const check = async (label: AreaName, suffix: string): Promise<AccessLayer> => {
    const pathname = `/t/${instance.slug}/${suffix}`;
    const { layer, response } = await probeRoute(instance, pathname, { cookie, internal: true });
    if (!response) return layer;
    const location = response.headers.get("location") ?? "";
    if (response.status >= 300 && response.status < 400) {
      return {
        status: "failing",
        detail: /login/i.test(location)
          ? `The ${label} page asked the signed-in user to log in again (${location}).`
          : `The ${label} page redirected to ${location || "another address"} instead of showing the page.`,
      };
    }
    if (response.status === 404) {
      return {
        status: "failing",
        detail: `The ${label} page returned 404 through ${pathname}. Tabbycat has no tournament at that address, or the URL prefix is wrong.`,
      };
    }
    if (response.status >= 400) {
      return { status: "failing", detail: `The ${label} page returned HTTP ${response.status}.` };
    }
    const body = await readHtml(response);
    if (!body.includes(pageMarkers[label])) {
      return {
        status: "failing",
        detail: `The ${label} page answered with HTTP ${response.status}, but it is not Tabbycat's ${label} page.`,
      };
    }
    return { status: "ok", detail: `The ${label} page answered with HTTP ${response.status} and showed its own page.` };
  };
  const [publicArea, assistant, admin] = await Promise.all([
    check("public", ""),
    check("assistant", "assistant/"),
    check("admin", "admin/"),
  ]);
  return { public: publicArea, assistant, admin };
}

/**
 * Check every layer of the tournament interface.
 *
 * `signIn` can be supplied by the caller. A deployment mints one session
 * *before* gunicorn starts and reuses it here: each Django invocation costs a
 * Python process, and on the free plan the extra process alongside gunicorn is
 * enough to get the whole service killed for running out of memory.
 */
export async function probeTournamentAccess(
  instance: InstanceRow,
  opts: { session?: ManualTabbycatSession } = {},
): Promise<TournamentAccessReport> {
  const processAlive = Boolean(instance.pid) && (await isProcessAlive(instance.pid!));
  const process: AccessLayer = processAlive
    ? { status: "ok", detail: `Process ${instance.pid} is running.` }
    : { status: "failing", detail: "The tournament process is not running." };

  const localProbe = processAlive ? await probeInstance(instance) : null;
  const local: AccessLayer = !localProbe
    ? { status: "unknown", detail: "Not checked because the process is not running." }
    : localProbe.ok
      ? { status: "ok", detail: `${localProbe.message} on its local port.` }
      : { status: "failing", detail: `The tournament did not answer on its local port: ${localProbe.message}.` };

  const publicRoute: AccessLayer = processAlive
    ? await probePublicRoute(instance)
    : { status: "unknown", detail: "Not checked because the process is not running." };

  let session: ManualTabbycatSession | undefined = opts.session;
  let loginFailure: string | null = null;
  if (!session && processAlive && publicRoute.status !== "failing") {
    try {
      session = await loginToTabbycatManually(instance, getStoredTabbycatPassword(instance));
    } catch (err) {
      loginFailure = err instanceof Error ? err.message : String(err);
    }
  }
  const authenticated: AccessLayer =
    processAlive && publicRoute.status !== "failing"
      ? loginFailure
        ? { status: "failing", detail: loginFailure }
        : await probeAuthenticatedAccess(instance, session)
      : { status: "unknown", detail: "Not checked because the tournament interface is not answering." };

  const areas =
    processAlive && publicRoute.status !== "failing"
      ? loginFailure
        ? {
            public: { status: "failing" as const, detail: loginFailure },
            assistant: { status: "failing" as const, detail: loginFailure },
            admin: { status: "failing" as const, detail: loginFailure },
          }
        : await probeTabbycatAreas(instance, session)
      : undefined;

  const layers = { process, local, publicRoute, authenticated };
  const failing = Object.values(layers).filter((layer) => layer.status === "failing");
  const areaFailures = areas ? Object.values(areas).filter((layer) => layer.status === "failing") : [];
  const ok = failing.length === 0 && areaFailures.length === 0 && layers.publicRoute.status === "ok";

  const summary = ok
    ? `Tabbycat is running, and its public, assistant and admin pages all answer at ${config.baseUrl}/t/${instance.slug}/.`
    : failing.length > 0
      ? `The tournament interface is not working: ${failing[0]!.detail}`
      : areaFailures.length > 0
        ? `Part of the Tabbycat interface is not working: ${areaFailures[0]!.detail}`
        : `The tournament process is running, but its public interface could not be confirmed: ${layers.publicRoute.detail}`;

  return { layers, ...(areas ? { areas } : {}), ok, summary };
}
