# Lintel environment variables

Copy these into `.env.local` (or export them) to configure a deployment.
Every value is optional in local development: Lintel generates a master key on
first run and persists it inside the data directory. **Never commit real
secrets.**

```bash
# Port the Lintel server binds to. PORT is preferred; SERVER_PORT is the
# Pterodactyl allocation fallback.
PORT=3000

# Optional public hostname supplied by the panel or reverse proxy. Do not set
# this to 0.0.0.0. If omitted, the startup log reports the allocation IP and
# port when SERVER_IP is available but does not claim a public URL.
LINTEL_PUBLIC_HOSTNAME=
LINTEL_PUBLIC_SCHEME=http

# Public base URL used in links sent to browsers (no trailing slash).
LINTEL_BASE_URL=http://localhost:3000

# Master secret (>= 16 chars). Used to derive keys for session tokens, encrypted
# per-instance secrets, and (in the hosting mode only) per-instance Django secrets.
# If unset, a random key is generated once and persisted (0600) at <data dir>/master.key.
LINTEL_SECRET_KEY=change-me-to-a-long-random-string

# --- Browser notifications (Web Push) -------------------------------------------------------
# Optional. If both VAPID keys are unset, Lintel derives a stable P-256 pair
# from LINTEL_SECRET_KEY, so Web Push works without extra configuration. Set
# your own keys to keep a fixed public key across deployments; never commit
# private keys.
# VAPID_PUBLIC_KEY=
# VAPID_PRIVATE_KEY=
# VAPID_SUBJECT=mailto:notifications@example.test
# LINTEL_VAPID_PUBLIC_KEY=
# LINTEL_VAPID_PRIVATE_KEY=
# LINTEL_VAPID_SUBJECT=

# Where Lintel keeps rebuildable runtime files: Tabbycat code/data trees, logs,
# staging, and local uploads/backups only when LINTEL_STORAGE_DRIVER=local.
# Production on Render uses /tmp/lintel and needs no persistent disk: durable
# metadata is in Neon, and uploads, backups and Tabbycat media are in the
# private S3-compatible object store.
LINTEL_DATA_DIR=./.lintel-data
# Lintel's *own* metadata lives in PostgreSQL. The pooled endpoint serves
# queries; the direct endpoint runs migrations and provisioning. On Neon, copy
# both connection strings from the project dashboard. LINTEL_APP_DATABASE_SSL
# accepts require, disable or verify-full. LINTEL_APP_DATABASE_POOL sets the
# pooled client size (default 5) and LINTEL_APP_DATABASE_ATTEMPTS the retry
# count for transient connection errors.
LINTEL_APP_DATABASE_URL=postgres://user:password@host/db?sslmode=require
LINTEL_APP_DATABASE_URL_DIRECT=postgres://user:password@host/db?sslmode=require
LINTEL_APP_DATABASE_POOL=5
LINTEL_APP_DATABASE_SSL=require

# Port range allocated to Tabbycat instances (bound on loopback only, exposed
# through the authenticated /t/<slug>/ reverse proxy).
LINTEL_PORT_RANGE_START=8100
LINTEL_PORT_RANGE_END=8299

# Resource limits.
LINTEL_MAX_INSTANCES=10
LINTEL_JOB_CONCURRENCY=2
# How many verified backups to keep per instance. Older ones are pruned after
# a successful backup; the count includes pre-update and pre-restore copies.
LINTEL_BACKUP_RETENTION=30
# Minimum structured log level: debug, info (default), warn or error.
LINTEL_LOG_LEVEL=info

# Addresses of proxies whose X-Forwarded-For header may be believed, used for
# rate limiting and audit records (comma separated). Leave this empty unless
# Lintel really is behind a proxy: with it empty, the header is ignored and the
# real socket address is used, so nobody can forge their own address to avoid a
# rate limit. When Lintel sits behind nginx/Cloudflare, set the proxy's own
# address, e.g. LINTEL_TRUSTED_PROXIES=127.0.0.1,::1
LINTEL_TRUSTED_PROXIES=

# Tabbycat source and versions offered for deployment.
LINTEL_TABBYCAT_REPO=https://github.com/TabbycatDebate/tabbycat.git
LINTEL_TABBYCAT_VERSIONS=v2.12.1
LINTEL_DEFAULT_TABBYCAT_VERSION=v2.12.1

# Toolchain used by the hosting engine.
LINTEL_UV_PATH=uv
LINTEL_PYTHON_VERSION=3.11
LINTEL_TABBYCAT_WORKERS=2

# A Tabbycat release prepared during the image build (see the Dockerfile and
# docs/tabbycat-build.md). When set, deployments copy these files and never run
# npm, which is what makes the Vue build fit on a small host. Leave empty on a
# machine that should prepare Tabbycat itself.
LINTEL_TABBYCAT_BUNDLE_DIR=

# Behavior on server restart.
LINTEL_AUTO_RESTART=true
LINTEL_SCHEDULER_ENABLED=true

# --- Tournament Assistant ---------------------------------------------------------------------
# Coarena's OpenAI-compatible Model API. The key is server-side only: never put it
# in frontend code, a URL, a log line or a commit. Keep it in .env.local or your
# host's secret store.
LINTEL_AI_BASE_URL=https://coarena.ai/api/v1
# Coarena free models only: gpt-6-2-sol, gpt-6-1-sol, gpt-6-1-terra, gpt-6-luna.
# On a Coarena URL a paid or retired model id (for example the old deepseek id)
# is ignored with a startup warning and the free default is used instead.
LINTEL_AI_MODEL=gpt-6-2-sol
# Ordered free fallbacks used on rate limits, timeouts, empty replies and
# provider errors. Leave unset to try the rest of the free list.
LINTEL_AI_FALLBACK_MODELS=gpt-6-1-sol,gpt-6-1-terra,gpt-6-luna
# LINTEL_AI_API_KEY=coa_...
# Stream assistant text as it arrives (default true).
LINTEL_AI_STREAM=true
# Per-attempt timeout before trying the next free model (ms).
LINTEL_AI_ATTEMPT_TIMEOUT_MS=60000
# Maximum tool rounds per message.
LINTEL_AI_TOOL_ROUNDS=6
# Assistant messages per authenticated account per local calendar day.
LINTEL_AI_DAILY_MESSAGES=5
# Timezone used until an account records its own (IANA name).
LINTEL_DEFAULT_TIMEZONE=UTC
# Chat attachments: stored in full, never clipped into the model's prompt.
LINTEL_AI_MAX_ATTACHMENT_KB=2048
LINTEL_AI_MAX_ATTACHMENTS=4
LINTEL_AI_FEEDBACK_URL=https://coarena.ai/api/v1/feedback

# --- Storage -----------------------------------------------------------------------------------
# Where uploads (CSV files, chat attachments), backup archives and Tabbycat
# tournament media are kept.
#   local — inside LINTEL_DATA_DIR. Simple, and what existing installations use.
#   s3    — any S3-compatible bucket, including Neon Object Storage. Files
#           survive a host restart that empties the disk. Django media is
#           isolated under a per-tournament prefix in the same bucket.
LINTEL_STORAGE_DRIVER=local
# S3-compatible settings (AWS_* names are accepted as fallbacks).
# LINTEL_S3_ENDPOINT=https://<storage-endpoint>
# LINTEL_S3_REGION=<region>
# LINTEL_S3_BUCKET=lintel
# LINTEL_S3_ACCESS_KEY_ID=
# LINTEL_S3_SECRET_ACCESS_KEY=
# Optional key prefix for every object, e.g. production.
# LINTEL_STORAGE_PREFIX=

# --- Payments (Paystack) -----------------------------------------------------------------------
# NGN Weekly and Monthly subscriptions use Paystack Checkout. Set the secret
# key for API calls and the webhook secret for signed webhook verification.
# Use test-mode keys in staging; live keys belong only in production.
# PAYSTACK_SECRET_KEY=sk_live_...
# PAYSTACK_PUBLIC_KEY=pk_live_...
# PAYSTACK_WEBHOOK_SECRET=whsec_...
# Point the Paystack dashboard webhook at:
#   https://<your-public-site>/api/webhooks/paystack
# Events used: charge.success, subscription.create, subscription.disable,
# subscription.not_renew, invoice.payment_failed, direct_debit.authorization.*

# --- Transactional email (verification and password recovery) ---------------------------------
# Resend HTTP API. Both RESEND_API_KEY and LINTEL_EMAIL_FROM are required for
# verification/reset email delivery. If either is missing, Lintel reports that
# email is not configured instead of pretending an email was sent.
# LINTEL_EMAIL_PROVIDER=resend
# RESEND_API_KEY=re_...
# LINTEL_EMAIL_FROM=Lintel <no-reply@your-verified-domain>
# LINTEL_EMAIL_REPLY_TO=
# Optional public URL used in email links. Defaults to LINTEL_BASE_URL.
# LINTEL_EMAIL_BASE_URL=

# --- Support page ------------------------------------------------------------------------------
# The public /support page uses the existing Paystack support-payment link
# (https://paystack.shop/pay/supp-lintel) from src/shared/support.ts. Optional:
# override the external link with another verified support page. Voluntary
# support does not purchase or extend a subscription.
# LINTEL_SUPPORT_URL=

# --- Tournament hostnames ----------------------------------------------------------------------
# Every tournament is also served at <slug>.<domain>. The wildcard must point at
# the frontend project, and the frontend must rewrite `/` on those hosts to the
# API (see vercel.json). Default: lintel.goldens.dev.
# LINTEL_TOURNAMENT_DOMAIN=lintel.goldens.dev

# --- Community --------------------------------------------------------------------------------
# Discord invitation shown on the home page, footer and support page. Only an
# https invitation on discord.gg or discord.com/invite is accepted.
# LINTEL_DISCORD_INVITE_URL=https://discord.gg/wCGzg6dBP

# --- Hosting mode (Tabbycat tournaments) -------------------------------------------------------
# Lintel's own metadata needs its own PostgreSQL database (LINTEL_APP_DATABASE_URL).
# The LINTEL_PG_* settings below are for tournament databases.
# Hosting Tabbycat tournaments does: each tournament gets its own PostgreSQL
# database, and Lintel provisions roles and databases on demand.
#
# If PostgreSQL is reachable, hosting works. If it is not, Lintel keeps running
# (sign up, sign in, manage your account and your instance records), and only
# the hosting path reports clearly that PostgreSQL is required.
#
# Quick local hosting mode (one machine, trust-based, no explicit admin password):
LINTEL_PG_HOST=127.0.0.1
LINTEL_PG_PORT=5432
LINTEL_PG_USER=lintel
# Password for that role. On a cluster Lintel owns it is derived from
# LINTEL_SECRET_KEY; on a managed cluster set the existing role's password here.
# LINTEL_PG_PASSWORD=
# Set to false on a managed cluster (Neon, Supabase, ...) which already has
# roles and does not allow creating a SUPERUSER.
# LINTEL_PG_CREATE_ROLE=true
# Optional superuser connection used for provisioning (role/database creation).
# When unset, Lintel provisions over the local peer-auth socket as the
# `postgres` OS user via sudo (so the host needs passwordless `sudo -u postgres`).
# LINTEL_PG_ADMIN_USER=postgres
# LINTEL_PG_ADMIN_HOST=/var/run/postgresql
# LINTEL_PG_ADMIN_PORT=5432
# LINTEL_PG_ADMIN_PASSWORD=
# LINTEL_PG_ADMIN_DB=postgres

# --- Local files-only mode (no PostgreSQL reachable) ------------------------------------------
# When PostgreSQL is genuinely unavailable, set this so Lintel declares hosting
# unavailable itself instead of waiting or crashing.
# LINTEL_HOSTING_AVAILABLE=false
```

