# Lintel

Self-hosted tournament hosting for [Tabbycat](https://www.tabbycatdebate.org/).
Lintel deploys, runs, backs up and updates real Tabbycat instances on a single
machine — one process and one PostgreSQL database per tournament — behind an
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
- **Instance databases:** PostgreSQL — Tabbycat requires it (ArrayField/JSONB
  and PostgreSQL-only migrations). One database per instance on a shared local
  cluster, provisioned by `src/server/tabbycat/postgres.ts`.
- **Hosting engine:** `src/server/providers/localProcess.ts` — per-version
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
