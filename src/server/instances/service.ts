import { getDb, now } from "../db";
import { config } from "../config";
import { isValidSlug, newId } from "../lib/ids";
import { conflict, validationFailed } from "../lib/errors";
import { createLogger } from "../lib/logger";
import { canRebuildInstance, readDeployStage } from "./stages";
import type { HealthStatus, InstanceDto, InstanceStatus } from "../../shared/types";

const log = createLogger("instances");

export interface InstanceRow {
  id: string;
  user_id: string;
  name: string;
  slug: string;
  tabbycat_version: string;
  rounds: number;
  port: number;
  status: InstanceStatus;
  pid: number | null;
  admin_username: string;
  admin_password_enc: string | null;
  is_public: number;
  dir: string;
  health_status: HealthStatus;
  health_message: string;
  health_checked_at: number | null;
  last_error: string | null;
  deploy_job_id: string | null;
  deploy_stage: string;
  deploy_stage_at: number | null;
  deploy_stage_history: string;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  access_token: string;
}

/** URL path segments that Lintel itself owns. */
export const RESERVED_SLUGS = new Set([
  "api",
  "t",
  "admin",
  "auth",
  "account",
  "deposit",
  "assets",
  "static",
  "media",
  "health",
  "system",
  "me",
  "login",
  "register",
  "logout",
]);

export function assertValidSlug(slug: string): void {
  if (!isValidSlug(slug)) {
    throw validationFailed(
      "Invalid identifier: use 2-50 lowercase letters, numbers or hyphens (must start and end with a letter or number)",
    );
  }
  if (RESERVED_SLUGS.has(slug)) {
    throw validationFailed(`"${slug}" is a reserved identifier. Choose another.`);
  }
}

/**
 * Reserve a port for a new instance.
 *
 * The `port` column is UNIQUE across every row, including soft-deleted ones,
 * so this has to consider deleted rows too: reusing their port would make the
 * INSERT fail. Deletions release their port (see `releaseInstancePort`), which
 * keeps the range from slowly filling up with tombstones.
 */
export function allocatePort(): number {
  const db = getDb();
  const used = new Set(
    (db.query("SELECT port FROM instances WHERE port > 0").all() as { port: number }[]).map(
      (r) => r.port,
    ),
  );
  for (let port = config.portRangeStart; port <= config.portRangeEnd; port++) {
    // Lintel's own listening port is never handed to a tournament: in hosted
    // environments the panel and its instances share one port range.
    if (used.has(port) || port === config.port) continue;
    return port;
  }
  throw conflict(
    "All available ports are in use. Remove a tournament you no longer need, or raise the port range, then try again.",
  );
}

/**
 * Give a deleted instance's port back to the pool.
 *
 * The row is kept for history, so the port is moved to a negative, unused value
 * rather than freed as NULL (the column is NOT NULL UNIQUE).
 */
export function releaseInstancePort(instanceId: string): void {
  const db = getDb();
  const lowest = (db.query("SELECT MIN(port) AS m FROM instances WHERE port < 0").get() as {
    m: number | null;
  }).m;
  const next = lowest === null ? -1 : lowest - 1;
  db.query("UPDATE instances SET port = ? WHERE id = ? AND port > 0").run(next, instanceId);
}

/**
 * Move an instance off Lintel's own listening port.
 *
 * A panel restart claims its port before instances come back up, so an older
 * tournament that was allocated that port cannot come back on it: gunicorn
 * would fail to bind forever. Reassign such an instance a fresh port at boot.
 */
export function reassignPortIfConflictingWithPanel(instance: InstanceRow): { instance: InstanceRow; moved: boolean } {
  if (instance.port !== config.port) return { instance, moved: false };
  const port = allocatePort();
  getDb().query("UPDATE instances SET port = ? WHERE id = ?").run(port, instance.id);
  const updated = getInstance(instance.id)!;
  log.info("reassigned an instance port that collided with the panel", {
    instance: instance.slug,
    from: instance.port,
    to: port,
  });
  return { instance: updated, moved: true };
}

