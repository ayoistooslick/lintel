import http from "node:http";
import path from "node:path";
import { createReadStream, existsSync, statSync } from "node:fs";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { config } from "../config";
import { getInstanceBySlug, listAllInstances, updateInstance, type InstanceRow } from "../instances/service";
import { parseCookies, SESSION_COOKIE, getUserByToken } from "../auth/sessions";
import { createLogger } from "../lib/logger";
import { getObjectStore } from "../storage";
import { mediaObjectKey } from "../storage/keys";
import {
  lintelCookieSecure,
  scopeCookieToTournament,
  serializeExpiredCookie,
  tabbycatCookieNames,
} from "./cookies";
import { APP_LEVEL_PATHS, isAppLevelPath } from "./appLevelPaths";
import {
  isTournamentHost,
  requestHostname,
  tournamentHostForSlug,
  tournamentSlugForHost,
  tournamentDomain,
} from "./hosts";

const log = createLogger("proxy");

/**
 * Everything under `/t/` belongs to hosted tournaments and must never fall
 * through to the Lintel single-page app. Returning the app shell for a
 * tournament address is what made the dashboard appear instead of Tabbycat.
 *
 * The prefix is removed before the request reaches gunicorn (Django runs with
 * FORCE_SCRIPT_NAME=/t/<slug>). Media and static files are served by Lintel
 * directly from the instance's own directories.
 */
export interface TournamentRequestOptions {
  /**
   * Use this row instead of the database lookup. Deployment health checks need
   * it because the row still says "deploying" while the server is starting.
   */
  instance?: InstanceRow;
  /**
   * Skip the Lintel sign-in gate. Only for in-process checks: this is never
   * reachable from an HTTP request, so it cannot make a private tournament
   * public.
   */
  internal?: boolean;
  /**
   * The request arrived on the tournament's own hostname. Redirects and
   * cookies must then use that host's root path, not the shared `/t` mount.
   */
  canonicalHost?: boolean;
}

/**
 * Lintel's own pages. A tournament hostname serves the tournament, never the
 * dashboard: those addresses are sent to the primary site, where the session
 * cookie that opened the dashboard lives. Sign-in (`/auth`) and the API are
 * not in this set because a private tournament must still be able to sign a
 * visitor in on its own host.
 */
const DASHBOARD_PREFIXES = new Set([
  "hosting",
  "setup",
  "maintenance",
  "support",
  "account",
  "deposit",
]);

function firstSegment(pathname: string): string {
  return pathname.replace(/^\/+/, "").split("/")[0] ?? "";
}

/**
 * Answer a request that arrived on `<slug>.<tournament-domain>`.
 *
 * Returns null when the hostname is not a tournament hostname or when the path
 * belongs to Lintel's API or assets, so the normal app handles it. Every other
 * path is served from the one tournament the hostname names. A request that
 * names a different tournament under `/t/` is refused before it can reach any
 * process, which is what keeps two subdomains apart.
 */
export async function handleTournamentHostRequest(
  req: Request,
  url: URL,
): Promise<Response | null> {
  const hostname = requestHostname(req);
  if (!isTournamentHost(hostname)) return null;

  // The React app and the API keep working on a tournament host: the app shell
  // is how a private tournament signs a visitor in, and the API is the only
  // way to check that session. They never expose another tournament's data,
  // because every route is scoped to the signed-in account.
  if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return null;
  if (url.pathname.startsWith("/assets/")) return null;

  const slug = tournamentSlugForHost(hostname);
  if (!slug) return unknownHostPage(hostname);

  const instance = await getInstanceBySlug(slug);
  if (!instance) return unknownHostPage(hostname, slug);

  const segment = firstSegment(url.pathname);
  // `/auth` is Lintel's own sign-in page and must work on a tournament host,
  // because that is where a private tournament's visitors sign in.
  if (segment === "auth") return null;
  if (DASHBOARD_PREFIXES.has(segment)) {
    // A dashboard link typed on a tournament host must not open the dashboard
    // there, where the primary site's session cookie is not sent.
    return new Response(null, {
      status: 302,
      headers: {
        Location: `${config.baseUrl}${url.pathname}${url.search}`,
        "Cache-Control": "no-store",
      },
    });
  }

  // Work out the path inside the `/t/<slug>/` space the tournament already
  // uses. Tabbycat's own root-level pages (login, summernote) and assets are
  // folded into that space too, so one host never reaches another tournament.
  // Links and bookmarks sometimes carry the tournament's own slug after the
  // hostname, because Tabbycat's URLconf includes it. On the tournament's own
  // host that segment is redundant, so send it to the same page without it.
  const ownPrefix = `/${slug}`;
  if (url.pathname === ownPrefix || url.pathname.startsWith(`${ownPrefix}/`)) {
    const strippedPath = url.pathname.slice(ownPrefix.length) || "/";
    const target = new URL(url.toString());
    target.pathname = strippedPath;
    return new Response(null, {
      status: req.method === "GET" || req.method === "HEAD" ? 301 : 308,
      headers: { Location: target.toString(), "Cache-Control": "no-store" },
    });
  }

  let innerPath: string;
  if (url.pathname === "/" || url.pathname === "") {
    innerPath = `/t/${slug}/`;
  } else if (url.pathname === "/t" || url.pathname === "/t/") {
    innerPath = `/t/${slug}/`;
  } else if (url.pathname.startsWith("/t/")) {
    const stripped = url.pathname.slice(3);
    const named = stripped.split("/")[0] ?? "";
    if (named === slug) {
      innerPath = url.pathname;
    } else if (isAppLevelPath(stripped)) {
      innerPath = `/t/${slug}/${stripped}`;
    } else if (/^[a-z0-9][a-z0-9-]*$/.test(named)) {
      return crossTournamentPage(hostname);
    } else {
      return unknownHostPage(hostname, slug);
    }
  } else {
    innerPath = `/t/${slug}${url.pathname.startsWith("/") ? url.pathname : `/${url.pathname}`}`;
  }

  const inner = new URL(url.toString());
  inner.pathname = innerPath;
  // The instance is already resolved from the hostname; passing it in also
  // stops a lookup from disagreeing with the host under a race.
  const response = await handleTournamentRequest(req, inner, { instance, canonicalHost: true });
  if (response) {
    // Tabbycat sends a tournament with no current round to its site index,
    // which sits at the mount root. On a tournament hostname that address is
    // the tournament itself, so following it would loop. Answer with a clear
    // page instead.
    if (redirectsToMountRoot(response)) return noCurrentRoundPage(instance.name);
    return response;
  }
  return unknownHostPage(hostname, slug);
}

