# Lintel environment variables

Copy these into `.env.local` (or export them) to configure a deployment.
Every value is optional in local development: Lintel generates a master key on
first run and persists it inside the data directory. **Never commit real
secrets.**

```bash
# Port the Lintel server binds to (Freebuff injects PORT automatically).
PORT=3000

# Public base URL used in links sent to browsers (no trailing slash).
LINTEL_BASE_URL=http://localhost:3000

# Master secret (>= 16 chars). Used to derive per-instance Django secrets and
# encrypt stored instance admin passwords. If unset, a random key is generated
# once and persisted (0600) at <data dir>/master.key.
LINTEL_SECRET_KEY=change-me-to-a-long-random-string

# Where Lintel keeps its database, instance files, backups and uploads.
LINTEL_DATA_DIR=./.lintel-data
# Lintel metadata database. This is a local SQLite file and must live on persistent storage.
# The PostgreSQL URL below is used for Tabbycat instance databases.
LINTEL_DB=./.lintel-data/lintel.sqlite3

# Port range allocated to Tabbycat instances (bound on loopback only; exposed
# through the authenticated /t/<slug>/ reverse proxy).
LINTEL_PORT_RANGE_START=8100
LINTEL_PORT_RANGE_END=8299

# Resource limits.
LINTEL_MAX_INSTANCES=10
LINTEL_JOB_CONCURRENCY=2
LINTEL_BACKUP_RETENTION=30

# Tabbycat source and versions offered for deployment.
LINTEL_TABBYCAT_REPO=https://github.com/TabbycatDebate/tabbycat.git
LINTEL_TABBYCAT_VERSIONS=v2.11.0
LINTEL_DEFAULT_TABBYCAT_VERSION=v2.11.0

# Toolchain used by the hosting engine.
LINTEL_UV_PATH=uv
LINTEL_PYTHON_VERSION=3.11
LINTEL_TABBYCAT_WORKERS=2

# Behavior on server restart.
LINTEL_AUTO_RESTART=true
LINTEL_SCHEDULER_ENABLED=true

# PostgreSQL for Tabbycat (required - Tabbycat does not support SQLite).
# Use a managed URL on hosts without a local PostgreSQL server. The role must
# be allowed to create and drop databases because each tournament gets one.
# LINTEL_PG_DATABASE_URL=postgres://user:password@host:5432/postgres?sslmode=require
LINTEL_PG_HOST=127.0.0.1
LINTEL_PG_PORT=5432
LINTEL_PG_USER=lintel
# Optional superuser connection used for provisioning (role/database creation).
# When unset, Lintel provisions over the local peer-auth socket as the
# `postgres` OS user via sudo.
# LINTEL_PG_ADMIN_USER=postgres
# LINTEL_PG_ADMIN_HOST=/var/run/postgresql
# LINTEL_PG_ADMIN_PORT=5432
# LINTEL_PG_ADMIN_PASSWORD=
# LINTEL_PG_ADMIN_DB=postgres
```

The shared `lintel` application role's password is derived from the master key
(`LINTEL_SECRET_KEY`), so changing the master key re-provisions it
automatically on the next boot.

## Host prerequisites

The hosting engine provisions real Tabbycat processes, so the host needs:

| Tool  | Purpose                                                        |
| ----- | -------------------------------------------------------------- |
| PostgreSQL 13+ | Instance databases (server + `psql`/`pg_dump`/`pg_restore` client tools). Tabbycat's models and migrations are PostgreSQL-only. |
| `uv`  | Installs/manages the Python 3.11 runtime Tabbycat requires      |
| `git` | Clones the official Tabbycat repository (mirrored and cached)  |
| `node`/`npm` | Builds Tabbycat's front-end assets (once per version)    |
| `tar` | Packs and restores backup archives                              |
| `sudo` as `postgres` | Local provisioning default; set `LINTEL_PG_ADMIN_*` to use an explicit admin connection instead |

Run `bun run create-admin -- <email> <password>` to create an administrator
account explicitly - Lintel ships no default admin credentials. The first
registered account also becomes an administrator.
