import { getDb, now, transaction, type DbClient } from "../db";
import { config } from "../config";
import { isValidSlug, newId } from "../lib/ids";
import { conflict, forbidden, validationFailed } from "../lib/errors";
import { createLogger } from "../lib/logger";
import { canRebuildInstance, readDeployStage } from "./stages";
import type { HealthStatus, InstanceDto, InstanceStatus } from "../../shared/types";
import { validateTournamentName } from "../../shared/preferences";
import { APP_LEVEL_PATHS } from "../http/appLevelPaths";
import { tournamentUrlForSlug } from "../http/hosts";
import { isPaidSubscription } from "../billing/service";
import { scheduleExpiryReminders } from "../notifications/reminders";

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
  health_failure_count?: number;
  last_error: string | null;
  deploy_job_id: string | null;
  deploy_stage: string;
  deploy_stage_at: number | null;
  deploy_stage_history: string;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  access_token: string;
  expires_at: number | null;
}

/**
 * URL path segments that Lintel itself owns, plus the pages Tabbycat serves at
 * its own root (`/t/accounts/login/` and so on). A tournament identifier must
 * never collide with either, or a real page would be shadowed.
 */
export const RESERVED_SLUGS = new Set([
  ...APP_LEVEL_PATHS,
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

const INSTANCE_COLUMNS = new Set<keyof InstanceRow>([
  "name",
  "slug",
  "tabbycat_version",
  "rounds",
  "port",
  "status",
  "pid",
  "admin_username",
  "admin_password_enc",
  "is_public",
  "dir",
  "health_status",
  "health_message",
  "health_checked_at",
  "health_failure_count",
  "last_error",
  "deploy_job_id",
  "deploy_stage",
  "deploy_stage_at",
  "deploy_stage_history",
  "access_token",
  "deleted_at",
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
 * Reserve a port inside a transaction.
 *
 * A transaction-scoped advisory lock serializes allocation, so two simultaneous
 * creates cannot pick the same port. The `port` column is UNIQUE across every
 * row, including soft-deleted ones; deletions release their port instead of
 * leaving it taken.
 */
export async function allocatePort(): Promise<number> {
  return transaction((tx) => allocatePortInTx(tx));
}

async function allocatePortInTx(tx: DbClient): Promise<number> {
  await tx.run("SELECT pg_advisory_xact_lock(hashtext('lintel-port-allocation'))");
  const used = new Set(
    (await tx.all<{ port: number }>("SELECT port FROM instances WHERE port > 0")).map((r) =>
      Number(r.port),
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
export async function releaseInstancePort(instanceId: string): Promise<void> {
  await transaction(async (tx) => {
    await tx.run("SELECT pg_advisory_xact_lock(hashtext('lintel-port-allocation'))");
    const row = await tx.get<{ m: number | null }>(
      "SELECT MIN(port) AS m FROM instances WHERE port < 0",
    );
    const lowest = row?.m === null || row?.m === undefined ? null : Number(row.m);
    const next = lowest === null ? -1 : lowest - 1;
    await tx.run("UPDATE instances SET port = ? WHERE id = ? AND port > 0", next, instanceId);
  });
}

/**
 * Move an instance off Lintel's own listening port.
 *
 * A panel restart claims its port before instances come back up, so an older
 * tournament that was allocated that port cannot come back on it: gunicorn
 * would fail to bind forever. Reassign such an instance a fresh port at boot.
 */
export async function reassignPortIfConflictingWithPanel(
  instance: InstanceRow,
): Promise<{ instance: InstanceRow; moved: boolean }> {
  if (instance.port !== config.port) return { instance, moved: false };
  const port = await transaction(async (tx) => {
    const free = await allocatePortInTx(tx);
    await tx.run("UPDATE instances SET port = ?, updated_at = ? WHERE id = ?", free, now(), instance.id);
    return free;
  });
  const updated = await getInstance(instance.id);
  log.info("reassigned an instance port that collided with the panel", {
    instance: instance.slug,
    from: instance.port,
    to: port,
  });
  return { instance: updated!, moved: true };
}

export async function createInstanceRow(input: {
  userId: string;
  name: string;
  slug: string;
  version: string;
  rounds: number;
  dir: string;
}): Promise<InstanceRow> {
  assertValidSlug(input.slug);
  const checkedName = validateTournamentName(input.name, "name");
  if (!checkedName.ok) throw validationFailed(checkedName.message);
  const id = newId("ins");
  try {
    await transaction(async (tx) => {
      const existing = await tx.get("SELECT id FROM instances WHERE slug = ? AND deleted_at IS NULL", input.slug);
      if (existing) throw conflict(`An instance with the identifier "${input.slug}" already exists`);
      // Free plan: at most one living (non-expired) tournament at a time.
      const sub = await tx.get<any>("SELECT * FROM billing_subscriptions WHERE user_id = ?", input.userId);
      const paid = isPaidSubscription(sub as any);
      if (!paid) {
        const living = await tx.get<{ c: number }>(
          "SELECT COUNT(*) AS c FROM instances WHERE user_id = ? AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)",
          input.userId,
          now(),
        );
        if (Number(living?.c ?? 0) >= 1) {
          throw conflict(
            "The Free plan allows one living tournament at a time. Wait for it to expire (48 hours) or upgrade your plan.",
          );
        }
      }
      const active = await tx.get<{ c: number }>(
        "SELECT COUNT(*) AS c FROM instances WHERE user_id = ? AND deleted_at IS NULL",
        input.userId,
      );
      if (Number(active?.c ?? 0) >= config.maxInstances) {
        throw conflict(
          `You already have the maximum of ${config.maxInstances} instances. Delete one to create another.`,
        );
      }
      const port = await allocatePortInTx(tx);
      const ts = now();
      // Free tournaments expire 48 hours after creation.
      const expiresAt = paid ? null : ts + 48 * 60 * 60 * 1000;
      await tx.run(
        `INSERT INTO instances (id, user_id, name, slug, tabbycat_version, rounds, port, status,
           pid, admin_username, admin_password_enc, is_public, dir, health_status, health_message,
           health_checked_at, last_error, deploy_job_id, created_at, updated_at, deleted_at, access_token, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, '', NULL, 0, ?, 'unknown', '', NULL, NULL, NULL, ?, ?, NULL, ?, ?)`,
        id,
        input.userId,
        checkedName.value,
        input.slug,
        input.version,
        input.rounds,
        port,
        input.dir,
        ts,
        ts,
        newId("atk"),
        expiresAt,
      );
      if (expiresAt !== null) {
        await scheduleExpiryReminders(id, input.userId, expiresAt, tx);
      }
    });
  } catch (err) {
    if ((err as { code?: string } | null)?.code === "23505") {
      throw conflict(`An instance with the identifier "${input.slug}" already exists`);
    }
    throw err;
  }
  return (await getInstance(id))!;
}

export async function getInstance(id: string): Promise<InstanceRow | null> {
  return getDb().get<InstanceRow>("SELECT * FROM instances WHERE id = ? AND deleted_at IS NULL", id);
}

export async function getInstanceBySlug(slug: string): Promise<InstanceRow | null> {
  return getDb().get<InstanceRow>(
    "SELECT * FROM instances WHERE slug = ? AND deleted_at IS NULL",
    slug,
  );
}

export async function listInstancesForUser(userId: string): Promise<InstanceRow[]> {
  return getDb().all<InstanceRow>(
    "SELECT * FROM instances WHERE user_id = ? AND deleted_at IS NULL ORDER BY created_at DESC",
    userId,
  );
}

export async function listAllInstances(limit = 200): Promise<InstanceRow[]> {
  return getDb().all<InstanceRow>(
    "SELECT * FROM instances WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT ?",
    limit,
  );
}

export async function updateInstance(
  id: string,
  patch: Partial<Record<keyof InstanceRow, unknown>>,
): Promise<void> {
  const keys = Object.keys(patch).filter((k): k is keyof InstanceRow => INSTANCE_COLUMNS.has(k as keyof InstanceRow));
  if (keys.length === 0) return;
  const sets = keys.map((k) => `${k} = ?`).join(", ");
  const values = keys.map((k) => patch[k]);
  await getDb().run(`UPDATE instances SET ${sets}, updated_at = ? WHERE id = ?`, ...values, now(), id);
}

export async function setInstanceStatus(
  id: string,
  status: InstanceStatus,
  lastError?: string | null,
): Promise<void> {
  // Only touch last_error when a value is given: silently clearing the message
  // would hide the cause of a failure from the user.
  await updateInstance(id, lastError === undefined ? { status } : { status, last_error: lastError });
}

export function assertInstanceNotExpired(row: InstanceRow): void {
  if (isInstanceExpired(row)) {
    throw forbidden("This tournament has expired. It is removed automatically and cannot be changed.");
  }
}

export function isInstanceExpired(row: InstanceRow, nowMs = Date.now()): boolean {
  return row.expires_at !== null && row.expires_at !== undefined && Number(row.expires_at) < nowMs;
}

export function toInstanceDto(row: InstanceRow): InstanceDto {
  // The tournament's own hostname is the canonical address. The legacy
  // `/t/<slug>/` path stays readable, but every link Lintel generates points
  // at the domain when the wildcard domain is configured.
  const domainUrl = tournamentUrlForSlug(row.slug);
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
    url: domainUrl ?? `${config.baseUrl}/t/${row.slug}/`,
    domainUrl,
    /** Whether the tournament has an administrator account Lintel can sign you into. */
    hasAdminAccount: Boolean(row.admin_username),
    adminAccount: row.admin_username || null,
    deployStage: readDeployStage(row),
    canRebuild: canRebuildInstance(row),
    expiresAt: row.expires_at ?? null,
    expired: isInstanceExpired(row),
  };
}