/** True when a Tabbycat redirect points at the script mount root. */
function redirectsToMountRoot(response: Response): boolean {
  if (![301, 302, 303, 307, 308].includes(response.status)) return false;
  const location = response.headers.get("location") ?? "";
  if (location === "") return false;
  try {
    const path = new URL(location, "http://lintel.invalid").pathname;
    return path === "/t" || path === "/t/";
  } catch {
    return false;
  }
}

function noCurrentRoundPage(name: string): Response {
  return new Response(
    `<!doctype html><html><body style="font-family:system-ui;background:#0b0f14;color:#e6edf3;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center;max-width:34rem;padding:1rem"><h1 style="font-size:20px">${escapeHtml(name)} has no current round yet</h1><p style="opacity:.7">Add a round and set it as the current round in the tournament's admin area.</p><p><a style="color:#f2a950" href="/admin/">Open the tournament admin</a></p></div></body></html>`,
    { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  );
}

export async function handleTournamentRequest(
  req: Request,
  url: URL,
  opts: TournamentRequestOptions = {},
): Promise<Response | null> {
  if (url.pathname !== "/t" && !url.pathname.startsWith("/t/")) return null;

  const stripped = url.pathname.replace(/^\/t\/?/, "");
  if (stripped === "") {
    return proxyErrorPage(
      404,
      "No tournament was named",
      "Use the tournament's own address, for example /t/&lt;identifier&gt;/.",
    );
  }

  // Tabbycat's own root-level pages (login, logout, summernote, the API) have
  // no tournament in their address: Lintel mounts the project at /t, and only
  // tournament pages carry the slug. Django also builds these addresses itself
  // from the script prefix, so they reach Lintel as /t/accounts/login/ and so
  // on. They still belong to one tournament, so the instance is recovered from
  // the request instead of from the path.
  if (isAppLevelPath(stripped)) {
    return handleAppLevelRequest(req, url, stripped, opts);
  }

  const slash = stripped.indexOf("/");
  const slug = slash === -1 ? stripped : stripped.slice(0, slash);
  const rest = slash === -1 ? "/" : stripped.slice(slash);

  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
    return proxyErrorPage(404, `No tournament is hosted at /t/${escapeHtml(slug)}/`);
  }

  const instance = opts.instance ?? (await getInstanceBySlug(slug));
  if (!instance) {
    return proxyErrorPage(404, `No tournament is hosted at /t/${slug}/`);
  }

  // The tournament's own hostname is the canonical address. An old
  // `/t/<slug>/...` link is sent there permanently, keeping the deep path and
  // query string, so there is one address for people and search engines.
  const canonical = canonicalRedirect(req, url, instance, rest);
  if (canonical) return canonical;

  // Sign-out belongs to Tabbycat's session store, not only to Lintel's proxy.
  // Catch every spelling of the address before the private-tournament gate,
  // so a signed-in browser can always revoke its own session.
  if (isSignOutPath(rest.slice(1))) {
    return handleTabbycatSignOut(req, instance, rest, opts);
  }

  if (!opts.internal && !instance.is_public) {
    const cookies = parseCookies(req.headers.get("cookie") ?? undefined);
    const token = cookies[SESSION_COOKIE];
    const user = token ? await getUserByToken(token) : null;
    if (!user) {
      return new Response(
        `<!doctype html><html><body style="font-family:system-ui;background:#0b0f14;color:#e6edf3;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center"><h1 style="font-size:20px">Sign in to view this tournament</h1><p><a style="color:#f2a950" href="/auth?returnTo=/t/${slug}/">Sign in to Lintel</a></p></div></body></html>`,
        { status: 401, headers: { "Content-Type": "text/html; charset=utf-8" } },
      );
    }
    if (user.id !== instance.user_id && user.role !== "admin") {
      return proxyErrorPage(404, "You do not have access to this tournament");
    }
  }

  if (rest === "/media" || rest.startsWith("/media/")) {
    const relative = rest.replace(/^\/media\/?/, "");
    if (getObjectStore().driver === "s3") {
      return serveStoredMedia(instance.id, relative, { cacheControl: "private, max-age=300" });
    }
    return serveInstanceFile(path.join(instance.dir, "data", "media"), relative, {
      cacheControl: "private, max-age=300",
    });
  }

  if (rest === "/static" || rest.startsWith("/static/")) {
    return serveInstanceFile(path.join(instance.dir, "staticfiles"), rest.replace(/^\/static\/?/, ""), {
      cacheControl: "public, max-age=86400",
    });
  }

  if (["stopped", "failed", "deleting", "deleted", "pending"].includes(instance.status) || !instance.pid) {
    return new Response(
      `<!doctype html><html><body style="font-family:system-ui;background:#0b0f14;color:#e6edf3;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center"><h1 style="font-size:20px">This tournament is ${instance.status}</h1><p style="opacity:.7">Start it from the Hosting page in Lintel.</p></div></body></html>`,
      { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } },
    );
  }

  // Tabbycat mounts tournament pages at /<slug>/ (see tabbycat/urls.py), so
  // every tournament page must be forwarded with the slug in front. Django's
  // URL resolver sees PATH_INFO, not the script name, so forwarding the bare
  // /round/1/ would 404 while /<slug>/round/1/ resolves. Root-level Tabbycat
  // pages (inside /t/<slug>/accounts/...) keep their real path.
  const upstreamPath = rest === "/" ? `/${slug}/` : `${isAppLevelPath(rest) ? "" : `/${slug}`}${rest}`;
  return proxyToInstance(req, instance, upstreamPath, { canonicalHost: opts.canonicalHost });
}