The shared `lintel` application role's password is derived from the master key
(`LINTEL_SECRET_KEY`), so changing the master key re-provisions it
automatically on the next boot in hosting mode.

## Two ways to run Lintel

Lintel has two practical modes, and they are intentionally different:

### 1. Lintel-only mode (no tournament PostgreSQL)

Lintel's own metadata — your account, your instances, jobs, backup metadata,
settings — lives in its own PostgreSQL database, configured with
`LINTEL_APP_DATABASE_URL`. This is required in every mode; without it the server
refuses to start. In this mode you can sign up, sign in and manage your account
and instance records without a tournament cluster.

What this mode does **not** do: host live Tabbycat tournaments. Each Tabbycat
tournament needs its own PostgreSQL database (`LINTEL_PG_*`), and Tabbycat's
models and migrations are PostgreSQL-only (ArrayFields, JSONB, extensions).

When hosting is unavailable, Lintel says so clearly on the home page, the
system-status page, and when someone tries to create a tournament: the request
is still recorded, but it is not deployed, and the error is a clear message
rather than an internal server error.

Use this mode when you cannot or do not want to run PostgreSQL on the host —
for example as a portable admin tool against an existing data directory, or as
a staging surface before PostgreSQL is available.

### 2. Hosting mode (Tabbycat tournaments)

