import { config } from "../config";

/**
 * Cookie and redirect rules for the tournament sign-in hand-off.
 *
 * The browser is on the public site (Vercel or a direct Render address) which
 * proxies `/t/<slug>/` to Tabbycat on loopback. A session cookie must therefore
 * be host-only (no `Domain`), scoped to `/t/<slug>` so one tournament's key is
 * never sent to another, and `Secure` whenever the browser connection is HTTPS.
 */

/** Path prefix that belongs to one tournament, and to nothing else. */
export function tournamentCookiePath(slug: string): string {
  return `/t/${slug}`;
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
  slug: string;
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
    `Path=${tournamentCookiePath(opts.slug)}`,
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.floor(opts.maxAgeSeconds))}`,
  ];
  if (opts.secure) parts.push("Secure");
  return parts.join("; ");
}

/**
 * Force a cookie from Tabbycat into this tournament's path scope.
 *
 * Django is configured with the right `SESSION_COOKIE_PATH`, but security must
 * not depend on that: a cookie with `Path=/` (or no path at all) would be sent
 * to every tournament on the host, so it is rewritten here as well.
 */
export function scopeCookieToTournament(cookie: string, slug: string): string {
  const prefix = tournamentCookiePath(slug);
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
      const value = eq === -1 ? "" : part.slice(eq + 1).trim();
      const scoped = value === prefix || value.startsWith(`${prefix}/`) ? value : prefix;
      out.push(`Path=${scoped}`);
      continue;
    }
    out.push(part);
  }
  if (!hadPath) out.push(`Path=${prefix}`);
  return out.join("; ");
}

export interface TournamentSignIn {
  sessionKey: string;
  cookieName: string;
  expiresAt: number;
}

/**
 * Build the response that finishes the "Open Tabbycat" hand-off.
 *
 * One navigation: the browser posts to the Lintel endpoint, receives the
 * session cookie together with a 303, and lands on the tournament. The session
 * key exists only in the `Set-Cookie` header — never in the URL, the body, or
 * browser storage.
 */
export function buildTournamentSignInResponse(
  slug: string,
  signIn: TournamentSignIn,
  secure: boolean,
): Response {
  const maxAge = Math.max(60, Math.floor((signIn.expiresAt - Date.now()) / 1000));
  const cookie = serializeTournamentSessionCookie({
    name: signIn.cookieName,
    value: signIn.sessionKey,
    slug,
    maxAgeSeconds: maxAge,
    secure,
  });
  const headers = new Headers({
    Location: `/t/${slug}/`,
    "Cache-Control": "no-store",
  });
  headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 303, headers });
}
