# Lintel

Self-hosted tournament hosting for [Tabbycat](https://www.tabbycatdebate.org/).
Lintel deploys, runs, backs up and updates real Tabbycat instances on a single
machine - one process and one PostgreSQL database per tournament - behind an
authenticated reverse proxy at `/t/<slug>/`.

## What it does

- **Deploy a tournament in one click.** Real Tabbycat (official repo tags,
  e.g. `v2.11.0`) checked out, front-end assets built, migrations applied,
  tournament imported from CSV, gunicorn serving on a loopback port.
- **Authenticated routing.** Tournaments are served under `/t/<slug>/`;
  private tournaments require a Lintel session, public ones are open.
- **Lifecycle control.** Start, stop, health-check, version updates with
  automatic rollback, destroy.
- **Verified backups.** `pg_dump -Fc` of the tournament database plus a media
  tarball, checked by restoring into a scratch database and comparing row
  counts. Restores keep a pre-restore copy and roll back if the instance does
  not come back healthy.
- **Accounts & roles.** First registered account becomes admin; admins manage
  users, quotas and the instance fleet. No default credentials ship.
- **Job queue.** Long operations (deploy, update, backup, restore) run as
  background jobs with live progress events streamed to the UI.

## Architecture

- **Frontend:** React + Vite + Tailwind (`src/pages`, `src/components`).
- **Backend:** Bun + Hono (`src/server`). Lintel's own metadata lives in a
  small SQLite database (`bun:sqlite`); tournaments never touch it.
- **Instance databases:** PostgreSQL - Tabbycat requires it (ArrayField/JSONB
  and PostgreSQL-only migrations). One database per instance on a shared local
  cluster, provisioned by `src/server/tabbycat/postgres.ts`.
- **Hosting engine:** `src/server/providers/localProcess.ts` - per-version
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
`bun scripts/prepare-version.ts v2.11.0`.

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
bun scripts/prepare-version.ts v2.11.0   # warm the version cache once
for phase in deploys "backs up" destroys; do
  LINTEL_DATA_DIR=/tmp/lintel-it bun test --preload ./tests/setup.ts \
    tests/integration/deploy.test.ts -t "$phase"
done
```

## Security notes

- Instance admin passwords are generated per deploy, encrypted at rest with a
  key derived from the master secret, and never logged.
- The shared PostgreSQL application-role password is derived from the master
  secret and provisioned on boot.
- Instance ports bind to loopback only; everything reaches the browser through
  the authenticated `/t/<slug>/` proxy.

## Deploy on Render or another host

Lintel is a long-running Node and Bun service. It needs a host with persistent storage for its metadata, instance files, cache, uploads, logs, and backups. Render's free web service filesystem is ephemeral, so use a persistent disk or another host with durable storage for anything beyond a demo.

### Render

1. Create a Web Service from `https://github.com/ayoistooslick/lintel` and deploy the `main` branch.
2. Use `npm install --include=dev && npm run build` as the build command.
3. Use `npx --yes bun run start` as the start command. Render provides `PORT`.
4. Add `LINTEL_BASE_URL` with the exact public Render URL, with no trailing slash.
5. Add a long random `LINTEL_SECRET_KEY` and keep it unchanged across deploys.
6. Add `LINTEL_PG_DATABASE_URL` with a PostgreSQL URL from a managed PostgreSQL provider. The database role must be allowed to create and drop databases because Lintel creates one database per tournament. Do not commit this URL or paste it into logs.
7. Install or provide `uv`, Python 3.11, PostgreSQL client tools, `git`, `node`, `npm`, and `tar` in the host image. A web service can start without these tools, but tournament deployment will not work until they are available.

### Other hosting platforms

The same commands work on a VPS, Docker image, or another Node-compatible host. Give the process a persistent data directory through `LINTEL_DATA_DIR`, expose `PORT`, configure `LINTEL_BASE_URL`, and provide the required toolchain. Run `bun run create-admin -- admin@example.com "a-strong-password"` once if you want to create the first administrator before using the browser registration form.

### Administrator credentials

There are two separate logins. Your Lintel account controls the hosting panel. Each tournament also gets a separate Tabbycat administrator account. Reveal those credentials on the instance page, then use the **Open Tabbycat login** link or visit `/t/<slug>/accounts/login/`. The credentials do not work on the Lintel sign-in page. If a login form shows a CSRF error, open it from the link served by Lintel instead of using a direct localhost or upstream port URL.
