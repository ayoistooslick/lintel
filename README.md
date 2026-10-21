# Lintel

Self-hosted tournament hosting for [Tabbycat](https://www.tabbycatdebate.org/).
Lintel deploys, runs, backs up and updates real Tabbycat instances on a single
machine (one process and one PostgreSQL database per tournament) behind an
authenticated reverse proxy at `/t/<slug>/`.

## What it does

- **Deploy a tournament in one click.** Real Tabbycat (official repo tags,
  e.g. `v2.12.1`) checked out, front-end assets built, migrations applied,
  tournament imported from CSV, gunicorn serving on a loopback port.
- **Authenticated routing.** Tournaments are served under `/t/<slug>/`.
  Private tournaments require a Lintel session, public ones are open.
- **Lifecycle control.** Start, stop, health-check, version updates with
  automatic rollback, destroy.
- **Verified backups.** `pg_dump -Fc` of the tournament database plus a media
  tarball, checked by restoring into a scratch database and comparing row
  counts. Restores keep a pre-restore copy and roll back if the instance does
  not come back healthy.
- **Accounts & roles.** First registered account becomes admin. Admins
  manage users, quotas and the instance fleet. No default credentials ship.
- **Job queue.** Long operations (deploy, update, backup, restore) run as
  background jobs with live progress events streamed to the UI.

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

- `LINTEL_PG_URL` or the `LINTEL_PG_ADMIN_*` set: how Lintel reaches
  PostgreSQL.
- `LINTEL_DATA_DIR`: where code, data, and backups live. Point this at your
  persistent volume.
- `LINTEL_SECRET`: a long random string. This is used to derive keys for
  encrypted instance credentials. Pick a new one for each deployment. Do not
  reuse it across environments.
- `LINTEL_BASE_URL`: the public URL of your deploy, used for CSRF and proxy
  URL construction.

If you are running Lintel behind a proxy or on a non-root path, also set
`LINTEL_TRUSTED_PROXIES` and `LINTEL_BASE_URL` to match the real external
address.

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

## Security notes

- Instance admin passwords are generated per deploy, encrypted at rest with a
  key derived from the master secret, and never logged.
- The shared PostgreSQL application-role password is derived from the master
  secret and provisioned on boot.
- Instance ports bind to loopback only. Everything reaches the browser
  through the authenticated `/t/<slug>/` proxy.
