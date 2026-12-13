# Tournament hostnames

Each hosted tournament answers on two addresses:

- `https://lintel.goldens.dev/t/<slug>/` — the address Lintel has always used;
- `https://<slug>.lintel.goldens.dev/` — the tournament's own hostname.

Both reach the same Tabbycat process. On the tournament's own hostname,
Tabbycat's generated links, forms, redirects and static addresses have the
shared `/t/<slug>` mount removed, so the browser stays on that hostname. Old
`/t/<slug>/` addresses redirect there permanently, keeping the deep path and
query string. The dashboard stays on the primary site.

## How a request is routed

1. The wildcard `*.lintel.goldens.dev` points at the Vercel project.
2. The Vercel routing middleware forwards every path on those hosts to the API
   service, not only `/`; `/api/*` and assets are handled by the same service.
3. `src/server/http/hosts.ts` reads the hostname (from `X-Forwarded-Host` when a
   proxy supplies it, otherwise `Host`) and takes its first label as the slug.
4. `src/server/http/proxy.ts` resolves that slug to one instance and serves it.

A hostname serves exactly one tournament. A request for another tournament's
`/t/<slug>/` path on that host is refused with a 404 before any process is
contacted. Unknown subdomains get a plain 404 page with a link to Lintel.
Reserved labels (`www`, `api`, `app`, `admin`, …) are never tournaments. A
dashboard path typed on a tournament host redirects to the primary site.

## Cookies and sign-in

Tabbycat cookies keep their per-tournament names (`sessionid_<slug>`,
`csrftoken_<slug>`). On the primary site their `Path` is `/t`, so they are never
sent to the dashboard. On a tournament hostname they are rewritten to
`Path=/`, because the admin pages live at that host's root. They carry no
`Domain` attribute, so a browser keeps each hostname's cookies separate.

The Lintel session cookie is also host-only. A private tournament asks for a
sign-in on its own hostname (`/auth` is served there), and only the owner or an
administrator can view it. Signing in on the primary site keeps working as
before; a session from one tournament hostname is not sent to another.

## Configuration

| Setting | Where | Default |
| --- | --- | --- |
| `LINTEL_TOURNAMENT_DOMAIN` | API service (Render) | `lintel.goldens.dev` |
| Wildcard domain | Vercel project → Settings → Domains | must be attached to the frontend project |
| Root-host rewrite | `vercel.json` | present |

If the wildcard domain changes, update both `LINTEL_TOURNAMENT_DOMAIN` and the
host rule in `vercel.json`, then redeploy both services.

TLS for the wildcard is issued by Vercel once the wildcard domain is attached.
DNS delegation and the parent domain's nameservers are not part of this
application's configuration.

## Checking it

```bash
curl -sI https://regent-open.lintel.goldens.dev/
curl -sI https://lintel.goldens.dev/t/regent-open/admin/   # 301 to the hostname
curl -s  https://regent-open.lintel.goldens.dev/t/another-slug/ | head
curl -s  https://regent-open.lintel.goldens.dev/admin/ | grep -o '/t/regent-open' | head
```

The first should return the tournament or a clear "This tournament is stopped"
page, not the Lintel dashboard. The second must be a 404 from Lintel, not the
other tournament.
