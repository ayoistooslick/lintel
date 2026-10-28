# Lintel

Self-hosted tournament hosting for [Tabbycat](https://www.tabbycatdebate.org/).
Lintel deploys, runs, backs up and updates real Tabbycat instances on a single
machine (one process and one PostgreSQL database per tournament) behind an
authenticated reverse proxy at `/t/<slug>/`.

## What it does

- **Deploy a tournament in one click — when PostgreSQL is reachable.** Real Tabbycat (official repo tags,
  e.g. `v2.12.1`) checked out, front-end assets built, migrations applied,
  tournament imported from CSV, gunicorn serving on a loopback port. Lintel's own
  metadata is a single local SQLite file and does not need PostgreSQL to sign up
  or sign in; hosting tournaments does.
- **Authenticated routing.** Tournaments are served under `/t/<slug>/`.
  Private tournaments require a Lintel session, public ones are open.
- **Lifecycle control.** Start, stop, health-check, version updates with
  automatic rollback, destroy.
- **Manage a tournament from Lintel.** Change the settings and the name a
  tournament actually uses, read straight from the running instance (real
  labels, real choices, real values), validated inside Tabbycat itself before
  anything is written and verified afterwards in one transaction.
- **Verified backups.** `pg_dump -Fc` of the tournament database plus a media
  tarball, checked by restoring into a scratch database and comparing row
  counts. Restores keep a pre-restore copy and roll back if the instance does
  not come back healthy.
- **Accounts & roles.** First registered account becomes admin. Admins
  manage users, quotas and the instance fleet. No default credentials ship.
- **Job queue.** Long operations (deploy, update, backup, restore) run as
  background jobs with live progress events streamed to the UI.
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
- **Backend:** Bun + Hono (`src/server`). Lintel's own metadata lives in a
  small SQLite database (`bun:sqlite`). Tournaments never touch it.
- **Instance databases:** PostgreSQL, because Tabbycat requires it
  (ArrayField/JSONB and PostgreSQL-only migrations). One database per
  instance on a shared local cluster, provisioned by
  `src/server/tabbycat/postgres.ts`.
- **Hosting engine:** `src/server/providers/localProcess.ts` with per-version
  uv-managed Python venvs, a shared git mirror, per-instance code/data trees
  under the data directory.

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

## Deploying on Render or another hosting platform

Lintel needs a few things from the host: a PostgreSQL server it can reach, a
Linux machine with enough room for Tabbycat code, data trees, and backups,
and the system tools Tabbycat relies on (git, tar, a working Python toolchain
for the Tabbycat side of things). The app side itself is just a Bun service
that starts an HTTP server on the port it is given.

### What the host needs to provide

- A PostgreSQL 13+ database (or a cluster it can talk to) with enough capacity
  for one database per tournament, plus the connection details.
- A Linux runtime you can install the usual system tools into: git, tar,
  python3 / uv for Tabbycat, and the PostgreSQL client tools.
- A persistent disk or volume mounted into the service so the data directory
  survives restarts. Lintel will not work properly on a purely ephemeral disk.
- The port the service is told to listen on (Render sets `PORT` for you).

### Environment variables you need

See `docs/environment.md` for every variable. The ones you almost always have
to set on the hosting dashboard are:

- `LINTEL_PG_HOST`/`LINTEL_PG_PORT`/`LINTEL_PG_USER` (and optionally
  `LINTEL_PG_ADMIN_*`) for hosting: how Lintel reaches PostgreSQL.
- `LINTEL_DATA_DIR`: where code, data, backups metadata, and Lintel's own SQLite
  file live. Point this at your persistent volume.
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

If you want backups to survive host restarts, make sure `LINTEL_DATA_DIR`
(literally the directory Lintel uses for code, data, media, and backup
archives) is on a persistent volume. The backup and restore jobs write there,
and a non-persistent disk will lose them on restart.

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

## The AI assistant

Open the **Assistant** page and type what you want done in plain language:
"set up a five-round tournament", "import this teams CSV", "what changed in
the scoring settings?". The assistant can:

- list your tournaments and their health, and start stopped ones;
- create and deploy a new tournament end to end;
- change settings (score boundaries, motion text, tournaments name and more),
  always validated by the tournament itself before anything is written;
- import CSV data (teams, speakers, adjudicators, venues, rounds, motions,
  institutions and more) — paste the rows as text or attach the files;
- run health checks and take verified backups.

It cannot delete tournaments, restore backups or upgrade Tabbycat versions;
those stay manual on purpose because they are irreversible. Every tool call is
authorised against the signed-in account, so the assistant can never touch a
tournament that is not yours.

### Environment variables for the assistant

| Variable | Required | Purpose |
| --- | --- | --- |
| `LINTEL_AI_BASE_URL` | required for chat | Any OpenAI-compatible `/v1` endpoint. Defaults to `https://openrouter.ai/api/v1`, which serves free open-source models. A local Ollama works too: `http://127.0.0.1:11434/v1`. |
| `LINTEL_AI_MODEL` | required for chat | Model slug understood by that endpoint. The default is `meta-llama/llama-3.3-70b-instruct:free` (OpenRouter's free tier). |
| `LINTEL_AI_API_KEY` | optional | API key for the endpoint. Local Ollama ignores it. |
| `LINTEL_AI_TOOL_ROUNDS` | optional | Max tool rounds per message (default 6). |

Requests are rate-limited per account, and the key never leaves the server:
the browser only ever talks to `/api/ai/*`. With no configuration at all, the
assistant page explains what the operator needs to set and nothing else breaks.

## Security notes

- Lintel never collects or stores a tournament administrator's password. It
  creates the account inside the instance at deploy time with a password that
  is generated and immediately discarded, and it signs Lintel users in by
  minting a short-lived Tabbycat session on the server and handing the browser
  only that session cookie, scoped to `/t/<slug>/`. No password is shown,
  stored in browser storage, put in a URL, or returned by the API.
- Tournament names and settings are authorised on the server, and the values
  that were validated are the values that get written.
- Lintel's own metadata is a single local SQLite file and does not require an
  external database.
- Lintel never collects or stores a tournament administrator's password; owners
  are signed in with a server-side hand-off.
- The shared PostgreSQL application-role password (hosting mode only) is derived
  from the master secret and provisioned on boot.
- Instance ports bind to loopback only. Everything reaches the browser
  through the authenticated `/t/<slug>/` proxy.
- `X-Forwarded-For` is ignored unless the request comes from an address listed
  in `LINTEL_TRUSTED_PROXIES`, so rate limits cannot be dodged with a forged
  header.
