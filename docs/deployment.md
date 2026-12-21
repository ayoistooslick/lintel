# Deploying Lintel (Vercel + Render + Neon)

The intended stack:

| Part | Service | What it runs |
| --- | --- | --- |
| Frontend | Vercel | The React/Vite bundle in `dist` |
| Backend | Render (Docker) | `bun src/server/index.ts` plus the Tabbycat child processes it starts |
| Metadata database | Neon PostgreSQL | Accounts, sessions, tournaments, jobs, backups, uploads |
| Tournament databases | PostgreSQL (`LINTEL_PG_*`) | One database per tournament |
| Files | S3-compatible object storage (Neon Object Storage or equivalent) | CSV uploads, chat attachments, backup archives |
| Email | Resend HTTP API | Email verification and password recovery links |

The current production pair is:

- **Render backend:** service `lintel-api`, Docker, free plan, hostname
  `lintel-api-m9iw.onrender.com`. `LINTEL_DATA_DIR=/tmp/lintel`; there is no
  persistent disk.
- **Vercel frontend:** project alias `lintel-ayoistooslicks-projects.vercel.app`.
  `vercel.json` rewrites `/api/*` and `/t/*` to the Render service above.
- **Neon:** PostgreSQL metadata database, with a pooled URL for requests and a
  direct URL for migrations.
- **Tournament PostgreSQL:** external cluster reached through `LINTEL_PG_*`; one
  `lintel_<instanceId>` database per tournament.

Nothing in this repository contains a secret. Everything below is configured in
the Vercel, Render or Neon dashboards.

## 1. Before you deploy: the hard requirements

1. **A Neon PostgreSQL database for Lintel's metadata.** Accounts, sessions,
   tournaments, jobs, AI history and file metadata are stored there, so a
   Render restart loses nothing. Set the pooled URL as
   `LINTEL_APP_DATABASE_URL` and the direct URL as
   `LINTEL_APP_DATABASE_URL_DIRECT` (migrations use the direct one). No
   persistent disk is required; `render.yaml` declares none.