/**
 * Whether this process can send visitors to a tournament hostname.
 *
 * The wildcard domain counts as configured only when the primary site itself
 * lives under it. A local or preview base URL therefore keeps the `/t/<slug>/`
 * addresses working, and cannot redirect a browser to a domain it may not
 * resolve.
 */
export function canonicalDomainsEnabled(): boolean {
  const domain = tournamentDomain();
  if (domain === "") return false;
  try {
    const base = new URL(config.baseUrl).hostname.toLowerCase();
    return base === domain || base.endsWith(`.${domain}`);
  } catch {
    return false;
  }
}

/**
 * Permanently move an old `/t/<slug>/...` address to the tournament's own
 * hostname. Returns null when the request is already canonical, when the
 * wildcard domain is not usable here, or when the caller is an internal check.
 */
function canonicalRedirect(
  req: Request,
  url: URL,
  instance: InstanceRow,
  rest: string,
): Response | null {
  if (!canonicalDomainsEnabled()) return null;
  const host = requestHostname(req);
  if (isTournamentHost(host)) return null;
  // Lintel's own health checks and instance-to-instance calls use loopback.
  // They must see the tournament, not a public redirect.
  if (["", "127.0.0.1", "::1", "[::1]", "localhost", "0.0.0.0"].includes(host)) return null;
  const targetHost = tournamentHostForSlug(instance.slug);
  if (!targetHost) return null;

  const suffix = rest === "/" ? "/" : rest;
  const target = new URL(url.toString());
  // Use the public site's scheme, not a hard-coded HTTPS: a local or staging
  // install on HTTP must still be able to follow its own canonical address.
  try {
    target.protocol = new URL(config.baseUrl).protocol;
  } catch {
    target.protocol = "https:";
  }
  target.host = targetHost;
  target.pathname = suffix;
  return new Response(null, {
    status: req.method === "GET" || req.method === "HEAD" ? 301 : 308,
    headers: { Location: target.toString(), "Cache-Control": "no-store" },
  });
}

/** The slug out of any address that names a tournament under /t. */
export function tournamentSlugInUrl(value: string): string | null {
  let pathname: string;
  try {
    pathname = new URL(value, "http://lintel.invalid").pathname;
  } catch {
    return null;
  }
  const match = pathname.match(/^\/t\/([a-z0-9][a-z0-9-]*)(?:\/|$)/);
  return match ? match[1]! : null;
}

