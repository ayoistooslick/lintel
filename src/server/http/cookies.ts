import { config } from "../config";

/**
 * Cookie and redirect rules for the tournament sign-in hand-off.
 *
 * The browser is on the public site (Vercel or a direct Render address) which
 * proxies Tabbycat on loopback. Every tournament shares that one host, so the
 * cookies are separated by *name* rather than by path: `sessionid_<slug>` and
 * `csrftoken_<slug>`, both scoped to Lintel's mount `/t`. Tabbycat sessions
 * are created only by the ordinary login form, not by a Lintel hand-off.
 *
 * The path is the mount and not `/t/<slug>` because Tabbycat serves its own
 * root-level pages (`/accounts/login/`, `/accounts/logout/`, `/summernote/...`)
 * with no tournament in the address. Those pages still need the request's
 * cookies, and Django's CSRF check needs its own cookie on the login POST.
 */

/** Where Lintel mounts Tabbycat. Django's script name is this same value. */
export const TABBYCAT_COOKIE_PATH = "/t";

/**
 * Tabbycat's session and CSRF cookie names for one tournament.
 *
 * Django is configured with these exact names (see the generated settings), so
 * a value minted by Lintel's sign-in hand-off is the same cookie Tabbycat reads.
 */
export function tabbycatCookieNames(slug: string): { session: string; csrf: string } {
  return { session: `sessionid_${slug}`, csrf: `csrftoken_${slug}` };
}

/** True when the browser reached Lintel over HTTPS, whatever the local socket says. */
export function isSecureConnection(req: Request): boolean {
  const forwarded = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  if (forwarded) return forwarded === "https";
  try {
    return new URL(req.url).protocol === "https:";
  } catch {
    return config.baseUrl.startsWith("https");
  }
}

export interface TournamentCookieOptions {
  name: string;
  value: string;
  maxAgeSeconds: number;
  secure: boolean;
}

/**
 * Serialise the Tabbycat session cookie.
 *
 * No `Domain` attribute: the cookie belongs to whichever host the browser is
 * using (the Vercel domain, or Render directly). Setting a domain would either
 * break the Vercel host or leak the key to `onrender.com`.
 */
export function serializeTournamentSessionCookie(opts: TournamentCookieOptions): string {
  const parts = [
    `${opts.name}=${encodeURIComponent(opts.value)}`,
    `Path=${TABBYCAT_COOKIE_PATH}`,
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.floor(opts.maxAgeSeconds))}`,
  ];
  if (opts.secure) parts.push("Secure");
  return parts.join("; ");
}

/**
 * Force a cookie from Tabbycat onto Lintel's mount path.
 *
 * Django is configured with the right cookie path, but security must not depend
 * on that: a cookie with `Path=/` would be sent to Lintel's own pages and to
 * every other tournament, so it is rewritten here as well.
 */
export function scopeCookieToTournament(cookie: string, path: string = TABBYCAT_COOKIE_PATH): string {
  const segments = cookie.split(";");
  const first = segments.shift()?.trim() ?? "";
  if (first === "") return cookie;
  const out: string[] = [first];
  let hadPath = false;
  for (const raw of segments) {
    const part = raw.trim();
    if (part === "") continue;
    const eq = part.indexOf("=");
    const name = (eq === -1 ? part : part.slice(0, eq)).trim().toLowerCase();
    if (name === "path") {
      hadPath = true;
      out.push(`Path=${path}`);
      continue;
    }
    out.push(part);
  }
  if (!hadPath) out.push(`Path=${path}`);
  return out.join("; ");
}
