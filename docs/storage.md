# Storage architecture

Lintel keeps **file contents in an object store** and **metadata, ownership and
job state in its own database**. Nothing that must survive a restart is kept
only in memory.

This document is the inventory of every file Lintel writes, what happens to it,
and how the object store is configured.

## Inventory

| What | Where it is written | Must survive a restart? | Notes |
| --- | --- | --- | --- |
| CSV uploads (Setup page) | Object store: `uploads/<instanceId>/<uploadId>-<kind>.csv` | **Yes** | Row in `uploads`: owner, tournament, kind, size, SHA-256, object key, driver. |
| Chat attachments | Same store, same table | **Yes** | Stored in full; the model only sees a summary plus the upload id. |
| Tournament backup archives | Object store: `backups/<instanceId>/<backupId>.tar.gz` | **Yes** | Built locally (pg_dump + tar), verified, then published. Row in `backups` holds size, SHA-256 and object key. |
| Lintel metadata (accounts, sessions, tournaments, jobs, audit, AI usage) | Neon PostgreSQL (`LINTEL_APP_DATABASE_URL`) | **Yes** | PostgreSQL is the source of truth. The file metadata rows point at the object keys below. |
| Tabbycat code + Python venvs | `LINTEL_DATA_DIR/instances/<slug>/code`, `.../venv` | Only until the next redeploy | Rebuildable from the git mirror and pinned release tag. Losing it means the tournament must be redeployed, not restored from backup. |
| Tabbycat media (logos, images, generated files) | S3-compatible store: `media/<instanceId>/<relative path>`; local directory only with the local driver | **Yes** | Django writes to the private bucket. Lintel serves through the tournament access gate. Legacy local files are migrated before the next tournament process starts. Every backup snapshots these objects; restore replaces them with rollback protection. |
| Tabbycat logs | `LINTEL_DATA_DIR/instances/<slug>/data/logs` | No | Diagnostic only; rotated by size. |
| Temporary build/verify/staging files | `LINTEL_DATA_DIR/instances/...`, `backups/<id>.staging`, `*.verify` | No | Removed after use. A restart mid-way leaves a staging directory that is cleaned by the next run. |
| PostgreSQL data for each tournament | The PostgreSQL cluster (`LINTEL_PG_*`) | **Yes** | One database per tournament, `lintel_<instanceId>`. Backed up by `pg_dump -Fc`. |
| Lintel's master key | `LINTEL_DATA_DIR/master.key` (only when `LINTEL_SECRET_KEY` is unset) | **Yes** | On a hosted deployment set `LINTEL_SECRET_KEY` instead, so the key is not tied to the disk. |

## The storage layer

`src/server/storage` is the only code that touches stored files.

- `types.ts` — the `ObjectStore` contract: put, get, stream, head, exists,
  delete, list, signed URL, readiness check.
- `keys.ts` — builds every object key from server-side ids and rejects path
  traversal. A filename is only display metadata and is stripped to a safe
  basename.
- `local.ts` — the default driver. Writes under `LINTEL_DATA_DIR`, which is the
  layout Lintel used before this layer existed.
- `s3.ts` — an S3-compatible driver with AWS Signature Version 4 signing,
  path-style addressing, presigned downloads and a readiness probe.
- `uploads.ts` — upload rows: contents go to the store, metadata to the
  database, with the previous local file path kept for rows that predate the
  layer.
- `backups.ts` — publishing, materialising, streaming and deleting backup
  archives.
- `media.ts` — migrates legacy media, snapshots remote objects, and replaces a
  tournament's media set during restore. The Django media storage backend is
  installed with the pinned Tabbycat runtime and emits Lintel proxy URLs, not
  public bucket links.

### Configuration

```bash
# local (default) keeps everything inside LINTEL_DATA_DIR
LINTEL_STORAGE_DRIVER=local

# or any S3-compatible bucket
LINTEL_STORAGE_DRIVER=s3
LINTEL_S3_ENDPOINT=https://<storage-endpoint>
LINTEL_S3_REGION=<region>
LINTEL_S3_BUCKET=lintel
LINTEL_S3_ACCESS_KEY_ID=...
LINTEL_S3_SECRET_ACCESS_KEY=...
# optional: put every object under a sub-prefix
LINTEL_STORAGE_PREFIX=production
```

`AWS_ENDPOINT_URL_S3`, `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`
and `AWS_SESSION_TOKEN` are read as fallbacks, which is the shape
`neon env pull` writes. The keys stay on the server: they are never sent to a
browser, put in a URL, logged or committed.

### Tournament media

The Django media backend uses the same S3 endpoint, bucket, credentials and
optional global prefix as Lintel's own uploads and backups. Each tournament has
its own object prefix, so one instance cannot read another instance's media
through the Lintel proxy. Django-generated media URLs stay on the tournament
host; the proxy checks tournament access before reading the private object.

