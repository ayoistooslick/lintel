# Operations, monitoring and disaster recovery

This document covers how to watch a running Lintel deployment, what its health
endpoints mean, how stuck work is recovered, how backup retention works, and
the restore procedure to follow during an incident.

## Structured logs and request ids

Every server log line is one JSON object written to stdout/stderr:

```json
{"ts":"2026-12-21T03:47:42.822Z","level":"info","scope":"http","message":"api request completed","meta":{"requestId":"req_…","method":"GET","path":"/api/health/ready","status":200,"durationMs":12,"userId":null}}
```

- Each API request gets a `requestId`. A caller may supply a safe
  `X-Request-Id` (1–64 characters: letters, digits, `.`, `_`, `-`); otherwise the
  server generates one. The same value is returned in the `X-Request-Id`
  response header and appears in error logs, so a user can quote it in a
  support report.
- API request lines log the method, path without query string, status, duration
  and signed-in user id (never email). Query parameters are excluded so tokens
  never reach logs.
- Job logs carry `jobId`, `type`, `instanceId` and `attempt`. Job output stored
  in `job_events` is redacted of passwords, tokens and keys before storage.
- `LINTEL_LOG_LEVEL` sets the minimum level (`debug`, `info`, `warn`, `error`;
  default `info`). Use `debug` only briefly for diagnosis.
- Secrets, cookies, authorization headers, storage credentials and database
  passwords are redacted by `src/server/lib/logger.ts`. Provider error messages
  from Paystack are sanitized before logging (`sanitizeProviderMessage`).

## Health and readiness

| Endpoint | Meaning | Expected for a healthy production service |
| --- | --- | --- |
| `GET /api/health` | Liveness: the process answers and the metadata database responds. | HTTP 200. Used by Render's health check. |
| `GET /api/health/ready` | Readiness: metadata database, object storage and whether tournament PostgreSQL is reachable. | HTTP 200 with `checks.metadataDatabase=true`, `checks.objectStorage=true`, `checks.storageDriver="s3"`, `checks.hostingDatabase=true`. |
| `GET /api/instances/:id/diagnostics` | Per-tournament checks: process, port, public route, motions page, sign-in, PostgreSQL, tournament database, last job, files, disk, recent log errors. | Owner/admin only. |

`GET /api/health/ready` returns HTTP **503** when the metadata database or the
object store is unusable. `hostingDatabase: false` is expected only on a
deployment that deliberately runs without tournament PostgreSQL; hosting is
unavailable in that state. Do not treat `/api/health` alone as proof that
upload, backup and hosting dependencies work.

## Stuck jobs and worker leases

- Jobs are rows in PostgreSQL (`jobs`). A worker claims work with
  `FOR UPDATE SKIP LOCKED` and records `locked_by`, `heartbeat_at` and
  `lease_expires_at` (60-second lease, refreshed every 10 seconds).
- On boot, `recoverInterruptedJobs` immediately requeues or fails every
  `running` job left by a previous process. While the process runs, the same
  recovery runs every 30 seconds for jobs whose lease expired without a
  heartbeat.
- On `SIGTERM`/`SIGINT`, Lintel stops taking work, waits up to 8 seconds for
  running jobs, then requeues unfinished jobs before exiting.
- Failed jobs are visible to owners on the tournament page and to admins in
  **Admin console → Overview** (`/api/admin/overview`) and
  `GET /api/admin/jobs?status=failed`. Recent errors are in
  `GET /api/admin/audit` and the deployment logs.
- Two jobs for the same tournament never run at once; the partial unique index
  `idx_jobs_active_instance_type` also blocks duplicates while queued/running.

## Admin diagnostics

Signed-in administrators have these read-only surfaces:

- `GET /api/admin/overview`: user/account status counts, instance and job
  counts, recent failed jobs, unhealthy instances and recent audit events.
- `GET /api/admin/system`: prerequisite checks, prepared Tabbycat versions,
  counts, data directory and free disk.
- `GET /api/admin/billing`: subscriptions, recent payments, processed Paystack
  webhook events (id, type, reference, time only) and plan state. Raw webhook
  bodies, provider secrets and authorization codes are not returned.
- `GET /api/admin/jobs`: recent jobs by status.
- `GET /api/admin/audit`: audit trail (actors, actions, targets, IP).
- Tournament diagnostics (`/api/instances/:id/diagnostics`) and the
  Maintenance page expose per-tournament checks and the last job log.

## Alerting

The repository does not include a hosted alerting account. Configure alerts in
the provider dashboards and a log drain/monitor:

1. **Render health check:** `render.yaml` sets `healthCheckPath: /api/health`.
   Turn on Render's deploy/health-check failure notifications for
   `lintel-api`.
2. **External uptime monitor:** create an HTTPS check on
   `https://<public-site>/api/health/ready` that alerts when the status is not
   200 for two consecutive checks (one minute apart). This catches a failed
   metadata database or object store, which `/api/health` does not.
3. **Frontend check:** monitor `https://<public-site>/` and `/assets/*` for
   availability. A Vercel failure can hide a healthy Render backend.
4. **Log-based alerts:** if logs are drained to a monitoring service, alert on
   JSON lines where `level` is `error` or `warn` with messages such as
   `"fatal startup error"`, `"api request failed"`, `"job failed"`,
   `"webhook processing failed"`, `"paystack request rejected"`,
   `"reconciliation failed"` or `"worker tick failed"`. Group by `requestId`,
   `jobId` and `scope`.
5. **Billing reconciliation:** check **Admin console → Billing** after Paystack
   incidents. A subscription with status `past_due` has a 3-day grace period
   (`grace_until`); failed webhook handling removes its idempotency marker so
   Paystack retries are processed.