When PostgreSQL is reachable, Lintel provisions one PostgreSQL database per
tournament and runs the tournament's own gunicorn process, one process and one
database per tournament, behind the authenticated `/t/<slug>/` proxy.

You can run this mode in two ways:

- **Local trust mode:** a single machine where `sudo -u postgres` works, and
  `LINTEL_PG_HOST`/`LINTEL_PG_PORT`/`LINTEL_PG_USER` point at the same cluster.
  Lintel provisions the shared application role over that connection.
- **Explicit admin connection:** set `LINTEL_PG_ADMIN_USER`/`LINTEL_PG_ADMIN_HOST`/
  `LINTEL_PG_ADMIN_PORT`/`LINTEL_PG_ADMIN_PASSWORD`/`LINTEL_PG_ADMIN_DB` and
  Lintel provisions over that connection instead of relying on local `sudo -u postgres`.

### Which mode am I in?

Check `/api/hosting/status` or `/api/admin/system`. If `hostingAvailable` is
`false`, Lintel only runs in Lintel-only mode and hosting is unavailable until
PostgreSQL is reachable or an explicit admin connection is configured.

## Host prerequisites

## Storage, restarts and readiness

`LINTEL_STORAGE_DRIVER=s3` moves uploads and backup archives to an
S3-compatible bucket; `local` (the default) keeps them under `LINTEL_DATA_DIR`.
`GET /api/health` is liveness, `GET /api/health/ready` reports the metadata
database, the object store and whether tournament PostgreSQL is reachable, and
`GET /api/instances/:id/diagnostics` reports one tournament. On `SIGTERM`
Lintel drains running jobs (up to 8 seconds) and requeues what did not finish;
the next boot restarts tournaments whose process died and marks ones whose
files are gone as needing a redeploy.

