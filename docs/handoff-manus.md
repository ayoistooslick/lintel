# Deployment handoff: Manus

This is the practical checklist for putting Lintel online. It contains no
secret values — every credential is entered in the hosting dashboard.

## Repository

- **Repository:** `https://github.com/ayoistooslick/lintel`
- **Branch:** `main`
- **Monorepo layout:** frontend and backend share one repository and one
  `package.json`. There is no separate backend root.

| Part | Project root | Build | Start |
| --- | --- | --- | --- |
| Frontend (Vercel) | `/` (repository root) | `bun run build` → `dist` | static |
| Backend (Render, Docker) | `/` (`Dockerfile`) | `bun install --frozen-lockfile && bun run build` (in the image) | `bun src/server/index.ts` |

Vercel config: `vercel.json`. Render blueprint: `render.yaml`. Container:
`Dockerfile` + `.dockerignore`.

## 1. Prerequisites to decide first

1. **A Neon PostgreSQL database for Lintel's metadata.** Accounts, sessions,
   tournaments, jobs and file metadata live there, so Render needs no disk.
   Set `LINTEL_APP_DATABASE_URL` (pooled) and
   `LINTEL_APP_DATABASE_URL_DIRECT` (migrations).
2. **A PostgreSQL instance for tournament databases**, reachable from Render,
   with a role that can create databases and run `pg_dump`/`pg_restore`. This is
   required for hosting tournaments; sign-in and the dashboard work without it.
3. **An S3-compatible bucket** (Neon Object Storage or equivalent) for uploads
   and backups. Production refuses `LINTEL_STORAGE_DRIVER=local`.

See `docs/deployment.md` §1 for why these are not optional.

## 2. Deploy the backend on Render

1. Create a Web Service from the repository, runtime **Docker** (or use the
   `render.yaml` blueprint, service name `lintel-api`, free plan).
2. Use **no persistent disk**. `render.yaml` sets `LINTEL_DATA_DIR=/tmp/lintel`.
   Durable state is in Neon and S3-compatible storage; the image contains the
   prebuilt Tabbycat release at `/opt/lintel-tabbycat`.
3. Health check path: `/api/health`.
4. Set the environment variables in §5 (Render dashboard → Environment).
5. Deploy. The image installs `git`, `tar`, Python 3.11 tooling, `uv`,
   `postgresql-client`, Node/npm — Tabbycat's prepare step needs all of them.
6. The current service hostname is `lintel-api-m9iw.onrender.com` (the Vercel
   rewrite already points at it). If you create a different service, update
   `vercel.json` to the new hostname.

## 3. Deploy the frontend on Vercel

1. Import the repository; framework **Vite**, root directory `/`.
2. Install `bun install`; build `bun run build`; output `dist`. `vercel.json`
   already holds these settings and rewrites `/api/*` and `/t/*` to
   `lintel-api-m9iw.onrender.com` (the current Render service).
3. Deploy. The current production alias is
   `https://lintel-ayoistooslicks-projects.vercel.app`.
4. Set `LINTEL_BASE_URL` on Render to the exact public browser origin (the
   Vercel production alias or custom domain) and redeploy the backend.
   Sessions, email links and the CSRF check all use this value.

## 4. Database setup

### Lintel metadata

Automatic. On boot Lintel applies its PostgreSQL migrations under an advisory
lock. An existing SQLite file can be moved with
`bun scripts/import-sqlite.ts --apply`, which is additive and rerunnable.

### Tournament PostgreSQL

Lintel creates one database per tournament (`lintel_<instanceId>`) on the
cluster at `LINTEL_PG_*`, and a shared login role.

**Cluster you control** (e.g. a managed PostgreSQL with a superuser role):

```bash
LINTEL_PG_HOST=<direct host>
LINTEL_PG_PORT=5432
LINTEL_PG_USER=lintel
LINTEL_PG_ADMIN_USER=postgres
LINTEL_PG_ADMIN_HOST=<direct host>
LINTEL_PG_ADMIN_PORT=5432
LINTEL_PG_ADMIN_PASSWORD=<admin password>
LINTEL_PG_ADMIN_DB=postgres
```

Lintel creates the `lintel` role with a password derived from
`LINTEL_SECRET_KEY`.

**Managed provider with an existing role** (Neon, Supabase, …):

```bash
LINTEL_PG_HOST=<direct host, not the pooler>
LINTEL_PG_PORT=5432
LINTEL_PG_USER=<existing role that can CREATE DATABASE>
LINTEL_PG_PASSWORD=<that role's password>
LINTEL_PG_CREATE_ROLE=false
LINTEL_PG_ADMIN_USER=<same role>
LINTEL_PG_ADMIN_HOST=<direct host>
LINTEL_PG_ADMIN_PORT=5432
LINTEL_PG_ADMIN_PASSWORD=<same password>
LINTEL_PG_ADMIN_DB=postgres
```

