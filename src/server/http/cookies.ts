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

/** Whether Lintel should mark Tabbycat cookies Secure for this request. */
export function lintelCookieSecure(req: Request): boolean {
  return (
    isSecureConnection(req) ||
    config.baseUrl.startsWith("https://") ||
    process.env.NODE_ENV === "production"
  );
}

/**
 * Serialise a cookie that clears an existing cookie for this tournament.
 *
 * `Secure` must match the original cookie on HTTPS. Some browsers refuse to
 * replace or delete a Secure cookie with a non-Secure Set-Cookie header.
 */
export function serializeExpiredCookie(opts: {
  name: string;
  path: string;
  secure: boolean;
}): string {
  const parts = [
    `${opts.name}=`,
    `Path=${opts.path}`,
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
    "Expires=Thu, 01 Jan 1970 00:00:00 GMT",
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
export function scopeCookieToTournament(
  cookie: string,
  path: string = TABBYCAT_COOKIE_PATH,
  opts: { secure?: boolean } = {},
): string {
  const segments = cookie.split(";");
  const first = segments.shift()?.trim() ?? "";
  if (first === "") return cookie;
  const out: string[] = [first];
  let hadPath = false;
  let hadSecure = false;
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
    if (name === "secure") {
      hadSecure = true;
      out.push(part);
      continue;
    }
    out.push(part);
  }
  if (!hadPath) out.push(`Path=${path}`);
  if (opts.secure && !hadSecure) out.push("Secure");
  return out.join("; ");
}
