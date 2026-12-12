import { config } from "../config";
import type { InstanceRow } from "../instances/service";
import { PROXY_ERROR_MARKER, handleTournamentRequest } from "../http/proxy";
import { isProcessAlive } from "./exec";
import { probeInstance } from "./runtime";
import { createTabbycatSignIn, type SignInResult } from "./admin";
import { InstanceScriptError } from "./python";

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
 * Sign-in through the created session cookie. This is what "Open Tabbycat"
 * relies on, so it is checked separately from the public page.
 */
export async function probeAuthenticatedAccess(
  instance: InstanceRow,
  existing?: SignInResult,
): Promise<AccessLayer> {
  let signIn: SignInResult;
  try {
    signIn = existing ?? (await createTabbycatSignIn(instance));
  } catch (err) {
    return {
      status: "failing",
      detail:
        err instanceof InstanceScriptError
          ? `Lintel could not create a Tabbycat session: ${err.message}`
          : `Lintel could not create a Tabbycat session: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (signIn.cookiePath !== "/t") {
    return {
      status: "failing",
      detail: `The Tabbycat session cookie was scoped to "${signIn.cookiePath}" instead of Lintel's Tabbycat mount /t.`,
    };
  }
  const { layer, response } = await probeRoute(instance, `/t/${instance.slug}/admin/`, {
    cookie: `${signIn.cookieName}=${encodeURIComponent(signIn.sessionKey)}`,
    internal: true,
  });
  if (!response) return layer;
  if (response.status === 404) {
    return {
      status: "attention",
      detail: "A Tabbycat session was created, but this tournament has no /admin/ page to prove it is accepted.",
    };
  }
  const location = response.headers.get("location") ?? "";
  if (response.status >= 300 && response.status < 400 && /login/i.test(location)) {
    return {
      status: "failing",
      detail: `Tabbycat did not accept the Lintel-created session: it redirected to ${location}.`,
    };
  }
  if (response.status >= 400) {
    return {
      status: "failing",
      detail: `Tabbycat answered the signed-in request with HTTP ${response.status}.`,
    };
  }
  return { status: "ok", detail: "Lintel created a session and Tabbycat accepted it." };
}

/**
 * Check the three Tabbycat areas through the same proxy a browser uses, with
 * one real session. Each area is reported separately: this is what catches an
 * instance whose welcome page works but whose admin or assistant page 404s.
 */
export type AreaName = "public" | "assistant" | "admin";

export async function probeTabbycatAreas(
  instance: InstanceRow,
  existing?: SignInResult,
): Promise<{ public: AccessLayer; assistant: AccessLayer; admin: AccessLayer }> {
  const unavailable = (detail: string): AccessLayer => ({ status: "failing", detail });
  let signIn: SignInResult;
  try {
    signIn = existing ?? (await createTabbycatSignIn(instance));
  } catch (err) {
    const detail = `Lintel could not sign in to check the areas: ${err instanceof Error ? err.message : String(err)}`;
    return { public: unavailable(detail), assistant: unavailable(detail), admin: unavailable(detail) };
  }
  const cookie = `${signIn.cookieName}=${encodeURIComponent(signIn.sessionKey)}`;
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
  opts: { signIn?: SignInResult } = {},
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

  const authenticated: AccessLayer =
    processAlive && publicRoute.status !== "failing"
      ? await probeAuthenticatedAccess(instance, opts.signIn)
      : { status: "unknown", detail: "Not checked because the tournament interface is not answering." };

  const areas =
    processAlive && publicRoute.status !== "failing"
      ? await probeTabbycatAreas(instance, opts.signIn)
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
