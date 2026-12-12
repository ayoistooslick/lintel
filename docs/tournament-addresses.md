# Tournament addresses: why `/t/<slug>/`, not `<slug>.hostname`

Every tournament is served from one address:

```
https://<lintel-host>/t/<slug>/
```

That prefix is not cosmetic. It is the only mapping that keeps Tabbycat's own
URLs correct, and this note records why so the fix is not undone by accident.

## How the mapping works

Tabbycat's root URLconf (v2.12.1) is:

```python
path('<slug:tournament_slug>/', include('tournaments.urls'))
path('accounts/', include('users.urls'))
path('api', include('api.urls'))
```

So the tournament slug is the **first path segment Django resolves**. Lintel
strips `/t` and passes the rest of the path to gunicorn unchanged:

| Browser asks for | Django sees (PATH_INFO) | Script name |
| --- | --- | --- |
| `/t/<slug>/admin/` | `/<slug>/admin/` | `/t` |
| `/t/<slug>/accounts/login/` | `/accounts/login/` | `/t` |

Django's script name is therefore `/t` — **never** `/t/<slug>`. If it included
the slug, every URL Django generates would repeat it
(`/t/<slug>/<slug>/admin/`): the sign-in redirect would send an organiser to a
404, and every link on every Tabbycat page would be broken. This was the cause
of the "Administrator, Assistant and Public areas return 404" report.

## The consequences Lintel handles

Because Django builds root-level pages from the script prefix, they arrive
without a slug: `/t/accounts/login/`, `/t/i18n/setlang/`, `/t/summernote/...`.
Lintel resolves the tournament for those requests from, in order:

1. the `next` parameter (the login flow always carries it),
2. the `Referer` header (page assets, form posts from a tournament page),
3. the only running tournament, when exactly one exists.

A browser navigation is then sent under the tournament's own address
(`/t/<slug>/accounts/login/`), so its cookies apply. Sign-out is answered by
Lintel, which owns the session cookie it minted.

Cookies are named per tournament (`sessionid_<slug>`, `csrftoken_<slug>`) and
scoped to `/t`. The path is the mount, not `/t/<slug>`, because Tabbycat's
root-level pages need those cookies on their requests. The names keep one
tournament's session and CSRF token away from every other tournament on the
shared host.

Tournament identifiers may not use any of Tabbycat's root-level names
(`accounts`, `api`, `summernote`, `database`, ...); those are reserved when a
tournament is created.

## Subdomain hosting (`<slug>.lintel.example`)

Not implemented. It would need, in this order:

1. **A domain you control.** `*.vercel.app` and `*.onrender.com` cannot hold
   wildcard subdomains, so `route-check.lintel-….vercel.app` is impossible.
2. **Wildcard DNS** `*.lintel.example` pointing at Vercel, and Vercel set to
   nameservers (or `_acme-challenge` delegated) because wildcard certificates
   need a DNS challenge. Vercel supports wildcard domains on all plans, but only
   with that DNS arrangement.
3. **Wildcard TLS** issued and renewed from that challenge. Render can also
   issue wildcard certificates, but its wildcard requires the root domain to
   point at Render too, which conflicts with the front end living on Vercel.
4. **Host-based routing** in Lintel: resolve the tournament from the `Host`
   header instead of the path, and keep `/t/<slug>/` working for old links.
5. **Django host and CSRF settings** per instance: the instance would need its
   own `ALLOWED_HOSTS` entry and `CSRF_TRUSTED_ORIGINS`, and the Vercel rewrite
   would have to forward the real `Host` rather than rewriting it.
6. **A migration** for every existing tournament address and every link Lintel
   already handed out.

Until a domain is available, the path scheme is the correct design: it needs no
DNS, no extra certificate, and it already works with the existing Vercel
rewrites (`/t/:path*` → Render) and Render service.
