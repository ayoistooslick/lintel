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
- **Accounts & roles.** First registered account becomes admin. Admins
  manage users, quotas and the instance fleet. No default credentials ship.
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
  bucket (including Neon Object Storage) when `LINTEL_STORAGE_DRIVER=s3`. The
  database keeps ownership, size, checksum and the object key, never the file
  itself. See [docs/storage.md](docs/storage.md).
- **Support page:** `/support` is public and needs no account. It prints the
  OPay account details directly, with copy buttons, and keeps the optional
  external payment page when `LINTEL_SUPPORT_URL` is set.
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
- **Backend on Render** as a Docker service from the included `Dockerfile`.
  Render is disposable: metadata is in Neon and uploads/backups are in object
  storage, so no persistent disk is needed.
- **PostgreSQL for tournament databases** (`LINTEL_PG_*`), one database per
  tournament. Use the direct connection, not a pooler, and set
  `LINTEL_PG_CREATE_ROLE=false` with `LINTEL_PG_PASSWORD` on a managed cluster.
- **Object storage** for uploads and backups (`LINTEL_STORAGE_DRIVER=s3`).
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
  plus S3-compatible object storage for uploads and backups. The data directory
  only holds rebuildable tournament files.
- The port the service is told to listen on (Render sets `PORT` for you).

### Environment variables you need

See `docs/environment.md` for every variable. The ones you almost always have
to set on the hosting dashboard are:

- `LINTEL_PG_HOST`/`LINTEL_PG_PORT`/`LINTEL_PG_USER` (and optionally
  `LINTEL_PG_ADMIN_*`) for hosting: how Lintel reaches PostgreSQL.
- `LINTEL_APP_DATABASE_URL` / `LINTEL_APP_DATABASE_URL_DIRECT`: pooled and
  direct Neon PostgreSQL URLs for Lintel's metadata.
- `LINTEL_DATA_DIR`: where rebuildable tournament code and data live.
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

If your host runs a Node.js-only build image and you need Tabbycat tooling
available at runtime, keep the Tabbycat-side install on the host itself
(outside the build step) and point `LINTEL_DATA_DIR` at a persistent volume
where the Tabbycat code and venvs live.

### First boot

Once the service is running:

```bash
bun run create-admin -- you@yourdomain.com "a-strong-password"
```

Open the site, sign in with that account, and the first account becomes the
platform administrator. After that you create tournaments from the Hosting
page.

### Backups on a hosted machine

Backup archives are published to the configured object store, so with
`LINTEL_STORAGE_DRIVER=s3` they survive a host that loses its disk; with the
default `local` driver they live under `LINTEL_DATA_DIR` and need a persistent
volume. Restores fetch the archive from wherever it is stored. An interrupted
backup or restore is never left recorded as available: the row only becomes
`available` after the archive is uploaded and its SHA-256 matches.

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

- **One-click: open Tabbycat from Lintel.** On a tournament's page, press
  **Open Tabbycat**. Lintel signs you in to that tournament's built-in
  administrator account on the server and hands your browser only the real,
  short-lived Tabbycat session cookie, scoped to `/t/<slug>/`. No password is
  ever created for you, shown, or stored anywhere. The session is exactly what
  Tabbycat would have issued after a normal dashboard login.
- **Direct URL.** The tournament lives at `<your-lintel-url>/t/<slug>/`; the
  instance's URL is shown on its Hosting page, next to a one-click "Open
  Tabbycat" button.
- **Password-less by design.** Lintel does not expose the administrator's
  password, and rotates it automatically when signing in again, so anyone who
  once knew it cannot keep. Individuals who need their own named account can
  create one from Tabbycat's `Admin` console after signing in through Lintel.
- **Currently not possible:** exposing the administrator password (deliberately
  — passwords that Lintel knows can leak), managing registered non-admin
  users' passwords and accounts from Lintel beyond what Tabbycat's admin
  console provides per account, or hosting from a phone or thin client in a
  way that can survive a close — the server must be reachable at a URL that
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

Lintel uses **Coarena's Model API** (OpenAI-compatible). The default model,
`deepseek-v4-1-flash-1017`, was chosen after live inference and multi-step tool
calling tests against Lintel's real tools.

| Variable | Required | Purpose |
| --- | --- | --- |
| `LINTEL_AI_BASE_URL` | yes | Defaults to `https://coarena.ai/api/v1`. Any OpenAI-compatible `/v1` endpoint works (a local Ollama too). |
| `LINTEL_AI_MODEL` | yes | Defaults to `deepseek-v4-1-flash-1017`. Use any id from `https://coarena.ai/api/v1/models` that supports tools. |
| `LINTEL_AI_API_KEY` | yes for Coarena | Server-side key. It is never sent to the browser, put in a URL, logged, or committed. |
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

- Lintel never collects or stores a tournament administrator's password. It
  creates the account inside the instance at deploy time with a password that
  is generated and immediately discarded, and it signs Lintel users in by
  minting a short-lived Tabbycat session on the server and handing the browser
  only that session cookie, scoped to `/t/<slug>/`. No password is shown,
  stored in browser storage, put in a URL, or returned by the API.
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
- Lintel never collects or stores a tournament administrator's password; owners
  are signed in with a server-side hand-off.
- The shared PostgreSQL application-role password (hosting mode only) is derived
  from the master secret and provisioned on boot.
- Instance ports bind to loopback only. Everything reaches the browser
  through the authenticated `/t/<slug>/` proxy.
- `X-Forwarded-For` is ignored unless the request comes from an address listed
  in `LINTEL_TRUSTED_PROXIES`, so rate limits cannot be dodged with a forged
  header.
