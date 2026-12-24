export interface Migration {
  version: number;
  name: string;
  sql: string;
}

/**
 * Ordered PostgreSQL migrations. Each runs in a transaction and is recorded in
 * `schema_migrations`. Never edit an applied migration; add a new one.
 *
 * Timestamps are BIGINT epoch milliseconds to keep the existing API contract.
 * Flags that were SQLite integers stay SMALLINT so existing comparisons keep
 * their meaning; every other type is native PostgreSQL.
 */
export const migrations: Migration[] = [
  {
    version: 1,
    name: "initial_postgres_schema",
    sql: `
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user','admin')),
  disabled      SMALLINT NOT NULL DEFAULT 0,
  created_at    BIGINT NOT NULL,
  updated_at    BIGINT NOT NULL,
  timezone      TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS sessions (
  id           TEXT PRIMARY KEY,
  token_hash   TEXT NOT NULL UNIQUE,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   BIGINT NOT NULL,
  expires_at   BIGINT NOT NULL,
  last_seen_at BIGINT NOT NULL,
  user_agent   TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS instances (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name                TEXT NOT NULL,
  slug                TEXT NOT NULL,
  tabbycat_version    TEXT NOT NULL,
  rounds              INTEGER NOT NULL DEFAULT 5,
  port                INTEGER NOT NULL UNIQUE,
  status              TEXT NOT NULL CHECK (status IN ('pending','deploying','recovering','running','stopped','failed','error','deleting','deleted')),
  pid                 INTEGER,
  admin_username      TEXT NOT NULL DEFAULT '',
  admin_password_enc  TEXT,
  is_public           SMALLINT NOT NULL DEFAULT 0,
  dir                 TEXT NOT NULL,
  health_status       TEXT NOT NULL DEFAULT 'unknown' CHECK (health_status IN ('unknown','healthy','degraded','unhealthy')),
  health_message      TEXT NOT NULL DEFAULT '',
  health_checked_at   BIGINT,
  last_error          TEXT,
  deploy_job_id       TEXT,
  deploy_stage        TEXT NOT NULL DEFAULT '',
  deploy_stage_at     BIGINT,
  deploy_stage_history TEXT NOT NULL DEFAULT '[]',
  access_token        TEXT NOT NULL DEFAULT '',
  created_at          BIGINT NOT NULL,
  updated_at          BIGINT NOT NULL,
  deleted_at          BIGINT
);
CREATE INDEX IF NOT EXISTS idx_instances_user ON instances(user_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_instances_status ON instances(status);
-- A slug is unique among live tournaments; deleted rows keep their history.
CREATE UNIQUE INDEX IF NOT EXISTS idx_instances_live_slug ON instances(slug) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS jobs (
  id              TEXT PRIMARY KEY,
  type            TEXT NOT NULL,
  owner_id        TEXT REFERENCES users(id) ON DELETE SET NULL,
  instance_id     TEXT REFERENCES instances(id) ON DELETE SET NULL,
  status          TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed','canceled')),
  priority        INTEGER NOT NULL DEFAULT 100,
  attempts        INTEGER NOT NULL DEFAULT 0,
  max_attempts    INTEGER NOT NULL DEFAULT 1,
  run_at          BIGINT NOT NULL,
  started_at      BIGINT,
  finished_at     BIGINT,
  heartbeat_at    BIGINT,
  lease_expires_at BIGINT,
  locked_by       TEXT,
  idempotency_key TEXT,
  error           TEXT,
  payload         TEXT NOT NULL DEFAULT '{}',
  result          TEXT,
  created_at      BIGINT NOT NULL,
  updated_at      BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_claim ON jobs(status, run_at);
CREATE INDEX IF NOT EXISTS idx_jobs_instance ON jobs(instance_id, created_at);
CREATE INDEX IF NOT EXISTS idx_jobs_owner ON jobs(owner_id, created_at);
-- A second queued/running job of the same type for one tournament is refused,
-- so a double click or a retried request cannot deploy it twice.
CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_active_instance_type
  ON jobs(instance_id, type)
  WHERE status IN ('queued','running') AND instance_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_idempotency_key
  ON jobs(idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS job_events (
  id      BIGSERIAL PRIMARY KEY,
  job_id  TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  ts      BIGINT NOT NULL,
  level   TEXT NOT NULL DEFAULT 'info' CHECK (level IN ('debug','info','warning','error')),
  step    TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_job_events_job ON job_events(job_id, id);

CREATE TABLE IF NOT EXISTS setup_requests (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  instance_id       TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  kind              TEXT NOT NULL CHECK (kind IN ('configure','import')),
  status            TEXT NOT NULL CHECK (status IN ('draft','invalid','validated','queued','running','succeeded','failed')),
  payload           TEXT NOT NULL DEFAULT '{}',
  validation_report TEXT,
  job_id            TEXT,
  error             TEXT,
  created_at        BIGINT NOT NULL,
  updated_at        BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_setup_requests_instance ON setup_requests(instance_id, created_at);
CREATE INDEX IF NOT EXISTS idx_setup_requests_user ON setup_requests(user_id, created_at);

CREATE TABLE IF NOT EXISTS uploads (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  instance_id    TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  filename       TEXT NOT NULL,
  path           TEXT NOT NULL,
  kind           TEXT NOT NULL DEFAULT 'csv',
  size_bytes     BIGINT NOT NULL DEFAULT 0,
  created_at     BIGINT NOT NULL,
  sha256         TEXT NOT NULL DEFAULT '',
  storage_key    TEXT,
  storage_driver TEXT,
  content_type   TEXT
);
CREATE INDEX IF NOT EXISTS idx_uploads_instance ON uploads(instance_id, created_at);
CREATE INDEX IF NOT EXISTS idx_uploads_storage_key ON uploads(storage_key);
CREATE INDEX IF NOT EXISTS idx_uploads_dedupe ON uploads(instance_id, sha256);

CREATE TABLE IF NOT EXISTS backups (
  id                  TEXT PRIMARY KEY,
  instance_id         TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  job_id              TEXT,
  label               TEXT NOT NULL DEFAULT '',
  kind                TEXT NOT NULL DEFAULT 'manual' CHECK (kind IN ('manual','scheduled','pre-update','pre-restore')),
  status              TEXT NOT NULL CHECK (status IN ('creating','available','failed','deleted')),
  path                TEXT,
  size_bytes          BIGINT NOT NULL DEFAULT 0,
  sha256              TEXT,
  verified            SMALLINT NOT NULL DEFAULT 0,
  verification_report TEXT,
  tabbycat_version    TEXT,
  storage_key         TEXT,
  storage_driver      TEXT,
  created_at          BIGINT NOT NULL,
  deleted_at          BIGINT
);
CREATE INDEX IF NOT EXISTS idx_backups_instance ON backups(instance_id, created_at);
CREATE INDEX IF NOT EXISTS idx_backups_storage_key ON backups(storage_key);

CREATE TABLE IF NOT EXISTS maintenance_tasks (
  id          TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  user_id     TEXT REFERENCES users(id) ON DELETE SET NULL,
  kind        TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('running','succeeded','failed')),
  job_id      TEXT,
  summary     TEXT NOT NULL DEFAULT '',
  detail      TEXT NOT NULL DEFAULT '{}',
  created_at  BIGINT NOT NULL,
  finished_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_maintenance_instance ON maintenance_tasks(instance_id, created_at);

CREATE TABLE IF NOT EXISTS audit_events (
  id          BIGSERIAL PRIMARY KEY,
  ts          BIGINT NOT NULL,
  actor_id    TEXT,
  actor_email TEXT NOT NULL DEFAULT '',
  action      TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT '',
  target_id   TEXT NOT NULL DEFAULT '',
  ip          TEXT NOT NULL DEFAULT '',
  meta        TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_events(ts);
CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_events(actor_id, ts);

CREATE TABLE IF NOT EXISTS schedules (
  id               TEXT PRIMARY KEY,
  instance_id      TEXT REFERENCES instances(id) ON DELETE CASCADE,
  kind             TEXT NOT NULL CHECK (kind IN ('health_check','backup')),
  enabled          SMALLINT NOT NULL DEFAULT 1,
  interval_minutes INTEGER NOT NULL,
  next_run_at      BIGINT NOT NULL,
  last_run_at      BIGINT,
  created_at       BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_schedules_next ON schedules(enabled, next_run_at);

CREATE TABLE IF NOT EXISTS ai_usage (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  local_day  TEXT NOT NULL,
  used       INTEGER NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (user_id, local_day)
);

CREATE TABLE IF NOT EXISTS ai_replies (
  request_id TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  model      TEXT NOT NULL DEFAULT '',
  rating     TEXT CHECK (rating IN ('up','down')),
  note       TEXT NOT NULL DEFAULT '',
  tags       TEXT NOT NULL DEFAULT '[]',
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_replies_user ON ai_replies(user_id, created_at);

CREATE TABLE IF NOT EXISTS ai_operations (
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
  created_at      BIGINT NOT NULL,
  started_at      BIGINT,
  finished_at     BIGINT,
  heartbeat_at    BIGINT,
  updated_at      BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_operations_request ON ai_operations(user_id, request_key);
CREATE INDEX IF NOT EXISTS idx_ai_operations_conversation ON ai_operations(user_id, conversation_id, created_at);

CREATE TABLE IF NOT EXISTS ai_operation_calls (
  id           BIGSERIAL PRIMARY KEY,
  operation_id TEXT NOT NULL REFERENCES ai_operations(id) ON DELETE CASCADE,
  call_key     TEXT NOT NULL,
  tool         TEXT NOT NULL,
  ok           SMALLINT NOT NULL,
  output       TEXT NOT NULL,
  created_at   BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_operation_calls_key ON ai_operation_calls(operation_id, call_key);
`,
  },
  {
    version: 2,
    name: "billing_paystack",
    sql: `
CREATE TABLE IF NOT EXISTS billing_plans (
  id                 TEXT PRIMARY KEY,
  currency           TEXT NOT NULL,
  amount_minor       BIGINT NOT NULL,
  interval           TEXT NOT NULL DEFAULT 'monthly',
  name               TEXT NOT NULL,
  paystack_plan_code TEXT,
  paystack_plan_id   TEXT,
  created_at         BIGINT NOT NULL,
  updated_at         BIGINT NOT NULL,
  UNIQUE (currency, amount_minor, interval)
);

CREATE TABLE IF NOT EXISTS billing_subscriptions (
  id                       TEXT PRIMARY KEY,
  user_id                  TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  plan_id                  TEXT REFERENCES billing_plans(id),
  currency                 TEXT NOT NULL,
  amount_minor             BIGINT NOT NULL,
  checkout_reference       TEXT,
  paystack_customer_code   TEXT,
  paystack_subscription_code TEXT,
  paystack_email_token     TEXT,
  status                   TEXT NOT NULL CHECK (status IN ('active','pending','past_due','cancelled','expired','unpaid')),
  current_period_start     BIGINT,
  current_period_end       BIGINT,
  next_payment_date        BIGINT,
  cancel_at_period_end     SMALLINT NOT NULL DEFAULT 0,
  canceled_at              BIGINT,
  grace_until              BIGINT,
  created_at               BIGINT NOT NULL,
  updated_at               BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_billing_subscriptions_status ON billing_subscriptions(status);
CREATE INDEX IF NOT EXISTS idx_billing_subscriptions_customer ON billing_subscriptions(paystack_customer_code);

CREATE TABLE IF NOT EXISTS billing_payments (
  id                      TEXT PRIMARY KEY,
  user_id                 TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subscription_id         TEXT REFERENCES billing_subscriptions(id) ON DELETE SET NULL,
  paystack_reference       TEXT NOT NULL UNIQUE,
  paystack_transaction_id TEXT,
  amount_minor            BIGINT NOT NULL,
  currency                TEXT NOT NULL,
  status                  TEXT NOT NULL CHECK (status IN ('pending','success','failed')),
  failure_reason          TEXT NOT NULL DEFAULT '',
  paid_at                 BIGINT,
  created_at              BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_billing_payments_user ON billing_payments(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_billing_payments_subscription ON billing_payments(subscription_id, created_at);

CREATE TABLE IF NOT EXISTS billing_webhook_events (
  id             TEXT PRIMARY KEY,
  event_type     TEXT NOT NULL,
  paystack_reference TEXT,
  processed_at   BIGINT NOT NULL,
  payload        TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_billing_webhook_events_type ON billing_webhook_events(event_type, processed_at);
`,
  },
  {
    version: 3,
    name: "billing_direct_debit_and_plan_errors",
    sql: `
-- How the customer pays: card checkout or a Nigerian bank direct debit mandate.
ALTER TABLE billing_subscriptions
  ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT 'card',
  ADD COLUMN IF NOT EXISTS mandate_reference TEXT,
  -- pending | created | active | failed | inactive. A mandate being active is
  -- never enough for access; a successful payment is still required.
  ADD COLUMN IF NOT EXISTS mandate_status TEXT,
  ADD COLUMN IF NOT EXISTS paystack_authorization_code TEXT,
  ADD COLUMN IF NOT EXISTS paystack_customer_id TEXT,
  ADD COLUMN IF NOT EXISTS mandate_bank TEXT,
  ADD COLUMN IF NOT EXISTS mandate_last4 TEXT,
  ADD COLUMN IF NOT EXISTS mandate_activated_at BIGINT;
CREATE INDEX IF NOT EXISTS idx_billing_subscriptions_mandate
  ON billing_subscriptions(mandate_reference);
CREATE INDEX IF NOT EXISTS idx_billing_subscriptions_authorization
  ON billing_subscriptions(paystack_authorization_code);

-- The last provider failure is kept with the plan, so a rejected plan is never
-- reported as available just because this request did not retry the call.
ALTER TABLE billing_plans
  ADD COLUMN IF NOT EXISTS last_error TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS last_error_at BIGINT;
`,
  },
  {
    version: 4,
    name: "plans_invitations_complimentary_onboarding",
    sql: `
-- Complimentary (admin-granted) subscriptions must be distinguishable from
-- paid ones, and carry who granted them, when, why and when they expire.
ALTER TABLE billing_subscriptions
  ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'paid',
  ADD COLUMN IF NOT EXISTS granted_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS granted_at BIGINT,
  ADD COLUMN IF NOT EXISTS grant_expires_at BIGINT,
  ADD COLUMN IF NOT EXISTS grant_reason TEXT;
CREATE INDEX IF NOT EXISTS idx_billing_subscriptions_source ON billing_subscriptions(source);

-- Single-use invitations. The token is stored hashed; only the raw token is
-- ever sent to the recipient.
CREATE TABLE IF NOT EXISTS invitations (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL,
  token_hash    TEXT NOT NULL UNIQUE,
  created_by    TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at    BIGINT NOT NULL,
  expires_at    BIGINT NOT NULL,
  used_at       BIGINT,
  used_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  complimentary_days INTEGER NOT NULL DEFAULT 0,
  complimentary_reason TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_invitations_email ON invitations(email);

-- Email verification for new accounts.
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at BIGINT;

-- Free-plan tournament lifetime.
ALTER TABLE instances ADD COLUMN IF NOT EXISTS expires_at BIGINT;
CREATE INDEX IF NOT EXISTS idx_instances_expires ON instances(expires_at);

-- Onboarding progress, persisted per user.
CREATE TABLE IF NOT EXISTS onboarding_progress (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  checklist TEXT NOT NULL DEFAULT '{}',
  tour_state TEXT NOT NULL DEFAULT '{}',
  updated_at BIGINT NOT NULL
);
`,
  },
  {
    version: 5,
    name: "account_plan",
    sql: `
ALTER TABLE users ADD COLUMN IF NOT EXISTS plan TEXT NOT NULL DEFAULT 'free';
CREATE INDEX IF NOT EXISTS idx_users_plan ON users(plan);
`,
  },
  {
    version: 6,
    name: "persistent_sessions",
    sql: `
-- Sessions no longer have a routine expiry. Preserve every session that is
-- still valid across this release; expired legacy rows stay expired and are
-- removed by the normal purge. Value 0 means "until logout or revocation".
UPDATE sessions SET expires_at = 0
WHERE expires_at > (EXTRACT(EPOCH FROM now()) * 1000)::bigint;
`,
  },
  {
    version: 7,
    name: "onboarding_dismissal",
    sql: `
-- Null means onboarding is still shown. A timestamp means the person dismissed
-- the whole getting-started experience and it must not appear again until
-- they choose to restore it.
ALTER TABLE onboarding_progress
  ADD COLUMN IF NOT EXISTS dismissed_at BIGINT;
`,
  },
  {
    version: 8,
    name: "notifications_checkout_recovery_expiry_reminders",
    sql: `
-- Recoverable checkout: keep the provider authorization URL and expiry for the
-- pending attempt, so closing the Paystack tab does not strand the account.
ALTER TABLE billing_subscriptions
  ADD COLUMN IF NOT EXISTS checkout_authorization_url TEXT,
  ADD COLUMN IF NOT EXISTS checkout_expires_at BIGINT,
  ADD COLUMN IF NOT EXISTS checkout_status TEXT,
  ADD COLUMN IF NOT EXISTS checkout_plan_interval TEXT;

-- When the client last polled an AI operation. Completion notifications are
-- sent only when nobody is watching the conversation.
ALTER TABLE ai_operations ADD COLUMN IF NOT EXISTS viewed_at BIGINT;

-- Consecutive health-check failures. One transient failure degrades the status
-- without declaring the tournament disconnected; repeated failures do.
ALTER TABLE instances ADD COLUMN IF NOT EXISTS health_failure_count INTEGER NOT NULL DEFAULT 0;

-- Per-account notification preferences. Every category defaults on; users can
-- disable individual categories or all browser notifications.
CREATE TABLE IF NOT EXISTS notification_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  enabled SMALLINT NOT NULL DEFAULT 1,
  tournament_updates SMALLINT NOT NULL DEFAULT 1,
  deployment_failures SMALLINT NOT NULL DEFAULT 1,
  ai_replies SMALLINT NOT NULL DEFAULT 1,
  expiry_reminders SMALLINT NOT NULL DEFAULT 1,
  billing_events SMALLINT NOT NULL DEFAULT 1,
  account_errors SMALLINT NOT NULL DEFAULT 1,
  updated_at BIGINT NOT NULL
);

-- One row per browser/service-worker subscription, owned by exactly one account.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  expiration_time BIGINT,
  user_agent TEXT NOT NULL DEFAULT '',
  failure_count INTEGER NOT NULL DEFAULT 0,
  last_success_at BIGINT,
  last_failure_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(user_id);

-- Every important event creates one delivery row per account. The unique key
-- makes duplicate delivery impossible across webhooks, retries and channels.
CREATE TABLE IF NOT EXISTS notification_deliveries (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event_key TEXT NOT NULL,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'in_app' CHECK (status IN ('in_app','sent','suppressed')),
  seen_at BIGINT,
  created_at BIGINT NOT NULL,
  UNIQUE (user_id, event_key)
);
CREATE INDEX IF NOT EXISTS idx_notification_deliveries_user ON notification_deliveries(user_id, created_at DESC);

-- Exactly two reminders per Free tournament: 12 hours and 1 hour before the
-- server-authoritative expiry. The sent/skipped state survives restarts.
CREATE TABLE IF NOT EXISTS instance_expiry_reminders (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('12h','1h')),
  due_at BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','skipped','cancelled')),
  sent_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE (instance_id, kind)
);
CREATE INDEX IF NOT EXISTS idx_expiry_reminders_due ON instance_expiry_reminders(status, due_at);
CREATE INDEX IF NOT EXISTS idx_expiry_reminders_user ON instance_expiry_reminders(user_id, status);
`,
  },
  {
    version: 9,
    name: "account_verification_and_password_recovery",
    sql: `
-- Single-use, expiring tokens for email verification and password recovery.
-- Only the SHA-256 hash of the raw token is stored. Raw tokens live only in
-- the email link handed to the account owner.
CREATE TABLE IF NOT EXISTS auth_tokens (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose    TEXT NOT NULL CHECK (purpose IN ('email_verification','password_reset')),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at BIGINT NOT NULL,
  used_at    BIGINT,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_user_purpose
  ON auth_tokens(user_id, purpose, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_expires
  ON auth_tokens(expires_at);

-- Existing accounts were created before email verification existed. Do not
-- lock them out: mark them verified from their original creation time. New
-- registrations leave email_verified_at NULL until the owner proves control.
UPDATE users
SET email_verified_at = COALESCE(email_verified_at, created_at)
WHERE email_verified_at IS NULL;
`,
  },
  {
    version: 10,
    name: "admin_account_states_permissions_and_invitations",
    sql: `
-- Explicit account state, independent permission restrictions, and reason text.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS account_status TEXT NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS status_reason TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS status_updated_at BIGINT,
  ADD COLUMN IF NOT EXISTS suspended_until BIGINT,
  ADD COLUMN IF NOT EXISTS restrictions TEXT NOT NULL DEFAULT '[]';

-- Legacy disabled accounts become banned so existing access stays revoked.
UPDATE users
SET account_status = 'banned',
    disabled = 1,
    status_updated_at = COALESCE(status_updated_at, updated_at)
WHERE disabled = 1 AND account_status = 'active';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'users_account_status_check'
  ) THEN
    ALTER TABLE users
      ADD CONSTRAINT users_account_status_check
      CHECK (account_status IN ('active','suspended','banned'));
  END IF;
END $$;

-- Invitations: optional recipient email ('' means unrestricted), expiry/revoke
-- timestamps, label/note, and whether complimentary access is granted.
ALTER TABLE invitations
  ADD COLUMN IF NOT EXISTS label TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS revoked_at BIGINT,
  ADD COLUMN IF NOT EXISTS revoked_by TEXT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE invitations
  ADD COLUMN IF NOT EXISTS complimentary_access SMALLINT;
UPDATE invitations
SET complimentary_access = CASE WHEN complimentary_days > 0 THEN 1 ELSE 0 END
WHERE complimentary_access IS NULL;
ALTER TABLE invitations
  ALTER COLUMN complimentary_access SET DEFAULT 1,
  ALTER COLUMN complimentary_access SET NOT NULL;
CREATE INDEX IF NOT EXISTS idx_invitations_status ON invitations(used_at, revoked_at, expires_at);
`,
  },
  {
    version: 11,
    name: "retain_payment_records_after_account_deletion",
    sql: `
-- Financial payment records are kept for accounting and dispute handling after
-- an account is deleted. The link to the account is removed (user_id becomes
-- NULL) so the retained record carries no account identity.
ALTER TABLE billing_payments ALTER COLUMN user_id DROP NOT NULL;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'billing_payments_user_id_fkey'
  ) THEN
    ALTER TABLE billing_payments DROP CONSTRAINT billing_payments_user_id_fkey;
  END IF;
  ALTER TABLE billing_payments
    ADD CONSTRAINT billing_payments_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL;
END $$;
`,
  },
  {
    version: 12,
    name: "ai_operation_streaming_partial_text",
    sql: `
-- Streamed assistant text while an operation is still running. Cleared when
-- the operation settles; the final reply lives in result.
ALTER TABLE ai_operations ADD COLUMN IF NOT EXISTS partial TEXT;

-- "canceled" is a normal terminal state when the person presses Stop.
-- The original table constraint only allowed queued/running/succeeded/failed.
ALTER TABLE ai_operations DROP CONSTRAINT IF EXISTS ai_operations_status_check;
ALTER TABLE ai_operations ADD CONSTRAINT ai_operations_status_check
  CHECK (status IN ('queued','running','succeeded','failed','canceled'));
`,
  },
];
