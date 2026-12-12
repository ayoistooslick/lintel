import { next, rewrite } from "@vercel/functions";

/**
 * The tournament front door.
 *
 * Vercel serves static files (including `index.html` at `/`) before an external
 * rewrite can apply, so a tournament's bare hostname needs a routing middleware
 * to hand the request to the tournament. `/t` is the API path the frontend
 * already proxies; the server turns it into that hostname's tournament home.
 * The browser keeps `https://<slug>.lintel.goldens.dev/`.
 *
 * This runs only on `/` (see the matcher in vercel.json), so it adds no work to
 * assets, the API or any other page. The primary site and preview hosts are
 * passed straight through.
 */
const TOURNAMENT_DOMAIN = "lintel.goldens.dev";

export default function proxy(request: Request) {
  const url = new URL(request.url);
  const host = (request.headers.get("host") ?? url.hostname).toLowerCase().split(":")[0] ?? "";
  if (host.endsWith(`.${TOURNAMENT_DOMAIN}`)) {
    // Hand the bare hostname to the API service directly. Going through the
    // internal `/t` path relied on a second rewrite that the CDN does not apply
    // after Routing Middleware, so the site's own index page was served instead.
    const target = new URL("https://lintel-api-m9iw.onrender.com/t");
    target.search = url.search;
    return rewrite(target);
  }
  return next();
}