2. **A PostgreSQL server for tournaments.** Tabbycat is PostgreSQL-only (array
   and JSONB fields, PostgreSQL-only migrations). The backend has no embedded
   PostgreSQL server. Point `LINTEL_PG_*` at a cluster it can reach, and give it
   credentials that can create databases. Neon works for this only if the role
   can create databases over a **direct** connection; see
   [Managed PostgreSQL](#managed-postgresql-neon-supabase) for the exact
   requirements and the unverified parts.
3. **S3-compatible object storage** for Lintel uploads and backup archives
   (`LINTEL_STORAGE_DRIVER=s3`). Production refuses the local driver, because a
   restarted Render instance has no disk.

> [!WARNING]
> Tabbycat media now uses the configured S3-compatible object store when
> `LINTEL_STORAGE_DRIVER=s3`. Existing local media is migrated before the next
> tournament process starts; new uploads go directly to the private bucket.
> Lintel serves media through the tournament access gate, and backups snapshot
> the remote media objects with the database. Restore keeps a separate
> pre-restore media snapshot and rolls it back if the tournament fails to start.
>
> This code path does not provision a bucket or prove that production
> credentials work. Do not put real tournaments on Render until
> `/api/health/ready` reports `checks.objectStorage=true` and
> `checks.storageDriver="s3"`, then complete a real backup, download and
> restore test against the configured bucket.

Without the required PostgreSQL and object-storage services, Lintel still
boots for account and dashboard use, but tournament hosting reports the
missing prerequisite instead of pretending it is available.

## 2. Frontend on Vercel

- **Root directory:** repository root.
- **Framework preset:** Vite (or "Other" with the build command below).
- **Install command:** `bun install`
- **Build command:** `bun run build`
- **Output directory:** `dist`

`vercel.json` holds those values and these rewrites, in order:

- `/api/:path*` is proxied to the Render service.
- `/t`, `/t/:path*` and `/t/(.*)` are proxied to the Render service. All three
  are listed so a tournament address works with or without a trailing slash.
  Replace `lintel-api-m9iw.onrender.com` in `vercel.json` with the real Render
  hostname when it changes; Vercel does not substitute environment variables
  inside `vercel.json`.
- Everything else falls back to `index.html`, so client-side routes such as
  `/support`, `/hosting/<id>` and `/account` work on a hard refresh. The
  fallback deliberately excludes `api/` and `t/`: a tournament address must
  never be answered with the Lintel page. The backend enforces the same rule
  (`/t/...` never reaches the SPA), so a missing rewrite cannot turn a
  tournament URL into the dashboard.

### Turn off Vercel Deployment Protection for the public site

A production alias that still has **Vercel Authentication** enabled answers
`/t/<slug>/` (and `/api/*`) with `302` to `vercel.com/sso-api`, so nobody outside
the Vercel team can open a tournament, even when Lintel itself is healthy.

In the Vercel project: **Settings → Deployment Protection → Vercel
Authentication → Production: Disabled** (keep it on for preview deployments if
you want). Then check from outside:

```bash
curl -fsSI https://<vercel-host>/t/<slug>/ | head -n 5
```

A `200` (or a `302` to `/t/<slug>/accounts/login/`) comes from Tabbycat. A `302`
to `vercel.com/sso-api` is still Vercel's login, not Lintel's.

Proxying through Vercel (rather than calling Render with
`VITE_API_BASE_URL`) is deliberate: the browser stays on one origin, so session
cookies stay first-party and Lintel's same-origin CSRF check sees the origin it
expects. Set `LINTEL_BASE_URL` on Render to the **Vercel** URL, e.g.
`https://lintel.vercel.app`, not the Render URL.

Do not put backend secrets in Vercel environment variables. The frontend needs
none: it only calls `/api/*` on its own origin.

## 3. Backend on Render

Use the blueprint (`render.yaml`) or create a Web Service manually:

- **Runtime:** Docker, `Dockerfile` at the repository root.
- **Health check path:** `/api/health`
- **Disk:** none. Metadata is in Neon and files are in object storage.
- **Start command:** the image's `CMD`, `bun src/server/index.ts`
- **Port:** Render sets `PORT`; the image also defaults to 3000.

The Docker image installs what Tabbycat needs at runtime: `git`, `tar`,
`python3`/`python3-venv`, build tools, `postgresql-client`, `nodejs`/`npm` and
`uv`. Without them, deploys fail at the "prepare Tabbycat" step.

### Tabbycat is built in the image, not by the service

The image runs `bun scripts/prebuild-tabbycat.ts`, which clones Tabbycat
`v2.12.1`, runs `npm ci` and `npm run build`, creates the Python environment and
keeps the result at `/opt/lintel-tabbycat`. At runtime each deployment copies
those prepared files; it never runs npm.

This is required on Render Free: the service has about 512 MB of memory, and
Tabbycat's Vue build aborts there with
`build-vue exited with code 134` (V8 heap allocation failure). Do not replace
this with a larger Node heap limit; the container memory is the limit. See
[tabbycat-build.md](tabbycat-build.md).

### Health endpoints

| Endpoint | Meaning | Auth |
| --- | --- | --- |
| `GET /api/health` | Liveness: the process answers and the metadata database responds. Use this for the platform check. | Public |
| `GET /api/health/ready` | Readiness: metadata database, object storage (`storageDriver`), and whether PostgreSQL is reachable. Returns **503** when the metadata database or object storage is unusable. | Public |
| `GET /api/instances/:id/diagnostics` | Per-tournament health: process, local port, the public `/t/<slug>/` route (does it really return Tabbycat?), the Tabbycat sign-in cookie, PostgreSQL, the tournament database, last job, files, disk space, recent log errors. | Signed-in owner/admin |

`hostingDatabase: false` on `/api/health/ready` is expected on a deployment that
has no tournament PostgreSQL: sign-in and downloads still work, hosting does
not. The process deliberately stays "alive" in that state so the operator can
sign in and read the diagnosis.

See [docs/operations.md](operations.md) for structured log fields and request
ids, alert integration, stuck-job recovery, backup retention, the disaster
recovery runbook and account export/deletion behavior.

### Payments, email, notifications and legal pages

- **Paystack:** set `PAYSTACK_SECRET_KEY`, `PAYSTACK_PUBLIC_KEY` and
  `PAYSTACK_WEBHOOK_SECRET` on Render. The public checkout flow is NGN card
  payment for Weekly (₦5,000 / 7 days) and Monthly (₦15,000 / month). Only these
  NGN plans are offered; checkout rejects every other currency. Add the Paystack webhook URL
  `https://<public-site>/api/webhooks/paystack` in the Paystack dashboard. The
  handlers are `/api/webhooks/paystack`, `/api/billing/webhook` and
  `/api/paystack/webhook`. Only a verified Paystack API response or a correctly
  signed webhook can activate a subscription; a browser callback or query string
  never grants access. Duplicate webhook events are recorded by event id and
  ignored.
- **Transactional email:** set `LINTEL_EMAIL_PROVIDER=resend`,
  `RESEND_API_KEY` and `LINTEL_EMAIL_FROM` (verified sender on a domain in
  Resend). Lintel uses the Resend HTTP API for single-use verification links
  (24-hour lifetime) and password-reset links (30-minute lifetime). If the
  provider is not configured, the API returns a clear `email_not_configured`
  error instead of claiming delivery. Existing accounts are marked verified by
  migration 9 and are not locked out.
- **Web Push:** set `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT`
  for a fixed key pair, or leave them unset to derive a stable pair from
  `LINTEL_SECRET_KEY`. Changing `LINTEL_SECRET_KEY` invalidates existing derived
  push subscriptions and sessions; set explicit VAPID keys to keep push stable
  across a secret rotation.
- **Support and legal:** `/support` shows the existing Paystack support link
  (`https://paystack.shop/pay/supp-lintel`) for voluntary contributions, which
  are separate from subscriptions. `/privacy`, `/terms` and `/billing-policy`
  are public. They identify Ayodele Ayokunle David as the individual operator,
  provide `davidayodele847@gmail.com` as the contact, and state Nigeria as the
  operating jurisdiction. No company registration or registered office is claimed.

### CORS and proxies

Lintel does not enable CORS. The frontend reaches it through the Vercel rewrite,
so every API call is same-origin from the browser's point of view, and
state-changing requests must carry a matching `Origin` (or the configured
`LINTEL_BASE_URL`).

Rate limiting and audit records use the socket address unless the request comes
from a proxy listed in `LINTEL_TRUSTED_PROXIES` (comma-separated IPs or CIDR
blocks). Render forwards the real client in `X-Forwarded-For` from its own
private network; add that network's range to `LINTEL_TRUSTED_PROXIES` if you know
it, otherwise per-IP rate limits are shared by all callers. Never list a public
range: the header would then be forgeable.

## 4. Managed PostgreSQL (Neon, Supabase)

Lintel creates one database per tournament (`lintel_<instanceId>`) and one
shared login role, then runs `pg_dump`/`pg_restore`/`psql` against it.

For a cluster Lintel owns (a local PostgreSQL), the role is created from the
master key and made SUPERUSER so migrations can create extensions.

For a managed cluster, the role already exists:

```bash
LINTEL_PG_HOST=<direct host, not the pooler>
LINTEL_PG_PORT=5432
LINTEL_PG_USER=<existing role that may CREATE DATABASE>
LINTEL_PG_PASSWORD=<that role's password>
LINTEL_PG_CREATE_ROLE=false
LINTEL_PG_ADMIN_USER=<same role>
LINTEL_PG_ADMIN_HOST=<direct host>
LINTEL_PG_ADMIN_PORT=5432
LINTEL_PG_ADMIN_PASSWORD=<same password>
LINTEL_PG_ADMIN_DB=postgres
```

Notes:

- Use the **direct** host for provisioning and for `pg_dump`. A transaction
  pooler cannot run the session-scoped work backups need.
- `LINTEL_PG_CREATE_ROLE=false` stops Lintel from trying to create or alter a
  SUPERUSER role, which managed providers do not allow.
- Check `GET /api/health/ready` (`hostingDatabase`) and create one tournament
  before trusting the configuration: it needs `CREATE DATABASE`, `pg_dump` and
  `pg_restore` to all work.
- **Unverified:** provisioning tournament databases on Neon specifically has
  not been run in this environment (no Neon credentials and no outbound
  PostgreSQL connection from the build machine). Neon's managed roles are not
  superusers, `CREATE DATABASE` support and its interaction with Tabbycat's
  migrations still need a live check. If it fails, host the tournament
  PostgreSQL on a cluster you control and point `LINTEL_PG_*` there.

## 5. Object storage

See [docs/storage.md](storage.md) for the inventory, the `LINTEL_S3_*`
variables, Neon Object Storage's regions/limits, and the upgrade path for
existing data. Production must use `LINTEL_STORAGE_DRIVER=s3`: Render Free has
no persistent disk, so the `local` driver would lose uploads and backups on a
restart. A self-hosted deployment with a persistent volume may opt into local
storage with `LINTEL_ALLOW_LOCAL_STORAGE=1`.

## 6. Environment variables

| Variable | Purpose | Required | Service |
| --- | --- | --- | --- |
| `PORT` | HTTP port. Render supplies it. | Set by host | Render |
| `LINTEL_BASE_URL` | Public URL in the browser's bar, used for links and CSRF. | Yes | Render |
| `LINTEL_SECRET_KEY` | ≥16 chars. Signs sessions and derives keys, including fallback VAPID keys. | Yes in production | Render |
| `LINTEL_DATA_DIR` | Rebuildable tournament files, logs, staging. Production uses `/tmp/lintel`. | No | Render |
| `LINTEL_APP_DATABASE_URL` | Pooled PostgreSQL URL for all Lintel metadata. | Yes | Render |
| `LINTEL_APP_DATABASE_URL_DIRECT` | Direct PostgreSQL URL for migrations/provisioning. | Yes | Render |
| `LINTEL_PG_HOST` / `_PORT` / `_USER` / `_PASSWORD` | Tournament PostgreSQL, direct connection. | For hosting | Render |
| `LINTEL_PG_CREATE_ROLE` | `false` on a managed cluster with an existing role. | No | Render |
| `LINTEL_PG_ADMIN_USER` / `_HOST` / `_PORT` / `_PASSWORD` / `_DB` | Provisioning connection (role/database creation, `pg_dump` verification). | For hosting | Render |
| `LINTEL_STORAGE_DRIVER` | `local` (default) or `s3`. | No | Render |
| `LINTEL_S3_ENDPOINT` / `_REGION` / `_BUCKET` / `_ACCESS_KEY_ID` / `_SECRET_ACCESS_KEY` | S3-compatible object storage. | With `s3` | Render |
| `LINTEL_STORAGE_PREFIX` | Optional key prefix, e.g. `production`. | No | Render |
| `PAYSTACK_SECRET_KEY` / `PAYSTACK_PUBLIC_KEY` / `PAYSTACK_WEBHOOK_SECRET` | Paystack API and webhook signing. Use test keys in staging. | For paid plans | Render |
| `LINTEL_EMAIL_PROVIDER` / `RESEND_API_KEY` / `LINTEL_EMAIL_FROM` / `LINTEL_EMAIL_REPLY_TO` | Transactional email for verification and password recovery. Provider and sender are required for delivery. | For email | Render |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | Explicit Web Push keys; otherwise derived from `LINTEL_SECRET_KEY`. | No | Render |
| `LINTEL_TOURNAMENT_DOMAIN` | Wildcard tournament hostname. | No | Render |
| `LINTEL_DISCORD_INVITE_URL` | Discord invitation. | No | Render |
| `LINTEL_SUPPORT_URL` | Optional override for the external support link. The built-in link is `https://paystack.shop/pay/supp-lintel`. | No | Render |
| `LINTEL_TOURNAMENT_DOMAIN` | Wildcard domain for tournament hostnames (`<slug>.example.com`). Default `lintel.goldens.dev`. | No | Render |
| `LINTEL_DISCORD_INVITE_URL` | Discord invitation. Only `https://discord.gg/...` or `https://discord.com/invite/...`. | No | Render |
| `LINTEL_TRUSTED_PROXIES` | Proxies whose `X-Forwarded-For` may be believed (IPs or CIDR). | Recommended | Render |
| `LINTEL_AI_API_KEY` | Coarena key, server-side only. | For the assistant | Render |
| `LINTEL_AI_BASE_URL` / `_MODEL` / `_TOOL_ROUNDS` / `_DAILY_MESSAGES` | Assistant inference settings. | No | Render |
| `LINTEL_AI_MAX_ATTACHMENT_KB` / `LINTEL_AI_MAX_ATTACHMENTS` | Attachment limits. | No | Render |
| `LINTEL_MAX_INSTANCES` | Tournaments per account. | No | Render |
| `LINTEL_JOB_CONCURRENCY` | Background jobs at once. Keep at 1–2 on a small instance. | No | Render |
| `LINTEL_BACKUP_RETENTION` | Verified backups kept per tournament. | No | Render |
| `LINTEL_LOG_LEVEL` | Minimum log level: `debug`, `info` (default), `warn`, `error`. | No | Render |
| `LINTEL_ALLOW_LOCAL_STORAGE` | Allow the local storage driver in production (`1` only for a host with a persistent volume). | No | Self-hosted |
| `LINTEL_AUTO_RESTART` | Restart tournaments whose process died. | No (default on) | Render |
| `LINTEL_SCHEDULER_ENABLED` | Run scheduled health checks and backups. | No | Render |
| `LINTEL_TABBYCAT_VERSIONS` / `LINTEL_DEFAULT_TABBYCAT_VERSION` | Releases offered for deployment. | No | Render |
| `LINTEL_UV_PATH` / `LINTEL_PYTHON_VERSION` / `LINTEL_TABBYCAT_WORKERS` | Tabbycat toolchain. | No | Render |
| `LINTEL_PORT_RANGE_START` / `_END` | Loopback ports for tournament processes. | No | Render |
| `LINTEL_PUBLIC_HOSTNAME` / `LINTEL_PUBLIC_SCHEME` | Alternative to `LINTEL_BASE_URL` when a panel supplies the hostname. | No | Render |

`docs/environment.md` explains each value in more detail.

## 7. First boot

1. Open the Vercel URL.
2. Register the first account; it becomes the administrator.
3. `/api/health/ready` should report `metadataDatabase` and `objectStorage`
   true, `storageDriver` as configured, and `hostingDatabase` true once
   PostgreSQL is reachable.
4. Create a tournament, upload a CSV and import it, then open
   `/t/<slug>/`.
5. Create a backup, download it, and restore it to prove the storage round-trip.

## 8. Restart and redeploy behaviour

- **Jobs** are database rows. A job interrupted by a restart is requeued on the
  next boot (immediately, not after the heartbeat window) and runs again; jobs
  that had no attempts left are marked failed with a reason. Two jobs for the
  same tournament never run at once.
- **Graceful shutdown**: on `SIGTERM` Lintel stops taking work, waits up to 8
  seconds for running jobs, then puts unfinished ones back in the queue and
  exits.
- **Tournaments**: on boot Lintel reconciles every record. A process that
  survived is kept (and health-checked); one that died is restarted; one whose
  files are gone is marked `error` with "Redeploy the tournament…" instead of
  being reported as running. Its database and backups are untouched.
- **What a restart still costs on Render:** the service sleeps after inactivity
  on Free, children die with it, and a deploy without a disk wipes the
  filesystem. Expect a short outage while tournaments restart, and expect a
  redeploy after any disk loss. Uploads and backup archives in object storage
  are unaffected.

## 9. Verifying a deployment

```bash
curl -fsS https://<render-host>/api/health
curl -fsS https://<render-host>/api/health/ready
curl -fsSI https://<vercel-host>/support
```

Then in the browser: sign in, create a tournament, import a CSV, open the
tournament, take and download a backup, open `/support`.