Verify with `GET /api/health/ready` → `hostingDatabase: true`, then create one
tournament end to end. **Unverified:** tournament-database provisioning on Neon
has not been run; managed roles are not superusers and `CREATE DATABASE`
behaviour must be checked live. If it fails, use a cluster where the role can
create databases.

## 5. Environment variables (Render)

Required:

| Name | Value |
| --- | --- |
| `LINTEL_BASE_URL` | The Vercel URL, no trailing slash |
| `LINTEL_SECRET_KEY` | A long random string (≥16 chars); `render.yaml` generates one |
| `LINTEL_DATA_DIR` | `/tmp/lintel` (rebuildable; no disk) |
| `PORT` | `3000` (Render may override) |

For hosting tournaments: `LINTEL_PG_HOST`, `LINTEL_PG_PORT`, `LINTEL_PG_USER`,
`LINTEL_PG_PASSWORD`, and either `LINTEL_PG_ADMIN_*` or `LINTEL_PG_CREATE_ROLE=false`
with the admin variables above.

For object storage (`LINTEL_STORAGE_DRIVER=s3`): `LINTEL_S3_ENDPOINT`,
`LINTEL_S3_REGION`, `LINTEL_S3_BUCKET`, `LINTEL_S3_ACCESS_KEY_ID`,
`LINTEL_S3_SECRET_ACCESS_KEY`, optional `LINTEL_STORAGE_PREFIX`. Production
must use `s3`; do not rely on the Render disk.

For payments: `PAYSTACK_SECRET_KEY`, `PAYSTACK_PUBLIC_KEY`,
`PAYSTACK_WEBHOOK_SECRET`. In the Paystack dashboard add webhook URL
`https://<vercel-host>/api/webhooks/paystack`. Use test keys for staging and
live keys only in production.

For account email: `LINTEL_EMAIL_PROVIDER=resend`, `RESEND_API_KEY` and
`LINTEL_EMAIL_FROM` (a sender verified in Resend). Optional `LINTEL_EMAIL_REPLY_TO`
and `LINTEL_EMAIL_BASE_URL`. Without the key and sender, verification and
password recovery endpoints return a clear `email_not_configured` error.

Optional: `VAPID_PUBLIC_KEY` + `VAPID_PRIVATE_KEY` + `VAPID_SUBJECT` for fixed
Web Push keys (otherwise derived from `LINTEL_SECRET_KEY`),
`LINTEL_TRUSTED_PROXIES` (Render's private range, e.g. `10.0.0.0/8`, so per-IP
rate limits and audit addresses are real), `LINTEL_AI_API_KEY` +
`LINTEL_AI_BASE_URL` + `LINTEL_AI_MODEL` for the assistant,
`LINTEL_SUPPORT_URL` to override the support link, `LINTEL_TOURNAMENT_DOMAIN`,
`LINTEL_DISCORD_INVITE_URL`, `LINTEL_MAX_INSTANCES`, `LINTEL_JOB_CONCURRENCY`,
`LINTEL_BACKUP_RETENTION`, `LINTEL_SCHEDULER_ENABLED`, `LINTEL_AUTO_RESTART`.

Full table with purposes: `docs/deployment.md` §6 and `docs/environment.md`.

## 6. Object storage setup

1. Use a Neon project in `aws-us-east-1`, `aws-us-east-2`, `aws-eu-central-1` or
   `aws-ap-southeast-1` (Neon Object Storage is only available there).
2. Create a bucket named `lintel` (or any name; set `LINTEL_S3_BUCKET`).
3. Mint a credential with `storage:read` and `storage:write` on the branch.
4. Set the endpoint, region, bucket and key pair as `LINTEL_S3_*` on Render and
   `LINTEL_STORAGE_DRIVER=s3`.
5. Deploy and confirm `/api/health/ready` reports
   `checks.objectStorage: true` and `checks.storageDriver: "s3"`.
6. Create a backup, download it, delete it.

Details and limits: `docs/storage.md`.

## 7. CORS

No CORS configuration is needed. The browser only talks to the Vercel origin;
`vercel.json` proxies `/api/*` and `/t/*` to Render, so API calls are
same-origin and cookies stay first-party. Set `LINTEL_BASE_URL` to the Vercel
URL so the same-origin check matches. Do not add `Access-Control-Allow-Origin`
headers, and do not call the Render host directly from the frontend.

