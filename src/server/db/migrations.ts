export interface Migration {
  version: number;
  name: string;
  sql: string;
}

/**
 * Ordered schema migrations. Each is applied in a transaction and recorded in
 * schema_migrations. Never edit an applied migration, add a new one.
 */
export const migrations: Migration[] = [
  {
    version: 1,
    name: "initial_schema",
    sql: `
CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user','admin')),
  disabled      INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

CREATE TABLE sessions (
  id           TEXT PRIMARY KEY,
  token_hash   TEXT NOT NULL UNIQUE,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  user_agent   TEXT NOT NULL DEFAULT ''
);
CREATE INDEX idx_sessions_user ON sessions(user_id);
CREATE INDEX idx_sessions_expires ON sessions(expires_at);

CREATE TABLE instances (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name                TEXT NOT NULL,
  slug                TEXT NOT NULL UNIQUE,
  tabbycat_version    TEXT NOT NULL,
  rounds              INTEGER NOT NULL DEFAULT 5,
  port                INTEGER NOT NULL UNIQUE,
  status              TEXT NOT NULL CHECK (status IN ('pending','deploying','running','stopped','failed','error','deleting','deleted')),
  pid                 INTEGER,
  admin_username      TEXT NOT NULL DEFAULT '',
  admin_password_enc  TEXT,
  is_public           INTEGER NOT NULL DEFAULT 0,
  dir                 TEXT NOT NULL,
  health_status       TEXT NOT NULL DEFAULT 'unknown' CHECK (health_status IN ('unknown','healthy','degraded','unhealthy')),
  health_message      TEXT NOT NULL DEFAULT '',
  health_checked_at   INTEGER,
  last_error          TEXT,
  deploy_job_id       TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  deleted_at          INTEGER
);
CREATE INDEX idx_instances_user ON instances(user_id, deleted_at);
CREATE INDEX idx_instances_status ON instances(status);

CREATE TABLE jobs (
  id           TEXT PRIMARY KEY,
  type         TEXT NOT NULL,
  owner_id     TEXT REFERENCES users(id) ON DELETE SET NULL,
  instance_id  TEXT REFERENCES instances(id) ON DELETE SET NULL,
  status       TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed','canceled')),
  priority     INTEGER NOT NULL DEFAULT 100,
  attempts     INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 1,
  run_at       INTEGER NOT NULL,
  started_at   INTEGER,
  finished_at  INTEGER,
  heartbeat_at INTEGER,
  locked_by    TEXT,
  error        TEXT,
  payload      TEXT NOT NULL DEFAULT '{}',
  result       TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX idx_jobs_claim ON jobs(status, run_at);
CREATE INDEX idx_jobs_instance ON jobs(instance_id, created_at);
CREATE INDEX idx_jobs_owner ON jobs(owner_id, created_at);

CREATE TABLE job_events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id  TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  ts      INTEGER NOT NULL,
  level   TEXT NOT NULL DEFAULT 'info' CHECK (level IN ('debug','info','warning','error')),
  step    TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL
);
CREATE INDEX idx_job_events_job ON job_events(job_id, id);

CREATE TABLE setup_requests (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  instance_id        TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  kind               TEXT NOT NULL CHECK (kind IN ('configure','import')),
  status             TEXT NOT NULL CHECK (status IN ('draft','invalid','validated','queued','running','succeeded','failed')),
  payload            TEXT NOT NULL DEFAULT '{}',
  validation_report  TEXT,
  job_id             TEXT,
  error              TEXT,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);
CREATE INDEX idx_setup_requests_instance ON setup_requests(instance_id, created_at);
CREATE INDEX idx_setup_requests_user ON setup_requests(user_id, created_at);

CREATE TABLE uploads (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  filename    TEXT NOT NULL,
  path        TEXT NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'csv',
  size_bytes  INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL
);
CREATE INDEX idx_uploads_instance ON uploads(instance_id, created_at);

CREATE TABLE backups (
  id                TEXT PRIMARY KEY,
  instance_id       TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  job_id            TEXT,
  label             TEXT NOT NULL DEFAULT '',
  kind              TEXT NOT NULL DEFAULT 'manual' CHECK (kind IN ('manual','scheduled','pre-update','pre-restore')),
  status            TEXT NOT NULL CHECK (status IN ('creating','available','failed','deleted')),
  path              TEXT,
  size_bytes        INTEGER NOT NULL DEFAULT 0,
  sha256            TEXT,
  verified          INTEGER NOT NULL DEFAULT 0,
  verification_report TEXT,
  tabbycat_version  TEXT,
  created_at        INTEGER NOT NULL,
  deleted_at        INTEGER
);
CREATE INDEX idx_backups_instance ON backups(instance_id, created_at);

CREATE TABLE maintenance_tasks (
  id          TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  user_id     TEXT REFERENCES users(id) ON DELETE SET NULL,
  kind        TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('running','succeeded','failed')),
  job_id      TEXT,
  summary     TEXT NOT NULL DEFAULT '',
  detail      TEXT NOT NULL DEFAULT '{}',
  created_at  INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX idx_maintenance_instance ON maintenance_tasks(instance_id, created_at);

CREATE TABLE audit_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          INTEGER NOT NULL,
  actor_id    TEXT,
  actor_email TEXT NOT NULL DEFAULT '',
  action      TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT '',
  target_id   TEXT NOT NULL DEFAULT '',
  ip          TEXT NOT NULL DEFAULT '',
  meta        TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX idx_audit_ts ON audit_events(ts);
CREATE INDEX idx_audit_actor ON audit_events(actor_id, ts);

CREATE TABLE schedules (
  id               TEXT PRIMARY KEY,
  instance_id      TEXT REFERENCES instances(id) ON DELETE CASCADE,
  kind             TEXT NOT NULL CHECK (kind IN ('health_check','backup')),
  enabled          INTEGER NOT NULL DEFAULT 1,
  interval_minutes INTEGER NOT NULL,
  next_run_at      INTEGER NOT NULL,
  last_run_at      INTEGER,
  created_at       INTEGER NOT NULL
);
CREATE INDEX idx_schedules_next ON schedules(enabled, next_run_at);
`,
  },
  {
    version: 2,
    name: "instance_access_token",
    sql: `
ALTER TABLE instances ADD COLUMN access_token TEXT NOT NULL DEFAULT '';
`,
  },
  {
    version: 3,
    name: "ai_daily_usage",
    sql: `
ALTER TABLE users ADD COLUMN timezone TEXT NOT NULL DEFAULT '';
ALTER TABLE uploads ADD COLUMN sha256 TEXT NOT NULL DEFAULT '';
CREATE INDEX idx_uploads_dedupe ON uploads(instance_id, sha256);

CREATE TABLE ai_usage (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  local_day  TEXT NOT NULL,
  used       INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, local_day)
);

CREATE TABLE ai_replies (
  request_id TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  model      TEXT NOT NULL DEFAULT '',
  rating     TEXT CHECK (rating IN ('up','down')),
  note       TEXT NOT NULL DEFAULT '',
  tags       TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_ai_replies_user ON ai_replies(user_id, created_at);
`,
  },
  {
    version: 4,
    name: "object_storage_references",
    sql: `
-- Uploads and backups can now live in an object store. The key is the object
-- name inside the store; the driver records which store wrote it, so changing
-- LINTEL_STORAGE_DRIVER later fails with an explanation instead of returning
-- the wrong bytes. Rows created before this migration keep working from path.
ALTER TABLE uploads ADD COLUMN storage_key TEXT;
ALTER TABLE uploads ADD COLUMN storage_driver TEXT;
ALTER TABLE uploads ADD COLUMN content_type TEXT;
CREATE INDEX idx_uploads_storage_key ON uploads(storage_key);

ALTER TABLE backups ADD COLUMN storage_key TEXT;
ALTER TABLE backups ADD COLUMN storage_driver TEXT;
CREATE INDEX idx_backups_storage_key ON backups(storage_key);
`,
  },
  {
    version: 5,
    name: "durable_ai_operations_and_deploy_stages",
    sql: `
-- Where a deployment got to, so a failure names the real stage instead of just
-- turning the tournament "failed".
ALTER TABLE instances ADD COLUMN deploy_stage TEXT NOT NULL DEFAULT '';
ALTER TABLE instances ADD COLUMN deploy_stage_at INTEGER;
ALTER TABLE instances ADD COLUMN deploy_stage_history TEXT NOT NULL DEFAULT '[]';

-- A long assistant request is an operation with its own identity, not an HTTP
-- request. The request key makes a repeat of the same message return the same
-- operation instead of running it twice.
CREATE TABLE ai_operations (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_key     TEXT NOT NULL,
  conversation_id TEXT NOT NULL DEFAULT '',
  instance_id     TEXT,
  status          TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed')),
  request         TEXT NOT NULL,
  result          TEXT,
  error           TEXT,
  error_kind      TEXT,
  progress        TEXT NOT NULL DEFAULT '[]',
  steps           TEXT NOT NULL DEFAULT '[]',
  created_at      INTEGER NOT NULL,
  started_at      INTEGER,
  finished_at     INTEGER,
  heartbeat_at    INTEGER,
  updated_at      INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_ai_operations_request ON ai_operations(user_id, request_key);
CREATE INDEX idx_ai_operations_conversation ON ai_operations(user_id, conversation_id, created_at);

-- One row per tool call. A retried operation finds the recorded result and
-- returns it rather than creating a second tournament, import or backup.
CREATE TABLE ai_operation_calls (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  operation_id TEXT NOT NULL REFERENCES ai_operations(id) ON DELETE CASCADE,
  call_key     TEXT NOT NULL,
  tool         TEXT NOT NULL,
  ok           INTEGER NOT NULL,
  output       TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_ai_operation_calls_key ON ai_operation_calls(operation_id, call_key);
`,
  },
];