/** True for Tabbycat's sign-out address, with or without a trailing slash. */
function isSignOutPath(pathname: string): boolean {
  return /^accounts\/logout\/?$/.test(pathname);
}

/**
 * Which tournament a root-level Tabbycat page belongs to.
 *
 * The address itself cannot say, so the request is read instead, in order of
 * how much it can be trusted: the tournament named in `next`, then the page the
 * browser came from, then whether Lintel hosts exactly one running tournament.
 */
async function resolveInstanceForAppPath(
  req: Request,
  url: URL,
  opts: TournamentRequestOptions,
): Promise<InstanceRow | null> {
  if (opts.instance) return opts.instance;
  const candidates: string[] = [];
  const next = url.searchParams.get("next");
  if (next) candidates.push(next);
  const referer = req.headers.get("referer");
  if (referer) candidates.push(referer);
  for (const candidate of candidates) {
    const slug = tournamentSlugInUrl(candidate);
    if (!slug) continue;
    const instance = await getInstanceBySlug(slug);
    if (instance) return instance;
  }
  const running = (await listAllInstances(100)).filter(
    (instance) => instance.status === "running" && instance.deleted_at === null,
  );
  return running.length === 1 ? running[0]! : null;
}

/**
 * Serve a Tabbycat root-level page (login, logout, summernote, API).
 *
 * A browser navigation is sent under the tournament's own address, so the page
 * it lands on keeps the tournament in the address bar and its cookies and links
 * all stay in one place. Sign-out is forwarded to Tabbycat so its stored
 * session is revoked, then Lintel clears the cookies for this tournament.
 * Anything else (an upload or an API call) is proxied as-is.
 */
async function handleAppLevelRequest(
  req: Request,
  url: URL,
  stripped: string,
  opts: TournamentRequestOptions,
): Promise<Response> {
  const instance = await resolveInstanceForAppPath(req, url, opts);
  if (!instance) {
    return proxyErrorPage(
      404,
      "That Tabbycat page needs a tournament",
      "Open a tournament first, then try again.",
    );
  }

  if (isSignOutPath(stripped)) {
    return handleTabbycatSignOut(req, instance, `/${stripped}`, opts);
  }

  // On a tournament hostname these pages already live at the root, so serve
  // them there instead of bouncing the browser through `/t/<slug>/`. That
  // bounce is what made a login form leave the tournament address.
  if ((req.method === "GET" || req.method === "HEAD") && !opts.canonicalHost) {
    return new Response(null, {
      status: 302,
      headers: {
        Location: `/t/${instance.slug}/${stripped}${url.search}`,
        "Cache-Control": "no-store",
      },
    });
  }

  return proxyToInstance(req, instance, `/${stripped}`, { canonicalHost: opts.canonicalHost });
}

/**
 * Revoke the browser's Tabbycat session inside Django, then clear the cookies
 * Lintel forwards for this tournament. Merely sending Max-Age=0 from Lintel
 * leaves the server-side session valid for anyone who kept a copy of the
 * cookie, so the POST goes to Tabbycat first. Other methods are forwarded as
 * well; Django answers GET with 405 and changes nothing.
 */
async function handleTabbycatSignOut(
  req: Request,
  instance: InstanceRow,
  upstreamPath: string,
  opts: TournamentRequestOptions,
): Promise<Response> {
  const canonical = opts.canonicalHost === true;
  const forwarded = await proxyToInstance(req, instance, upstreamPath, {
    canonicalHost: opts.canonicalHost,
  });
  if (req.method !== "POST" || forwarded.status >= 400) return forwarded;

  // The body is not needed, but release the upstream stream so the connection
  // can be recycled promptly.
  await forwarded.body?.cancel().catch(() => undefined);
  const secureCookies = lintelCookieSecure(req);
  const cookiePath = canonical ? "/" : "/t";
  const names = tabbycatCookieNames(instance.slug);
  const headers = new Headers({
    Location: canonical ? "/" : `/t/${instance.slug}/`,
    "Cache-Control": "no-store",
  });
  // Django has already deleted the stored session by the time this returns.
  // Clear both cookies on the path this browser uses.
  for (const name of [names.session, names.csrf]) {
    headers.append(
      "Set-Cookie",
      serializeExpiredCookie({ name, path: cookiePath, secure: secureCookies }),
    );
  }
  return new Response(null, { status: 303, headers });
}

/* ------------------------------------------------------------------------- */
/* Response repair                                                           */
/* ------------------------------------------------------------------------- */

/**
 * Keep every redirect inside the tournament prefix.
 *
 * Django usually builds Location with FORCE_SCRIPT_NAME already applied. When
 * it (or a middleware) returns a root-relative path instead, that path would
 * take the browser out of `/t/<slug>/` and back to the Lintel app.
 */