See `docs/storage.md` and `docs/deployment.md`.

The hosting engine provisions real Tabbycat processes, so the host needs:

| Tool  | Purpose                                                        |
| ----- | -------------------------------------------------------------- |
| PostgreSQL 13+ | Instance databases (server + `psql`/`pg_dump`/`pg_restore` client tools). Tabbycat's models and migrations are PostgreSQL-only. |
| `uv`  | Installs/manages the Python 3.11 runtime Tabbycat requires      |
| `git` | Clones the official Tabbycat repository (mirrored and cached)  |
| `node`/`npm` | Builds Tabbycat's front-end assets (once per version)    |
| `tar` | Packs and restores backup archives                              |
| `sudo` as `postgres` | Local provisioning default. Set `LINTEL_PG_ADMIN_*` to use an explicit admin connection instead |

Run `bun run create-admin -- <email> <password>` to create an administrator
account explicitly. Lintel ships no default admin credentials. The first
registered account also becomes an administrator.

## Panel deployment checklist

The repository is a Bun application, so a Python-oriented panel must still
provide Node.js/npm. Install dependencies once from the repository directory:

```bash
npm install --include=dev
```

Use this Startup Command:

```bash
bash scripts/panel-start.sh
```

The server binds to `0.0.0.0` and reads `PORT` first, then `SERVER_PORT`, then
`LINTEL_PORT`. `SERVER_IP` or `P_SERVER_IP` is used only for diagnostic output;
it is never treated as proof of public reachability. Set
`LINTEL_PUBLIC_HOSTNAME` only when the panel or reverse proxy provides a real
hostname. The exact public URL is then `scheme://hostname:port`, unless the
panel terminates TLS or maps the allocation through a different external port.

`LINTEL_DATA_DIR` holds the Tabbycat source and virtual environments,
per-instance data and media, logs, and staging files. It is rebuildable, so a
panel that loses it only needs a redeploy — accounts, tournaments and job
history are in PostgreSQL. A panel allocation alone
does not guarantee persistence across container recreation.

The panel also needs PostgreSQL 13+, its client tools, `uv`, Python 3.11,
Git, Node.js/npm, `tar`, and either passwordless `sudo -u postgres` access or
the explicit `LINTEL_PG_ADMIN_*` connection variables for hosting. No external
managed database is substituted for PostgreSQL, and the hosting mode does not
run without it.
