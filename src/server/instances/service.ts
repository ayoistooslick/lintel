import { getDb, now } from "../db";
import { config } from "../config";
import { isValidSlug, newId } from "../lib/ids";
import { conflict, validationFailed } from "../lib/errors";
import type { HealthStatus, InstanceDto, InstanceStatus } from "../../shared/types";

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

export function allocatePort(): number {
  const db = getDb();
  const used = new Set(
    (db.query("SELECT port FROM instances WHERE deleted_at IS NULL").all() as { port: number }[]).map((r) => r.port),
  );
  for (let port = config.portRangeStart; port <= config.portRangeEnd; port++) {
    if (!used.has(port)) return port;
  }
  throw conflict("No free ports available in the configured range; delete an instance first");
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
  updateInstance(id, { status, last_error: lastError === undefined ? undefined : lastError });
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
    hasAdminCredentials: Boolean(row.admin_password_enc),
  };
}
