import { config } from "../config";

/**
 * Tournament hostnames.
 *
 * A tournament is reachable at two addresses, both of which belong to the same
 * Lintel process:
 *
 *   - `/t/<slug>/...` on the Lintel site, which is the address every existing
 *     link and deployment already uses;
 *   - `<slug>.<tournament-domain>/...`, where the slug is the hostname's first
 *     label.
 *
 * The subdomain is a front door, not a second copy of the tournament: a request
 * for `/` is answered with the tournament home page, and every link Tabbycat
 * writes keeps the `/t/<slug>/` path. One host therefore always maps to exactly
 * one tournament, which is what makes cross-tournament requests easy to refuse.
 */

/** A hostname used by Lintel itself, never by a tournament. */
/**
 * Labels that name Lintel itself. Slugs are already checked against
 * RESERVED_SLUGS when a tournament is created, so this list only needs the
 * hostnames a person might type, plus the shared mount and API names.
 */
const RESERVED_HOST_LABELS = new Set([
  "www",
  "api",
  "t",
  "admin",
  "assets",
  "app",
  "mail",
  "status",
  "docs",
  "staging",
  "dev",
  "preview",
]);

/** The request's real hostname, preferring the proxy's record of it. */
export function requestHostname(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-host") ?? req.headers.get("x-vercel-forwarded-host");
  const raw = (forwarded?.split(",")[0]?.trim() || req.headers.get("host") || "").toLowerCase();
  if (raw === "") return "";
  // IPv6 literals are not tournament hosts; keep them intact and unmatched.
  if (raw.startsWith("[")) return raw;
  return raw.split(":")[0] ?? "";
}

/** The configured wildcard suffix, for example `lintel.goldens.dev`. */
export function tournamentDomain(): string {
  return config.tournamentDomain.replace(/^\.+/, "").replace(/\.+$/, "").toLowerCase();
}

/** True for any hostname under the tournament wildcard, including unknown ones. */
export function isTournamentHost(hostname: string): boolean {
  const domain = tournamentDomain();
  if (domain === "" || hostname === "") return false;
  return hostname.endsWith(`.${domain}`);
}

/**
 * The tournament slug carried by a hostname, or null when the hostname is not a
 * usable single-label tournament address.
 */
export function tournamentSlugForHost(hostname: string): string | null {
  if (!isTournamentHost(hostname)) return null;
  const domain = tournamentDomain();
  const label = hostname.slice(0, -(domain.length + 1));
  if (label === "" || label.includes(".")) return null;
  if (RESERVED_HOST_LABELS.has(label)) return null;
  if (!/^[a-z0-9][a-z0-9-]*$/.test(label)) return null;
  return label;
}

/** The public hostname for a tournament, or null when the domain is unset. */
export function tournamentHostForSlug(slug: string): string | null {
  const domain = tournamentDomain();
  return domain === "" ? null : `${slug}.${domain}`;
}

/** The full HTTPS address for a tournament, or null when no wildcard is set. */
export function tournamentUrlForSlug(slug: string): string | null {
  const host = tournamentHostForSlug(slug);
  return host === null ? null : `https://${host}/`;
}

/**
 * Whether the hostname is the main Lintel site rather than a tournament.
 * Unknown hosts are handled by the caller; this only recognises the configured
 * primary address and local/preview addresses used by the platform.
 */
export function isPrimaryHost(hostname: string): boolean {
  try {
    const base = new URL(config.baseUrl).hostname.toLowerCase();
    if (hostname === base) return true;
  } catch {
    /* an unusable base URL is checked at startup */
  }
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
}