## 8. Health checks

- Render health check: `/api/health` (liveness; 200 while the process serves).
- Readiness: `/api/health/ready` (503 if the metadata database or object store
  is unusable; `hostingDatabase` reports tournament PostgreSQL separately).
- Per tournament: `/api/instances/:id/diagnostics` in the app (Maintenance
  page), signed in as the owner or an admin.

## 9. Deployment verification

```bash
curl -fsS https://<render-host>/api/health
curl -fsS https://<render-host>/api/health/ready | jq
curl -fsSI https://<vercel-host>/support
```

In the browser, on the Vercel URL:

1. Register the first account (it becomes the administrator).
2. Create a tournament; wait for the deploy job to finish.
3. Upload `teams.csv` and `speakers.csv`, validate, import.
4. Open `/t/<slug>/` and confirm the teams are in Tabbycat.
5. Sign out and back in; confirm the session survives a Render restart.
6. Take a backup, download it, and restore it.
7. Open `/support` and check the button state matches `LINTEL_SUPPORT_URL`.
8. Check the browser console and `GET /api/health/ready` after a redeploy.

## 9a. Rebuilding Ottawa WSDC

Ottawa WSDC failed during the front-end build, before its tournament row was
created. Its record and its PostgreSQL database are still there, and rebuilding
is safe:

1. Deploy the current `main`. The image now contains the prebuilt Tabbycat
   release; confirm it printed `[prebuild] v2.12.1 prebuilt at
   /opt/lintel-tabbycat/v2.12.1` in the Render build log.
2. Open the tournament page. The banner names the stage that failed
   ("Front-end assets prepared") and states that rebuilding is safe.
3. Press **Rebuild**. A previously deployed tournament keeps its database and
   media; this one never completed, so it starts from a clean database.
4. Watch the stage line move through `database → code → dependencies →
   frontend → migrate → static → tournament → start → health`.
5. Confirm `/t/ottawa-wsdc/` answers and the health check passes.

If the image was built before this change, Render has no prebuilt release and
the deployment now stops with an explicit message instead of OOM-killing Node.
Rebuild the image ("Clear build cache & deploy") so the prebuild step runs.

## 9b. Assistant operations

The assistant now returns `202` and an operation id. Verify after deploying:

1. Ask: "Create a tournament for Ottawa WSDC."
2. Lock the phone or switch away while it runs, then return.
3. The page recovers the operation by id and shows the result, or its progress.
4. Send the same message again; it must return the same operation and must not
   create a second tournament.

`GET /api/ai/operations?conversationId=<id>` lists the conversation's history.
A provider failure is reported as a provider problem, a dropped connection as a
connection problem, and a restart as a restart — not as "Failed to fetch".

## 10. Remaining manual work

- Enter the Render environment values; no secret is in the repository.
- Provide tournament PostgreSQL credentials and create one tournament to prove
  provisioning works.
- Create the object storage bucket and credential; keep `LINTEL_STORAGE_DRIVER=s3`.
- Configure Paystack live keys and the webhook URL, then run a small real
  checkout to prove the live account works.
- Configure Resend: verify a sending domain, set `RESEND_API_KEY` and
  `LINTEL_EMAIL_FROM`, then verify a test account end to end.
- Legal pages identify the individual operator, Ayodele Ayokunle David
  (`davidayodele847@gmail.com`), and Nigeria as the operating jurisdiction.
  Lintel is described as an independently operated product, not a company.
- The existing Paystack support link (`https://paystack.shop/pay/supp-lintel`)
  is published on `/support`; `LINTEL_SUPPORT_URL` is only an optional override.
- Optionally set `LINTEL_AI_API_KEY` (Coarena) to enable the assistant.

## 11. Known limitations

- Lintel's metadata is PostgreSQL, so a Render replacement loses no accounts,
  sessions, tournaments or job history.
- A tournament whose files are lost enters `recovering` and is rebuilt from the
  pinned Tabbycat bundle; its database and backup archives are unaffected.
- Render Free still sleeps, and the instance filesystem is disposable. A waking
  service rebuilds tournament files from the image bundle and object storage.
- Neon Object Storage and Neon as a tournament-database host are documented but
  were not exercised live in this environment.
- Tournament processes are children of the backend process: a backend restart
  restarts them, with a short outage.
- Assistant operations survive a lost browser connection and a server
  replacement: they are rows in PostgreSQL and interrupted turns are closed on
  the next boot.
- The Docker image now carries the prepared Tabbycat release (about 1 GB). The
  image build needs enough memory for `npm run build`; Render's build machines
  provide it, but this was not exercised from this environment.
