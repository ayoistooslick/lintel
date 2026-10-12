# Lintel

Lintel is a single control plane for hosting, setting up, and maintaining Tabbycat debate tournaments.

The product has five primary pages: Home, Hosting, Setup, Maintenance, and Deposit. All three operational services are free in this version. Deposit is intentionally unavailable. There is no wallet or billing system.

## Architecture

- **Frontend:** React, TypeScript, Vite, Lucide icons, responsive light and dark themes.
- **Backend:** Node.js, Express, SQLite, cookie sessions, bcrypt password hashing, rate limiting, input validation, background deployment and setup work.
- **Persistence:** SQLite stores users, sessions, instances, jobs, setup requests, backups, health records, and audit events. The database uses WAL mode.
- **Provisioning:** The deployment worker checks for Docker, pulls the configured Tabbycat image, starts an isolated container, records the real result, and runs a health inspection. It never reports success when Docker is missing.
- **Backups:** A real deployment can export Tabbycat data with `manage.py dumpdata`, package it with a manifest, and record a SHA-256 checksum.

Tabbycat is an AGPL-3.0 project. Read its license before modifying or distributing a deployed copy.

## Local development

```sh
cp .env.example .env
npm install
npm run dev
```

The Vite client runs on port 5173 and the API runs on port 8787. A production-style run is:

```sh
npm run build
npm start
```

`npm start` serves the built client and API from port 8787. The first account created is a normal user. Operator access must be granted directly in the database by an authorized operator. There are no default administrator credentials.

## Environment variables

See `.env.example`:

- `PORT` controls the API port.
- `SESSION_SECRET` is reserved for a future signed-session adapter. Current sessions are opaque random database tokens.
- `DATABASE_PATH` selects the SQLite database location.
- `TABBYCAT_IMAGE` selects the Docker image. The default is `tabbycat/tabbycat:latest`.
- `DOCKER_BIN` selects the Docker executable.
- `TABBYCAT_BASE_DOMAIN` is reserved for a reverse-proxy or provider integration that can assign public URLs.

Keep `.env` out of Git. Never put infrastructure credentials in the client bundle.

## Deployment behavior

Creating a tournament validates the name and unique identifier, writes the instance and job before starting work, and returns immediately. The worker then moves through queued, running, completed, failed, or blocked states. If Docker is unavailable, the instance is marked `blocked` with the exact prerequisite. If a container starts and a later step fails, cleanup is attempted and the job is marked failed.

The local Docker command starts the configured Tabbycat image with an ephemeral host port. For public deployment, configure a provider or reverse proxy that supplies persistent storage, a PostgreSQL service as required by the chosen Tabbycat release, TLS, a stable domain, and a resource isolation policy. This repository does not pretend that a local Docker process is a public hosted service.

## Setup and imports

The Setup page supports two server-validated operations:

- **Configuration:** validates the supported keys `TOURNAMENT_NAME`, `TIMEZONE`, and `DEFAULT_BREAK_SIZE` before recording an operation.
- **CSV import:** accepts a CSV payload under 5 MB and records a repeatable setup request. Connect the import executor to the specific Tabbycat importer endpoint for the deployed release before enabling production imports.

Unsupported keys and missing deployments fail clearly.

## Maintenance and restoration

Health checks inspect a real container with Docker or a configured HTTP URL. Backups require a real container and run `python manage.py dumpdata`, then package the result as a ZIP with a manifest and checksum. Backup download is ownership protected.

A restore endpoint is intentionally not exposed until a provider-specific restore path is configured. Restoring a database into a live tournament is destructive and must use a disposable instance, compatibility checks, and a recovery path. The current UI reports this boundary instead of claiming restoration works when it cannot be verified.

## Tests

```sh
npm run build
npm test
npm run lint
```

The build and tests cover the application shell and server route compilation through the normal development workflow. Real provisioning, HTTP health, backup creation, and restore tests require Docker, a compatible Tabbycat image, and persistent infrastructure. Those are external prerequisites and are not available in a clean sandbox by default.

## Known limitations

- Public URL assignment and provider provisioning are not configured without external infrastructure credentials.
- The current local Docker path starts one container but does not yet attach a managed PostgreSQL service or TLS reverse proxy.
- Setup configuration is validated and persisted. Applying configuration and CSV data to a live instance requires the release-specific Tabbycat importer/API contract.
- Restore is not exposed until it can be performed safely against an isolated disposable instance.
- No payment or deposit infrastructure exists by design.