export function rewriteLocationForTournament(
  location: string,
  slug: string,
  publicBaseUrl: string = config.baseUrl,
): string {
  if (location === "" || location.startsWith("#")) return location;
  const prefix = `/t/${slug}`;
  const absolute = /^[a-z][a-z0-9+.-]*:\/\//i.test(location);
  let parsed: URL | null = null;
  if (absolute) {
    try {
      parsed = new URL(location);
    } catch {
      return location;
    }
  }
  const rawPath = parsed ? parsed.pathname : (location.split(/[?#]/)[0] ?? "");
  const suffix = parsed ? `${parsed.search}${parsed.hash}` : location.slice(rawPath.length);

  if (rawPath === prefix || rawPath.startsWith(`${prefix}/`)) return location;
  // A link to a different tournament is already a valid public path.
  if (rawPath.startsWith("/t/")) return location;

  const scoped =
    rawPath === "" || rawPath === "/"
      ? `${prefix}/`
      : `${prefix}${rawPath.startsWith("/") ? rawPath : `/${rawPath}`}`;

  if (!parsed) return `${scoped}${suffix}`;

  const loopback = ["127.0.0.1", "::1", "[::1]", "localhost", "0.0.0.0"].includes(parsed.hostname);
  const base = parseBase(publicBaseUrl);
  if (loopback) return `${base}${scoped}${suffix}`;
  if (base !== "" && `${parsed.protocol}//${parsed.host}` === base) return `${base}${scoped}${suffix}`;
  // An absolute link to some other site is left alone.
  return location;
}

/**
 * Keep redirects on a tournament hostname canonical.
 *
 * Django builds addresses from its script prefix, so a login or admin redirect
 * arrives as `/t/<slug>/admin/`. On the tournament's own hostname that path is
 * stripped to `/admin/`, which is the address the browser should keep. Other
 * addresses (Tabbycat's root-level login and API pages) are left alone.
 */
export function rewriteLocationForCanonicalHost(location: string, slug: string): string {
  if (location === "" || location.startsWith("#")) return location;
  const prefix = `/t/${slug}`;
  let parsed: URL | null = null;
  const absolute = /^[a-z][a-z0-9+.-]*:\/\//i.test(location);
  if (absolute) {
    try {
      parsed = new URL(location);
    } catch {
      return location;
    }
  }
  const rawPath = parsed ? parsed.pathname : (location.split(/[?#]/)[0] ?? "");
  const pathMatches = rawPath === prefix || rawPath.startsWith(`${prefix}/`);
  // Tabbycat's root-level pages are mounted at `/t` without the slug. Django
  // writes them as `/t/database/...`; on the tournament host they are `/database/...`.
  const appLevel = !pathMatches && rawPath.startsWith("/t/") && isAppLevelPath(rawPath.slice(3));
  const canonicalPath = pathMatches
    ? rawPath === prefix
      ? "/"
      : rawPath.slice(prefix.length)
    : appLevel
      ? rawPath.slice(2)
      : rawPath;
  if (parsed) {
    if (pathMatches || appLevel) parsed.pathname = canonicalPath;
    const search = canonicalizeQuery(parsed.search, prefix);
    if (!pathMatches && search === parsed.search) return location;
    parsed.search = search;
    return parsed.toString();
  }
  const suffix = location.slice(rawPath.length);
  const [beforeHash = "", afterHash = ""] = suffix.split("#");
  const query = beforeHash.includes("?") ? beforeHash.slice(beforeHash.indexOf("?")) : "";
  const rewrittenQuery = canonicalizeQuery(query, prefix);
  if (!pathMatches && !appLevel && rewrittenQuery === query) return location;
  return `${canonicalPath}${rewrittenQuery}${suffix.includes("#") ? `#${afterHash}` : ""}`;
}

/**
 * Rewrite `next`-style query values that still name the shared mount.
 *
 * Django puts the page to return to in the query string, not only in the path.
 * After a canonical login the browser would otherwise be sent back to
 * `/t/<slug>/admin/`, which is a working but non-canonical address.
 */
function canonicalizeQuery(search: string, prefix: string): string {
  if (search === "") return search;
  const params = new URLSearchParams(search);
  let changed = false;
  for (const [key, value] of params) {
    let next = value;
    if (value === prefix) next = "/";
    else if (value.startsWith(`${prefix}/`)) next = value.slice(prefix.length);
    else if (value.startsWith("/t/") && isAppLevelPath(value.slice(3))) next = value.slice(2);
    else if (/^https?:\/\//i.test(value)) {
      try {
        const url = new URL(value);
        if (url.pathname === prefix || url.pathname.startsWith(`${prefix}/`)) {
          url.pathname = url.pathname === prefix ? "/" : url.pathname.slice(prefix.length);
          next = url.toString();
        } else if (url.pathname.startsWith("/t/") && isAppLevelPath(url.pathname.slice(3))) {
          url.pathname = url.pathname.slice(2);
          next = url.toString();
        }
      } catch {
        /* leave a value that is not a URL alone */
      }
    }
    if (next !== value) {
      params.set(key, next);
      changed = true;
    }
  }
  return changed ? `?${params.toString()}` : search;
}

function parseBase(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    return `${url.protocol}//${url.host}`;
  } catch {
    return "";
  }
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
]);

/**
 * Remove the shared `/t/<slug>` mount from links in a rendered page.
 *
 * Tabbycat writes every address from its script prefix, so on a tournament's
 * own hostname an anchor, form action, redirect target or script URL arrives as
 * `/t/<slug>/admin/`. The page is served at `/admin/` there, so leaving the
 * prefix in place makes every click take the browser to the primary site. Only
 * the leading mount is removed; a link to a different tournament, whose slug
 * may start with the same letters, is not touched.
 */
export function rewriteCanonicalHtml(html: string, slug: string): string {
  const escaped = slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const boundary = `(?=[\\/"'?#&<>\\s]|$)`;
  const plain = new RegExp(`/t/${escaped}${boundary}`, "g");
  // Django sometimes escapes slashes when it writes JSON into a page.
  const json = new RegExp(`\\\\/t\\\\/${escaped}${boundary}`, "g");
  const appLevel = new RegExp(
    `/t/(?=(?:${[...APP_LEVEL_PATHS].map((name) => name.replace(/-/g, "\\-")).join("|")})${boundary})`,
    "g",
  );
  return html.replace(json, "").replace(plain, "").replace(appLevel, "/");
}

export function proxyToInstance(
  req: Request,
  instance: InstanceRow,
  upstreamPath: string,
  opts: { canonicalHost?: boolean } = {},
): Promise<Response> {
  return new Promise((resolve) => {
    const method = req.method.toUpperCase();
    const headers: Record<string, string> = {};
    req.headers.forEach((value, key) => {
      if (!HOP_BY_HOP.has(key.toLowerCase())) headers[key] = value;
    });
    // Django reads exactly CONTENT_LENGTH bytes from the request body. Without
    // it (a chunked request) every form arrives empty, so a sign-in or a ballot
    // submission is seen as a CSRF failure. The browser always sends a length
    // for a form; keep it. Responses are still streamed without one.
    const declaredLength = req.headers.get("content-length");
    if (declaredLength) headers["content-length"] = declaredLength;
    // Django builds redirects, form addresses and canonical links from the
    // host it sees. Behind the front proxy that must be the public hostname
    // (the tournament subdomain), never the upstream `onrender.com` address,
    // or a redirect would take the browser off the tournament.
    const publicHost = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim()
      || req.headers.get("host")
      || `127.0.0.1:${instance.port}`;
    const proto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() || (config.baseUrl.startsWith("https") ? "https" : "http");
    headers["host"] = publicHost;
    headers["x-forwarded-host"] = publicHost;
    headers["x-forwarded-proto"] = proto;
    headers["x-forwarded-prefix"] = `/t/${instance.slug}`;
    const secureCookies = lintelCookieSecure(req);
    // The response body is rewritten below on a tournament hostname, so ask
    // Django for plain HTML rather than a compressed stream.
    if (opts.canonicalHost) delete headers["accept-encoding"];
    // Preserve the original origin so Django's CSRF origin check passes.
    if (req.headers.get("origin")) headers["origin"] = req.headers.get("origin")!;

    const search = (() => {
      try {
        return new URL(req.url).search;
      } catch {
        return "";
      }
    })();

    // Safe requests are retried with exponential backoff when the upstream
    // connection drops before a response. Non-idempotent requests (POST form
    // submissions) are never replayed, so an edit can never be applied twice.
    const maxAttempts = Math.max(1, 1 + Math.max(0, config.proxyRetries));
    const canRetry = (method === "GET" || method === "HEAD") && !req.body;
    let attempt = 0;
    let settled = false;
    const finish = (response: Response) => {
      if (settled) return;
      settled = true;
      resolve(response);
    };

    const startAttempt = () => {
      attempt += 1;
      const proxied = http.request(
        {
          host: "127.0.0.1",
          port: instance.port,
          method,
          path: upstreamPath + search,
          headers,
        },
        (pres) => {
          const status = pres.statusCode ?? 502;
          if (canRetry && attempt < maxAttempts && [502, 503, 504].includes(status)) {
            pres.resume();
            log.info("retrying a safe request after a transient upstream status", {
              instance: instance.slug,
              method,
              path: upstreamPath,
              status,
              attempt,
            });
            setTimeout(startAttempt, 150 * 2 ** (attempt - 1));
            return;
          }

          const outHeaders = new Headers();
          const cookies: string[] = [];
          for (let i = 0; i < pres.rawHeaders.length; i += 2) {
            const key = pres.rawHeaders[i]!;
            const value = pres.rawHeaders[i + 1] ?? "";
            const lower = key.toLowerCase();
            if (HOP_BY_HOP.has(lower)) continue;
            if (lower === "set-cookie") {
              // On the tournament's own hostname the admin pages live at the root,
              // so the session cookie must be sent there too. The cookie name is
              // per tournament, so a root path cannot expose another one.
              cookies.push(
                scopeCookieToTournament(value, opts.canonicalHost ? "/" : undefined, {
                  secure: secureCookies,
                }),
              );
              continue;
            }
            if (lower === "location") {
              outHeaders.set(
                key,
                opts.canonicalHost
                  ? rewriteLocationForCanonicalHost(value, instance.slug)
                  : rewriteLocationForTournament(value, instance.slug),
              );
              continue;
            }
            outHeaders.append(key, value);
          }
          // `Headers.append` keeps one header line per cookie, which is exactly
          // what Set-Cookie needs. Collapsing them into a comma-separated value
          // would corrupt every cookie but the first.
          for (const cookie of cookies) outHeaders.append("set-cookie", cookie);

          // A real upstream answer proves the connection is alive. If a stale
          // health warning was stored, clear it without disturbing sessions.
          if (status < 500 && instance.status === "running" && instance.health_status !== "healthy") {
            void updateInstance(instance.id, {
              health_status: "healthy",
              health_message: "The tournament answered a live request.",
              health_checked_at: Date.now(),
              health_failure_count: 0,
              last_error: null,
            }).catch(() => undefined);
          }

          const contentType = (pres.headers["content-type"] ?? "").toLowerCase();
          if (opts.canonicalHost && contentType.includes("text/html")) {
            const chunks: Buffer[] = [];
            pres.on("data", (chunk) => chunks.push(Buffer.from(chunk as Buffer)));
            pres.on("end", () => {
              let raw = Buffer.concat(chunks);
              const encoding = (pres.headers["content-encoding"] ?? "").toLowerCase();
              try {
                if (encoding === "gzip") raw = gunzipSync(raw);
                else if (encoding === "br") raw = brotliDecompressSync(raw);
                else if (encoding === "deflate") raw = inflateSync(raw);
              } catch {
                /* leave the bytes alone; a broken body is reported by its page */
              }
              const rewritten = rewriteCanonicalHtml(raw.toString("utf8"), instance.slug);
              outHeaders.delete("content-length");
              outHeaders.delete("content-encoding");
              outHeaders.delete("etag");
              outHeaders.set("content-length", String(Buffer.byteLength(rewritten)));
              finish(new Response(rewritten, { status, headers: outHeaders }));
            });
            pres.on("error", (err) => {
              log.warn("proxy response error", {
                instance: instance.slug,
                method,
                path: upstreamPath,
                message: err.message.slice(0, 200),
              });
              finish(proxyErrorPage(502, "The tournament server is not responding", escapeHtml(err.message)));
            });
            return;
          }

          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              pres.on("data", (chunk) => controller.enqueue(new Uint8Array(chunk as Buffer)));
              pres.on("end", () => controller.close());
              pres.on("error", (err) => controller.error(err));
            },
          });
          finish(new Response(stream, { status, headers: outHeaders }));
        },
      );

      // A hung upstream must not hold a browser request open forever. This is
      // an inactivity timeout; Gunicorn's own worker timeout is longer.
      proxied.setTimeout(config.proxyTimeoutMs, () => {
        const err = new Error("Tabbycat upstream timed out") as Error & { code?: string };
        err.code = "ETIMEDOUT";
        proxied.destroy(err);
      });

      proxied.on("error", (err) => {
        const code = (err as { code?: string } | null)?.code ?? "";
        const transient =
          ["ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "EAI_AGAIN"].includes(code) ||
          /socket hang up|timed out|connection/i.test(err.message);
        if (canRetry && transient && attempt < maxAttempts) {
          log.info("retrying a safe request after a transient proxy failure", {
            instance: instance.slug,
            method,
            path: upstreamPath,
            code: code || null,
            attempt,
          });
          setTimeout(startAttempt, 150 * 2 ** (attempt - 1));
          return;
        }
        // Diagnostics contain identifiers and timing, never cookies or tokens.
        log.warn("proxy error", {
          instance: instance.slug,
          method,
          path: upstreamPath,
          code: code || null,
          attempts: attempt,
          message: err.message.slice(0, 200),
        });
        finish(
          proxyErrorPage(
            502,
            "The tournament server is not responding",
            `${escapeHtml(err.message)} — start or restart the tournament from the Hosting page.`,
          ),
        );
      });

      if (req.body && attempt === 1) {
        const reader = req.body.getReader();
        const pump = async () => {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            proxied.write(Buffer.from(value));
          }
          proxied.end();
        };
        void pump().catch(() => proxied.end());
      } else {
        proxied.end();
      }
    };

    startAttempt();
  });
}

/* ------------------------------------------------------------------------- */
/* Static files                                                              */
/* ------------------------------------------------------------------------- */

const STATIC_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".eot": "application/vnd.ms-fontobject",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
};