export function createInstanceRow(input: {
  userId: string;
  name: string;
  slug: string;
  version: string;
  rounds: number;
  dir: string;
}): InstanceRow {
  const db = getDb();
  assertValidSlug(input.slug);
  const existing = db.query("SELECT id FROM instances WHERE slug = ?").get(input.slug);
  if (existing) throw conflict(`An instance with the identifier "${input.slug}" already exists`);
  const activeCount = (
    db.query("SELECT COUNT(*) AS c FROM instances WHERE user_id = ? AND deleted_at IS NULL").get(input.userId) as {
      c: number;
    }
  ).c;
  if (activeCount >= config.maxInstances) {
    throw conflict(`You already have the maximum of ${config.maxInstances} instances. Delete one to create another.`);
  }
  const id = newId("ins");
  const port = allocatePort();
  const ts = now();
  db.query(
    `INSERT INTO instances (id, user_id, name, slug, tabbycat_version, rounds, port, status,
       pid, admin_username, admin_password_enc, is_public, dir, health_status, health_message,
       health_checked_at, last_error, deploy_job_id, created_at, updated_at, deleted_at, access_token)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, '', NULL, 0, ?, 'unknown', '', NULL, NULL, NULL, ?, ?, NULL, ?)`,
  ).run(id, input.userId, input.name, input.slug, input.version, input.rounds, port, input.dir, ts, ts, newId("atk"));
  return getInstance(id)!;
}

export function getInstance(id: string): InstanceRow | null {
  return (
    (getDb()
      .query("SELECT * FROM instances WHERE id = ? AND deleted_at IS NULL")
      .get(id) as InstanceRow | undefined) ?? null
  );
}

export function getInstanceBySlug(slug: string): InstanceRow | null {
  return (
    (getDb().query("SELECT * FROM instances WHERE slug = ? AND deleted_at IS NULL").get(slug) as
      | InstanceRow
      | undefined) ?? null
  );
}

export function listInstancesForUser(userId: string): InstanceRow[] {
  return getDb()
    .query("SELECT * FROM instances WHERE user_id = ? AND deleted_at IS NULL ORDER BY created_at DESC")
    .all(userId) as InstanceRow[];
}

export function listAllInstances(limit = 200): InstanceRow[] {
  return getDb()
    .query("SELECT * FROM instances WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT ?")
    .all(limit) as InstanceRow[];
}

export function updateInstance(id: string, patch: Partial<Record<keyof InstanceRow, unknown>>): void {
  const keys = Object.keys(patch);
  if (keys.length === 0) return;
  const sets = keys.map((k) => `${k} = ?`).join(", ");
  const values = keys.map((k) => patch[k as keyof InstanceRow]);
  getDb()
    .query(`UPDATE instances SET ${sets}, updated_at = ? WHERE id = ?`)
    .run(...(values as never[]), now(), id);
}

export function setInstanceStatus(id: string, status: InstanceStatus, lastError?: string | null): void {
  // Only touch last_error when a value is given: binding `undefined` into the
  // UPDATE would fail, and silently clearing the message would hide the cause
  // of a failure from the user.
  updateInstance(id, lastError === undefined ? { status } : { status, last_error: lastError });
}

export function toInstanceDto(row: InstanceRow): InstanceDto {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    slug: row.slug,
    tabbycatVersion: row.tabbycat_version,
    rounds: row.rounds,
    port: row.port,
    status: row.status,
    pid: row.pid,
    isPublic: row.is_public === 1,
    healthStatus: row.health_status,
    healthMessage: row.health_message,
    healthCheckedAt: row.health_checked_at,
    lastError: row.last_error,
    deployJobId: row.deploy_job_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    urlPath: `/t/${row.slug}/`,
    url: `${config.baseUrl}/t/${row.slug}/`,
    /** Whether the tournament has an administrator account Lintel can sign you into. */
    hasAdminAccount: Boolean(row.admin_username),
    adminAccount: row.admin_username || null,
    deployStage: readDeployStage(row),
    canRebuild: canRebuildInstance(row),
  };
}
