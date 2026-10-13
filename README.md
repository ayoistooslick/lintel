# Lintel

Lintel is a control plane for Tabbycat tournament hosting and operations. Its five primary pages are Home, Hosting, Setup, Maintenance, and Deposit. Deposit remains unavailable. There is no billing system.

## Current state

Lintel is **not production-ready for real tournament hosting**. The Hosting flow creates a persistent control-plane record and starts a deployment attempt, but it deliberately refuses to attach a shared Postgres URL to a tournament. Per-tournament database provisioning is not implemented. As a result, new instances become `blocked` before a Tabbycat service is created.

The `/t/<identifier>/...` route proxies to a real upstream URL when one exists. It forwards request bodies and Tabbycat cookies, rewrites upstream cookie paths, and strips Lintel's own session cookie. This route is tested against a local mock upstream, not a deployed Tabbycat site.

Setup submissions are recorded but end in `failed` with a clear explanation. Lintel does not yet apply configuration to Tabbycat or implement the authenticated endpoints used by Tabbycat's CSV Importers. It does not claim those operations succeeded.

The current backup code is not a recovery system. It attempts a local Docker `dumpdata` operation, which is not wired to Render-hosted instances and does not include uploaded media. There is no restore workflow, scheduled backup, durable backup object storage, or restore integration test. Do not rely on it for recovery.

## Architecture and operational limits

- The frontend is React, TypeScript, Vite, and Lucide. The existing visual identity and five-page layout are retained.
- The Express backend stores users, sessions, tournament records, jobs, setups, backups, health checks, and audit events in `sql.js` (SQLite compiled to WebAssembly). Each write exports the database to a temporary file and renames it into place. This is a local single-process persistence approach, not a production database for concurrent workers or an ephemeral hosting filesystem.
- Deployment jobs run in the web process and are not a durable queue. A process restart can interrupt an operation. There is no job recovery loop.
- Tabbycat's current Docker Compose file describes separate PostgreSQL, Redis, web, and worker services. Lintel does not yet provision this complete stack as isolated resources for each tournament.
- Health checks make an HTTP request and record its result. Provider restart is supported only for Render service IDs. There is no Lintel UI or API for retrieving provider logs, safe upgrades, or full recovery.
- User ownership checks protect tournament detail, setup, health, backup download, and deletion APIs. The integration test exercises cross-user access denial.

The [official Tabbycat Docker Compose file](https://github.com/TabbycatDebate/tabbycat/blob/develop/docker-compose.yml) is the source for its separate services. The [official importing guide](https://tabbycat.readthedocs.io/en/stable/use/importing-data.html) describes the supported initial-data workflows, including authenticated API requests. The [CSV-Importers project](https://github.com/TabbycatDebate/CSV-Importers) implements import through Tabbycat's API; Lintel does not yet invoke it.

## Local development

```sh
npm ci
npm run dev
```

The Vite client runs on port 5173 and the API on port 8787. For a production build and local server:

```sh
npm run build
npm start
```

The first registered account is a normal user. Operator privileges must be granted by an authorized operator. There are no default administrator credentials.

## Environment variables

See `.env.example` for the local server values. `PORT` selects the HTTP port, `DATABASE_PATH` selects the SQLite database file, and `BACKUP_DIR` selects the local backup directory. Keep `.env` out of Git.

Render service creation settings in the backend are not sufficient to enable hosting. The database provisioning adapter currently blocks before it uses the Render API. Do not add a shared `NEON_DATABASE_URL` or `TABBYCAT_DATABASE_URL` to bypass that check; sharing a tournament database would violate data isolation.

## Tests

```sh
npm test
npm run build
npm run lint
```

The HTTP integration test launches the actual Express server with a temporary database. It exercises registration, authenticated and unauthenticated requests, cross-user isolation, duplicate tournament slugs, the honest blocked-provisioning result, failed setup reporting, persistence after process restart, and route forwarding to a local mock upstream. It does not count as a real cloud deployment test.

No real Tabbycat deployment, setup/import, provider logs, backup, or restore has been verified by this code or test suite. Docker is not installed in the development sandbox. The available Render Tabbycat resources were checked separately and were not healthy enough to use: one returned HTTP 500 and the others timed out. The listed Render Postgres resource was named `test-db`; it was not used for customer tournaments.

## Production prerequisites still open

Before advertising live hosting, implement a provider adapter that provisions the complete supported Tabbycat service topology, a separate persistent database and required Redis/worker services per tournament, HTTPS and routing, initialization, readiness checks, cleanup, and retry-safe lifecycle handling. Move Lintel state to a persistent production database and use a durable background queue. Complete the real Tabbycat API/import integration. Replace the local backup attempt with durable database-and-media backups and a tested restore procedure. Add instance log retrieval and operational recovery controls.