When a tournament starts with the S3 driver, Lintel copies any existing files
from its old local media directory to the bucket before starting Gunicorn.
The migration is repeatable and does not overwrite an object already present.
New files are written directly to S3. Backup creation takes its media snapshot
from the bucket, and restore replaces only that tournament's media objects.
The restore keeps a separate copy of the current bucket objects and reinstates
them if the restored tournament does not become healthy.

### Backwards compatibility

Rows created before migration 4 have `storage_key = NULL` and a usable `path`.
Reads fall back to that path, so upgrading an existing installation does not
strand uploads or backups. New writes always record a key and the driver that
wrote it. If `LINTEL_STORAGE_DRIVER` is changed later, reading an object from the
other driver fails with an explanation instead of returning the wrong bytes.

## Neon Object Storage

Verified from Neon's documentation on 2026-12-08 (no Neon credentials were
available in this environment, so **none of this was provisioned or exercised
against a live Neon project**):

- Neon Object Storage is S3-compatible storage attached to a Neon project. The
  AWS SDK, `boto3` and the AWS CLI work against a branch endpoint; Neon
  implements a subset of the S3 API (ListBuckets, CreateBucket, HeadBucket,
  ListObjectsV2, object GET/PUT/HEAD/DELETE, plus bucket configuration calls).
- It is available in **AWS US East (Ohio) `aws-us-east-2`, US East (N. Virginia)
  `aws-us-east-1`, Europe (Frankfurt) `aws-eu-central-1` and Asia Pacific
  (Singapore) `aws-ap-southeast-1`**. A project in any other region does not
  have it.
- Credentials are Neon scoped credentials with `storage:read` / `storage:write`
  scopes, minted through the Neon API or `neon.ts`; they map to the S3 access
  key / secret key pair. `neon env pull` writes `AWS_ENDPOINT_URL_S3`,
  `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_REGION`.
- Limits: 5 GiB per object for a single-request upload, 10 GiB multipart,
  5 GB of object storage per project on the Free plan, single region, no CDN.
- Buckets travel with database branches (copy-on-write), which is convenient
  for previews but means a preview branch's uploads do not appear in
  production.

### Setting it up

1. Create (or reuse) a Neon project **in one of the four supported regions**.
   Lintel does not replace or delete an existing project.
2. Declare a bucket, for example with `neon.ts`:

   ```ts
   import { defineConfig } from "@neon/config/v1";
   export default defineConfig({ buckets: { lintel: {} } });
   ```

   then `neon deploy`, or create the bucket through the Neon API/console.
3. Create a credential with `storage:read` and `storage:write` on the branch.
4. Put the endpoint, region, bucket and key pair into the Render service's
   environment as the `LINTEL_S3_*` variables above (or the `AWS_*` names).
5. Set `LINTEL_STORAGE_DRIVER=s3`.
6. Deploy, then check `GET /api/health/ready`: `checks.objectStorage` must be
   `true` and `checks.storageDriver` must be `s3`.
7. Create a backup and download it. That exercises PUT, GET and the metadata
   round-trip against the real bucket.

If Object Storage is not available in the project's region, **do not silently
switch providers**. Point the `LINTEL_S3_*` variables at another S3-compatible
bucket. Do not use the `local` driver on Render Free because that service has
no persistent disk; local storage is only for a self-hosted deployment with its
own persistent volume and `LINTEL_ALLOW_LOCAL_STORAGE=1`. The abstraction is the
same either way.

## Failure handling

- **Failed upload**: `put` throws before the row is inserted, so no metadata
  points at a missing object.
- **Interrupted transfer**: the archive is only recorded as `available` after
  the upload returns and its SHA-256 matches the archive built locally.
- **Orphaned object**: an object whose row was deleted is harmless; deleting a
  tournament and deleting an upload remove their objects first.
- **Missing object**: reads raise a clear "attach the file again" / "archive is
  not available" message instead of a 500.
- **Wrong driver**: reported explicitly (see above), never mixed silently.

## The metadata database

Lintel's own metadata lives in **Neon PostgreSQL** (`LINTEL_APP_DATABASE_URL`,
with `LINTEL_APP_DATABASE_URL_DIRECT` for migrations). Every account, session,
tournament, job, schedule, setup request, backup row and upload row is a
database row rather than in-memory state, which is what makes restart recovery
work. A Render restart therefore loses nothing: the service has no persistent
disk and does not need one.

Tournament databases stay separate: one PostgreSQL database per tournament,
using the `LINTEL_PG_*` settings. The application database and a tournament
database are never the same database.

Schema changes are native PostgreSQL migrations (`src/server/db/migrations.ts`),
applied under an advisory lock at startup. Existing SQLite installations can be
moved with `bun scripts/import-sqlite.ts --apply`: it preserves ids, password
hashes, timestamps, ownership and object keys, inserts with
`ON CONFLICT DO NOTHING`, and can be run again safely. It never deletes rows.
