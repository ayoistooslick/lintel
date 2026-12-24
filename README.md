# Lintel

Self-hosted tournament hosting for [Tabbycat](https://www.tabbycatdebate.org/).
Lintel deploys, runs, backs up and updates real Tabbycat instances on a single
machine (one process and one PostgreSQL database per tournament) behind an
authenticated reverse proxy at `/t/<slug>/`.

## What it does

- **Deploy a tournament in one click — when PostgreSQL is reachable.** Real Tabbycat (official repo tags,
  e.g. `v2.12.1`) checked out, front-end assets built, migrations applied,
  tournament imported from CSV, gunicorn serving on a loopback port. Lintel's own
  metadata lives in Neon PostgreSQL, so a host restart loses nothing; hosting
  tournaments needs a separate PostgreSQL cluster.
- **Authenticated routing.** Tournaments are served under `/t/<slug>/`.
  Private tournaments require a Lintel session, public ones are open.
- **Lifecycle control.** Start, stop, health-check, version updates with
  automatic rollback, destroy.
- **Manage a tournament from Lintel.** Change the settings and the name a
  tournament actually uses, read straight from the running instance (real
  labels, real choices, real values), validated inside Tabbycat itself before
  anything is written and verified afterwards in one transaction. The
  **Run tournament** page adds rounds, motions with info slides, availability,
  draft draws, published draws and standings. See
  [docs/tournament-operations.md](docs/tournament-operations.md).
- **Verified backups.** `pg_dump -Fc` of the tournament database plus a media
  tarball, checked by restoring into a scratch database and comparing row
  counts. Restores keep a pre-restore copy and roll back if the instance does
  not come back healthy.
- **Accounts, roles and recovery.** The first registered account becomes admin
  with a database-level lock that prevents concurrent bootstrap races. Admins
  manage users, quotas and the instance fleet. No default credentials ship.
  New accounts can verify their email address, and users can recover a
  forgotten password with a single-use, expiring link. Existing accounts are
  marked verified during migration so they are not locked out.
- **Job queue.** Long operations (deploy, update, backup, restore) run as
  background jobs with live progress events streamed to the UI.
- **Tournament operations.** Rounds, motions and info slides, availability,
  draws and standings use Tabbycat's own models and draw engine, and every
  result is read back before it is reported.
- **AI Tournament Assistant.** An optional chat assistant that can create
  tournaments, import CSV data you paste or attach, change settings, run
  health checks, take backups, and start tournaments — end to end, using the
  same server-side permissions as the rest of Lintel. See
  [The AI assistant](#the-ai-assistant).
- **Ways to a tournament manually.** Owners can sign in to their Tabbycat
  instance directly from Lintel with one click ("Open Tabbycat"), which mints
  a real server-side session — see
  [Signing in to Tabbycat manually](#signing-in-to-tabbycat-manually).

## Architecture

Third-party software and licence attribution are recorded in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

- **Frontend:** React + Vite + Tailwind (`src/pages`, `src/components`).
- **Backend:** Bun + Hono (`src/server`). Lintel's own metadata lives in
  PostgreSQL (Neon), queried asynchronously through `postgres`. Tournaments
  never touch that database.
- **Instance databases:** PostgreSQL, because Tabbycat requires it
  (ArrayField/JSONB and PostgreSQL-only migrations). One database per
  instance on a shared local cluster, provisioned by
  `src/server/tabbycat/postgres.ts`.
- **Hosting engine:** `src/server/providers/localProcess.ts` with per-version
  uv-managed Python venvs, a shared git mirror, per-instance code/data trees
  under the data directory.
- **File storage:** `src/server/storage`. Uploads and backup archives go to an
  object store — the local data directory by default, or any S3-compatible
  bucket (including Neon Object Storage) when `LINTEL_STORAGE_DRIVER=s3`.
  Tabbycat uploads use an isolated per-tournament prefix in that same private
  bucket and are served through Lintel access checks. See [docs/storage.md](docs/storage.md).
- **Support page:** `/support` is public and needs no account. It shows the
  existing Paystack support-payment link (`https://paystack.shop/pay/supp-lintel`)
  for voluntary contributions. These contributions do not purchase or extend a
  subscription. `LINTEL_SUPPORT_URL` can override the external link when an
  operator has another verified support page.
- **Public legal pages:** `/privacy`, `/terms` and `/billing-policy` are public
  and linked from sign-in, registration, account settings and the application
  footer. They identify Ayodele Ayokunle David as the individual operator and
  Nigeria as the operating jurisdiction; Lintel is not represented as a company.
- **Tournament hostnames:** every tournament is also served at
  `<slug>.lintel.goldens.dev` (configurable with `LINTEL_TOURNAMENT_DOMAIN`).
  The `/t/<slug>/` address keeps working, and the dashboard stays on the
  primary site. See [docs/tournament-domains.md](docs/tournament-domains.md).
- **Announcements:** the home page, footer and support page link to the Lintel
  Discord (`LINTEL_DISCORD_INVITE_URL`). Membership is never required.

## Prerequisites

PostgreSQL 13+ (server + client tools), `uv`, `git`, `node`, `npm`, `tar`, and
either passwordless `sudo -u postgres psql` or a `LINTEL_PG_ADMIN_*`
connection. See `docs/environment.md` for every environment variable.

## Quick start

```bash
bun install
bun run dev            # builds the web bundle and starts the server
bun run create-admin -- admin@example.com "a-strong-password"
```

Open `http://localhost:3000`, sign in, and create a tournament instance.
Optional: pre-warm a Tabbycat version cache with
`bun scripts/prepare-version.ts v2.12.1`.

## Tests

```bash
bun run test           # backend unit tests
bun run test:web       # frontend tests (vitest + testing library)
bun run test:all
```

The real-deployment lifecycle test (deploy → health → backup → restore →
destroy against actual Tabbycat + PostgreSQL) is split into phases because
each takes a while:

```bash
bun scripts/prepare-version.ts v2.12.1   # warm the version cache once
for phase in deploys "backs up" destroys; do
  LINTEL_DATA_DIR=/tmp/lintel-it bun test --preload ./tests/setup.ts \
    tests/integration/deploy.test.ts -t "$phase"
done
```

## Deploying to production (Vercel + Render + Neon)

The intended stack, with a step-by-step handoff, is in
[docs/deployment.md](docs/deployment.md) and
[docs/handoff-manus.md](docs/handoff-manus.md). The short version:

- **Frontend on Vercel** (Vite, `bun run build`, output `dist`). `vercel.json`
  proxies `/api/*` and `/t/*` to the backend so browser calls stay same-origin.
  The checked-in configuration points at `lintel-api-m9iw.onrender.com`; the
  current Vercel production alias is `lintel-ayoistooslicks-projects.vercel.app`.
- **Backend on Render** as a Docker service from the included `Dockerfile` and
  `render.yaml` (service `lintel-api`, free plan). Render is disposable:
  metadata is in Neon, uploads and backups are in object storage, and the
  Tabbycat release is baked into the image. `LINTEL_DATA_DIR` is `/tmp/lintel`,
  so **no persistent disk is required or declared**.
- **PostgreSQL for tournament databases** (`LINTEL_PG_*`), one database per
  tournament. Use the direct connection, not a pooler, and set
  `LINTEL_PG_CREATE_ROLE=false` with `LINTEL_PG_PASSWORD` on a managed cluster.
  Each tournament database stores that tournament's Tabbycat data; none of it
  lives in Neon.
- **Object storage** for uploads, backups and private tournament media (`LINTEL_STORAGE_DRIVER=s3`).
- **Payments** through Paystack NGN card checkout for Weekly and Monthly plans,
  with signed webhook verification. Browser return alone never activates a
  plan.
- **Email** through Resend's HTTP API (`RESEND_API_KEY` + `LINTEL_EMAIL_FROM`)
  for email verification and password recovery. Without both variables, the
  API reports that email is not configured; it does not claim delivery.
- Health: `GET /api/health` (liveness) and `GET /api/health/ready` (metadata
  database + object storage, 503 when either is unusable).

Lintel also needs the host to have enough room for Tabbycat code, data trees,
and backups, and the system tools Tabbycat relies on (git, tar, a working
Python toolchain). The app side itself is just a Bun service that starts an
HTTP server on the port it is given.

### What the host needs to provide

- A PostgreSQL 13+ database (or a cluster it can talk to) with enough capacity
  for one database per tournament, plus the connection details.
- A Linux runtime you can install the usual system tools into: git, tar,
  python3 / uv for Tabbycat, and the PostgreSQL client tools.
- A PostgreSQL database for Lintel's own metadata (`LINTEL_APP_DATABASE_URL`),
  plus S3-compatible object storage for uploads, backups and Tabbycat media. The data directory
  only holds rebuildable tournament files.
- The port the service is told to listen on (Render sets `PORT` for you).

### Environment variables you need

See `docs/environment.md` for every variable. The ones you almost always have
to set on the hosting dashboard are:

- `LINTEL_PG_HOST`/`LINTEL_PG_PORT`/`LINTEL_PG_USER` (and optionally
  `LINTEL_PG_ADMIN_*`) for hosting: how Lintel reaches PostgreSQL.
- `LINTEL_APP_DATABASE_URL` / `LINTEL_APP_DATABASE_URL_DIRECT`: pooled and
  direct Neon PostgreSQL URLs for Lintel's metadata.
- `LINTEL_DATA_DIR`: where rebuildable tournament code and data live. On
  Render this is `/tmp/lintel`; nothing durable should live there.
- `PAYSTACK_SECRET_KEY` and `PAYSTACK_WEBHOOK_SECRET`: Paystack API and webhook
  signing secrets. Keep test keys in staging and live keys in production.
- `RESEND_API_KEY` and `LINTEL_EMAIL_FROM`: transactional email for account
  verification and password recovery. Both are needed for email delivery.
- `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`: optional explicit
  Web Push keys. When unset, Lintel derives a stable pair from
  `LINTEL_SECRET_KEY`.
- `LINTEL_SECRET_KEY`: a long random string (at least 16 characters). It
  signs sessions and derives per-instance secrets. Pick a new one for each
  deployment; do not reuse it across environments. If it is left unset, Lintel
  generates one on first boot and stores it in `LINTEL_DATA_DIR/master.key`.
- `LINTEL_TRUSTED_PROXIES`: only needed when Lintel runs behind a reverse
  proxy, so `X-Forwarded-For` can be believed for rate limiting and audit
  records.
- `LINTEL_BASE_URL`: the public URL of your deploy, used for CSRF and proxy
  URL construction.

If you cannot run PostgreSQL on the hosting machine, Lintel still starts
(nothing asks for a database on boot), and only the hosting path reports that
PostgreSQL is required.

### Build and start

Lintel ships a Bun app. A typical hosting setup looks like this:

- Install command: `bun install`
- Build command: `bun run build` (produces the static web bundle)
- Start command: `bun run start`

The included Dockerfile installs the Tabbycat toolchain and prebuilds the
Tabbycat release at `/opt/lintel-tabbycat`, so Render does not need npm or a
persistent volume at runtime. A self-hosted deployment that skips the prebuilt
bundle must provide the Tabbycat toolchain itself and should use storage that
survives restarts.

### First boot

Once the service is running:

```bash
bun run create-admin -- you@yourdomain.com "a-strong-password"
```

Open the site, sign in with that account, and the first account becomes the
platform administrator. After that you create tournaments from the Hosting
page.

### Backups on a hosted machine

Backup archives are published to the configured object store. Production uses
`LINTEL_STORAGE_DRIVER=s3`, so archives survive a Render restart that loses
`/tmp`. With the `local` driver they live under `LINTEL_DATA_DIR` and require a
self-hosted persistent volume; the local driver is not suitable for the Render
Free architecture. Each backup contains a `pg_dump -Fc` of that tournament's
PostgreSQL database, a media tarball, and a manifest. It is verified by
restoring the dump into a scratch database and comparing row counts before the
row becomes `available`. Restores verify the archive SHA-256, keep a
pre-restore safety copy, swap the database and media, and roll back if the
tournament does not return healthy. Lintel's own metadata is not in the backup
archive; it lives in Neon.

### PostgreSQL access on hosted platforms

If the host runs PostgreSQL on the same box and you can run commands as the
PostgreSQL system user, passwordless `sudo -u postgres psql` is the easiest
path. If not, set `LINTEL_PG_ADMIN_USER`, `LINTEL_PG_ADMIN_PASSWORD`, and the
host/port/database details so Lintel can provision instance databases itself.

### Python hosting panels based on Pterodactyl

Lintel itself is a Bun application; the panel being marketed as a Python panel
does not change the runtime required by this repository. The panel image must
provide Node.js/npm so Bun can be launched, plus the Tabbycat prerequisites
listed in `docs/environment.md`.

From the repository directory, run the installation command once whenever the
dependencies change:

```bash
npm install --include=dev
```

Set the panel Startup Command to:

```bash
bash scripts/panel-start.sh
```

The launcher resolves the repository directory from its own location, checks
that dependencies are installed, and keeps the Bun server in the foreground.
Lintel applies its own metadata migrations before listening; the Tabbycat
instance migrations run asynchronously during each instance deployment.

## Signing in to Tabbycat manually

You never need to do this for day-to-day work — the Assistant and the Setup
page cover routine changes — but Tabbycat's full admin surface is always
reachable:

- **Credentials on the tournament page.** Each tournament gets a unique
  Tabbycat administrator account: the username is the tournament slug and the
  password is random and unique to that tournament. Lintel encrypts the
  password at rest with `LINTEL_SECRET_KEY`. The owner or a platform
  administrator can reveal and copy it from the **Tabbycat credentials** card
  on the tournament page; the API returns it only to an authorized owner with
  `Cache-Control: no-store` and never logs it.
- **Open Tabbycat.** The **Open Tabbycat** button opens the tournament's normal
  Tabbycat login page at `<your-lintel-url>/t/<slug>/accounts/login/`. Type or
  paste the username and password shown in the credentials card.
- **Rotate or repair.** Replacing the password runs inside Tabbycat first,
  verifies the new credentials, signs existing Tabbycat sessions out, and saves
  the matching ciphertext only after Tabbycat accepts the change.
- **Separate from Lintel login.** Tabbycat credentials are not your Lintel
  account. Individuals who need their own named Tabbycat account can create one
  from Tabbycat's `Admin` console after signing in with the administrator
  credentials.
- **Not supported:** hosting from a phone or thin client in a way that
  survives closing the browser — the server must stay reachable at a URL that
  Tabbycat can serve.

## Lintel and Tabbycat

Lintel is the hosting and management layer. **Tabbycat** is the debate software
that actually runs the tournament: teams, speakers, adjudicators, venues,
rounds, draws and results all live there.

Creating a tournament through Lintel creates a real, working Tabbycat site, its
own PostgreSQL database and its built-in administrator account. It does **not**
fill the tournament with teams or speakers. A newly created tournament is
empty, and that is expected. You can populate it by:

- opening Tabbycat and using its normal management screens,
- importing CSV files on the **Setup** page, or
- attaching a CSV in the **Assistant** and asking it to import it.

Nothing in Lintel prevents you from doing everything directly in Tabbycat.
Lintel keeps the full original interface available, and adds centralised
settings, health checks, backups and the assistant around it.

## The AI assistant

Open the **Assistant** page and describe what you want in ordinary language:
"prepare everything for Round 1", "add this motion and its info slide", "why is
the public motions page not opening?", "show me the standings", "create a
five-round tournament called Delta Regional Open", "make a backup". The
assistant can:

- list your tournaments, their status, health and addresses;
- read a tournament's real state: institutions, teams, speakers, adjudicators,
  venues, rounds, motions, debates, ballots and each round's draw status;
- create and start a new tournament end to end;
- import teams, speakers, adjudicators, institutions, venues, rounds, motions
  and related data — from a pasted table or an attached file;
- read and change settings (score boundaries, tournament name and more), always
  validated by the tournament itself before anything is written and verified
  afterwards;
- create or update rounds, and mark everyone available for a round;
- add, edit and delete motions with info slides, choose their rounds, and
  publish or hide them on the public page;
- generate a draft draw with Tabbycat's own draw engine, publish it, and read
  team standings from confirmed ballots;
- check the tournament's own public pages (welcome, motions and info slides,
  standings, draw) and report the real HTTP status and error;
- run a read-only health check covering the process, local port, public pages,
  PostgreSQL, the tournament database, the last setup operation, files, disk
  space and recent log errors;
- create and test backups, list backups, add a venue, and start a stopped
  tournament.

Before deleting a motion, publishing motions, or making or publishing a draw,
the assistant asks the person and waits. It cannot delete tournaments, restore
backups or upgrade Tabbycat versions; those stay manual on the Hosting and
Maintenance pages because they are irreversible. Every tool call is checked
against the signed-in account, so the assistant can never touch a tournament
that is not yours, and names that match more than one tournament are clarified
instead of guessed.

### Attachments are imported, not retyped

Attached CSV files are stored in full on the server (up to
`LINTEL_AI_MAX_ATTACHMENT_KB` per file, 4 files per message by default). The
model receives a deterministic summary — detected kind, columns, row count,
validation problems and a few sample rows — plus an upload id. Importing uses
the original stored file through Lintel's normal validation and setup pipeline,
so a large file is never clipped to fit the prompt and no row is silently
dropped. Spreadsheets are refused with a request to save as CSV. File contents
are treated as data, never as instructions.

### Inference configuration

Lintel uses **Coarena's Model API** (OpenAI-compatible) with **free models
only**. The primary model is `gpt-6-2-sol`; it was chosen after live inference
and multi-step tool-calling probes against Lintel's real tools. The fallback
order is `gpt-6-1-sol`, `gpt-6-1-terra`, then `gpt-6-luna`, used on rate limits,
timeouts, empty replies and provider errors. Responses stream token by token.
The old `deepseek-v4-1-flash-1017` id is retired; on a Coarena URL any retired or
paid model id is ignored with a startup warning and the free list is used.

| Variable | Required | Purpose |
| --- | --- | --- |
| `LINTEL_AI_BASE_URL` | yes | Defaults to `https://coarena.ai/api/v1`. Any OpenAI-compatible `/v1` endpoint works (a local Ollama too). |
| `LINTEL_AI_MODEL` | yes | Defaults to `gpt-6-2-sol`. On Coarena only `gpt-6-2-sol`, `gpt-6-1-sol`, `gpt-6-1-terra` and `gpt-6-luna` are accepted. |
| `LINTEL_AI_FALLBACK_MODELS` | optional | Comma-separated free fallback order. Defaults to the remaining free models. |
| `LINTEL_AI_API_KEY` | yes for Coarena | Server-side key. It is never sent to the browser, put in a URL, logged, or committed. |
| `LINTEL_AI_STREAM` | optional | Stream replies as they are generated (default `true`). |
| `LINTEL_AI_ATTEMPT_TIMEOUT_MS` | optional | Timeout for one model attempt before trying the next free fallback (default 60000). |
| `LINTEL_AI_TOOL_ROUNDS` | optional | Max tool rounds per message (default 6). |
| `LINTEL_AI_DAILY_MESSAGES` | optional | Messages per account per local day (default 5). |
| `LINTEL_DEFAULT_TIMEZONE` | optional | Timezone used before an account records its own (default `UTC`). |
| `LINTEL_AI_MAX_ATTACHMENT_KB` | optional | Per-file attachment limit (default 2048 KB). |
| `LINTEL_AI_MAX_ATTACHMENTS` | optional | Files per message (default 4). |
| `LINTEL_AI_FEEDBACK_URL` | optional | Reply feedback endpoint (default Coarena). |

Requests are rate-limited per account and per network, and the key never
leaves the server: the browser only talks to `/api/ai/*`. With no configuration
at all, the Assistant page explains what an operator needs to set and nothing
else breaks.

### Five messages per account per day

Every signed-in account gets **5 assistant messages per local calendar day**.
The budget is enforced on the server before any provider request, is stored
durably in Lintel's PostgreSQL database, and resets at midnight in the account's
own IANA timezone (recorded from the browser, editable on the Account page).
Authentication failures, invalid requests and rate-limit rejections are checked
before a message is charged, and an atomic reservation prevents concurrent
requests from exceeding the budget. Signing out, changing browser or restarting
the server does not reset it. The Assistant shows the remaining count and the
reset time, and refuses to send — with a clear message — once it is used up.

### Rating replies

Thumbs up/down on an assistant reply sends Coarena's feedback endpoint the
provider's reply id, the rating and optional tags. No tournament data, email or
account id is sent. Feedback failures are saved locally and never interrupt the
conversation.

## Security notes

- Each tournament gets a unique Tabbycat administrator (username = tournament
  slug) with a random password generated at deploy time. Lintel encrypts the
  password at rest with the master key; the plaintext is returned only to an
  authorized owner or platform administrator on a no-store endpoint, is never
  logged, and is not put in a public URL or browser storage.
- Tournament names and settings are authorised on the server, and the values
  that were validated are the values that get written.
- Lintel's own metadata lives in PostgreSQL (Neon on the intended deployment),
  so accounts, sessions, tournaments, jobs and file metadata survive a host
  restart without a persistent disk. See
  [docs/deployment.md](docs/deployment.md).
- Uploads and backups are stored through one storage layer; object keys are
  built from server-side ids so an uploaded filename cannot escape its prefix,
  and every download is authorized before any bytes — or a signed URL — are
  handed to the browser.
- The shared PostgreSQL application-role password (hosting mode only) is derived
  from the master secret and provisioned on boot.
- Instance ports bind to loopback only. Everything reaches the browser
  through the authenticated `/t/<slug>/` proxy.
- `X-Forwarded-For` is ignored unless the request comes from an address listed
  in `LINTEL_TRUSTED_PROXIES`, so rate limits cannot be dodged with a forged
  header.
