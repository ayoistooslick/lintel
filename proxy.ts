import { next, rewrite } from "@vercel/functions";

/**
 * The tournament front door.
 *
 * A tournament is served from its own hostname at the root path, for example
 * `https://regent-open.lintel.goldens.dev/round/1/draw/`. The API service
 * resolves the subdomain to the tournament and serves Tabbycat. Every path on
 * such a host is sent there: the asset and admin URLs Tabbycat writes must not
 * fall through to the Lintel single-page app.
 *
 * The primary site and preview hosts are passed straight through, so the app,
 * its API rewrite and its static files are unchanged.
 */
const TOURNAMENT_DOMAIN = "lintel.goldens.dev";
const API_ORIGIN = "https://lintel-api-m9iw.onrender.com";

export default function proxy(request: Request) {
  const url = new URL(request.url);
  const host = (request.headers.get("host") ?? url.hostname).toLowerCase().split(":")[0] ?? "";
  if (host.endsWith(`.${TOURNAMENT_DOMAIN}`)) {
    const target = new URL(`${API_ORIGIN}${url.pathname}${url.search}`);
    return rewrite(target);
  }
  return next();
}