function serveInstanceFile(
  root: string,
  relative: string,
  opts: { cacheControl: string },
): Response {
  let decoded: string;
  try {
    decoded = decodeURIComponent(relative);
  } catch {
    return new Response("Bad request", { status: 400 });
  }
  const resolved = path.resolve(root, decoded);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    return new Response("Not found", { status: 404 });
  }
  if (!existsSync(resolved) || !statSync(resolved).isFile()) {
    return new Response("Not found", { status: 404 });
  }
  const stream = createReadStream(resolved);
  const web = new ReadableStream<Uint8Array>({
    start(controller) {
      stream.on("data", (chunk) => controller.enqueue(new Uint8Array(chunk as Buffer)));
      stream.on("end", () => controller.close());
      stream.on("error", (err) => controller.error(err));
    },
  });
  return new Response(web, {
    headers: {
      "Content-Type": contentTypeFor(resolved),
      "Content-Length": String(statSync(resolved).size),
      "Cache-Control": opts.cacheControl,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function contentTypeFor(file: string): string {
  return STATIC_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
}

/** Serve a private tournament media object only after the tournament access
 * gate above has accepted the current visitor. Objects remain private in S3;
 * every read passes through Lintel rather than exposing permanent public URLs.
 */
async function serveStoredMedia(
  instanceId: string,
  relative: string,
  opts: { cacheControl: string },
): Promise<Response> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(relative);
  } catch {
    return new Response("Bad request", { status: 400 });
  }
  let key: string;
  try {
    key = mediaObjectKey(instanceId, decoded);
  } catch {
    return new Response("Not found", { status: 404 });
  }

  const store = getObjectStore();
  try {
    const stat = await store.head(key);
    if (!stat) return new Response("Not found", { status: 404 });
    const stream = await store.stream(key);
    if (!stream) return new Response("Not found", { status: 404 });
    return new Response(stream, {
      headers: {
        "Content-Type": STATIC_TYPES[path.extname(decoded).toLowerCase()] ?? stat.contentType,
        "Content-Length": String(stat.size),
        "Cache-Control": opts.cacheControl,
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (err) {
    const status = typeof err === "object" && err !== null && "status" in err
      ? Number((err as { status: unknown }).status)
      : 503;
    if (status === 404) return new Response("Not found", { status: 404 });
    log.error("tournament media storage failed", {
      instanceId,
      message: err instanceof Error ? err.message : String(err),
    });
    return new Response("Tournament media is temporarily unavailable", {
      status: 503,
      headers: { "Cache-Control": "no-store" },
    });
  }
}

/* ------------------------------------------------------------------------- */
/* Error pages                                                               */
/* ------------------------------------------------------------------------- */

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Lintel's own pages carry this marker. Health checks use it to tell a real
 * Tabbycat page apart from a proxy error page.
 */
export const PROXY_ERROR_MARKER = 'data-lintel-proxy-error="true"';

function unknownHostPage(hostname: string, slug?: string): Response {
  const domain = tournamentDomain();
  const detail =
    slug === undefined
      ? `Tournament addresses look like <span class="mono">name.${escapeHtml(domain)}</span>. Use the Lintel app to open a tournament.`
      : `Check the address, or open the tournament from the Lintel app.`;
  return new Response(
    `<!doctype html><html><body ${PROXY_ERROR_MARKER} style="font-family:system-ui;background:#0b0f14;color:#e6edf3;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center;max-width:34rem;padding:1rem"><h1 style="font-size:20px">No tournament is hosted at ${escapeHtml(hostname)}</h1><p style="opacity:.7">${detail}</p><p><a style="color:#f2a950" href="${escapeHtml(config.baseUrl)}/hosting">Open Lintel</a></p></div></body></html>`,
    { status: 404, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  );
}

function crossTournamentPage(hostname: string): Response {
  return new Response(
    `<!doctype html><html><body ${PROXY_ERROR_MARKER} style="font-family:system-ui;background:#0b0f14;color:#e6edf3;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center;max-width:34rem;padding:1rem"><h1 style="font-size:20px">That tournament is not on this address</h1><p style="opacity:.7">${escapeHtml(hostname)} serves one tournament. Open the other tournament from the Lintel app.</p><p><a style="color:#f2a950" href="${escapeHtml(config.baseUrl)}/hosting">Open Lintel</a></p></div></body></html>`,
    { status: 404, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  );
}

function proxyErrorPage(status: number, title: string, detail?: string): Response {
  return new Response(
    `<!doctype html><html><body ${PROXY_ERROR_MARKER} style="font-family:system-ui;background:#0b0f14;color:#e6edf3;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center;max-width:34rem;padding:1rem"><h1 style="font-size:20px">${title}</h1>${detail ? `<p style="opacity:.7">${detail}</p>` : ""}</div></body></html>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  );
}