6. **Disk:** Render Free has no persistent disk. `GET /api/admin/system` and
   tournament diagnostics report free space in `LINTEL_DATA_DIR`; alert before
   it runs low. Durable data lives in PostgreSQL and the object store.

Never send secrets, session cookies, full request bodies or personal data to an
alerting destination.

## Backup retention and cleanup

- Backup archives are stored in the configured object store under
  `backups/<instanceId>/`. Each verified backup is recorded in `backups`;
  the default retention is `LINTEL_BACKUP_RETENTION=30`.
- After a successful manual or scheduled backup, `pruneBackups` deletes the
  oldest `available` backups beyond the retention limit, removing both the
  stored archive and its metadata (`status='deleted'`).
- Deleting a tournament removes its media objects, backup archives, uploads,
  schedules and database; deleting an account removes the same for all of the
  account's tournaments.
- Backup and restore snapshot Tabbycat media from the object store, verify the
  archive before publishing it, and restore into a temporary path with a
  pre-restore backup and media snapshot for rollback. See `docs/storage.md`.

## Disaster recovery and restore procedure

**Backups tested in CI:** the release E2E suite covers `pg_dump`/`pg_restore`
database backup, archive integrity, media snapshot/restore and rollback of an
unhealthy restore (`tests/e2e/release-backup-restore.test.ts`). The standard CI
workflow installs the PostgreSQL client tools and points these cases at its
disposable PostgreSQL service, so they run on every push. Locally they run when
a test cluster is configured (`LINTEL_PG_HOST`, `LINTEL_PG_ADMIN_USER`,
`LINTEL_PG_PASSWORD`) with `psql`, `pg_dump` and `pg_restore` on `PATH`;
otherwise they report as skipped. Keep `psql`, `pg_dump` and `pg_restore` at the
same major version as the tournament PostgreSQL server: a newer client can
emit settings (for example `transaction_timeout`) that an older server rejects.
The fast creation pipeline test (`tests/creation/tournament-creation.test.ts`)
runs in its own process in the standard CI workflow against the disposable
PostgreSQL service. The CI
`docker` job builds the real image, verifies the bundled Tabbycat Python and
Gunicorn as the service user and an arbitrary UID, boots the image, and creates
a real Tabbycat tournament through its assigned subdomain. The longer
real-Tabbycat backup lifecycle test (`tests/integration/deploy.test.ts`)
requires a warm prebuilt Tabbycat cache and toolchain, so it stays a manual
integration run.

### Recovery runbook

1. **Confirm the failure** with `/api/health`, `/api/health/ready` and the
   Admin console. Note the commit (`GET /api/health` reports it) and request id
   from the failing response header.
2. **Metadata (Neon PostgreSQL):** if the app database is lost or corrupted,
   restore the Neon branch/backup from the Neon console to a point before the
   incident. Point `LINTEL_APP_DATABASE_URL` and
   `LINTEL_APP_DATABASE_URL_DIRECT` at the restored database and restart the
   Render service. Migrations run automatically at boot.
3. **Object storage:** uploads, backup archives and Tabbycat media live in the
   configured S3-compatible bucket under `LINTEL_STORAGE_PREFIX`. Restore the
   bucket from the provider's snapshot/versioning if objects were deleted. The
   bucket must be private and must not be made public to test recovery.
4. **One tournament from its archive:** use the tournament's **Maintenance**
   page and restore a verified backup. Restore checks the archive checksum,
   takes a pre-restore backup and media snapshot, restores the database and
   media, then verifies the tournament process. If health fails, the previous
   database and media are restored automatically.
5. **Full rebuild of a lost tournament runtime:** deploy a new tournament with
   the same Tabbycat version, restore the latest verified backup, then
   re-import participants only if the backup predates them. The tournament
   database name is derived from the instance id, so restore uses the existing
   instance row rather than creating a new one.
6. **Verify:** sign in, open `/t/<slug>/`, check `/api/health/ready`, run one
   tournament diagnostics check, and confirm a fresh backup can be downloaded.
   Record the outcome and any manual steps.

### Recovery targets and limits

- Lintel does not provide automatic point-in-time recovery for the metadata
  database or the tournament PostgreSQL cluster; RPO is the provider backup
  schedule. Choose Neon and tournament-PostgreSQL backup settings that meet the
  required window.
- Tabbycat code and Python environments under `LINTEL_DATA_DIR` are rebuildable
  and are not backed up; a lost Render filesystem needs a redeploy.
- Free-plan tournaments are deleted after 48 hours by design; their backups are
  removed with them.
- Restores run against the configured environment. Do not run them against
  production without a verified backup and a maintenance window.

## Account export and deletion

- `GET /api/account/export` downloads a JSON copy of the account's Lintel data
  (profile, instances, backups metadata, uploads metadata, billing history,
  notifications, onboarding, AI history, sessions metadata and audit events).
  Passwords, tokens, provider credentials, file contents and tournament
  database contents are excluded; users download tournament backups separately.
- `DELETE /api/account` (and `POST /api/account/delete`) requires the current
  password and the account email typed as confirmation, is rate limited, and
  refuses while live tournaments or running jobs exist. It also refuses to
  delete the last active administrator.
- Any active paid subscription or direct-debit mandate is stopped at Paystack
  before local data is removed; a provider refusal aborts deletion so a closed
  account is never still charged.
- Stored media, upload and backup objects are removed before the database rows
  cascade. Payment records are retained for accounting with `user_id = NULL`;
  security audit rows are anonymized (`actor_id`, `actor_email` and user target
  cleared). Raw Paystack webhook bodies containing the account email or id are
  deleted. Invitations addressed to the email lose the address.
