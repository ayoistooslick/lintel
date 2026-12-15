import { existsSync } from "node:fs";
import path from "node:path";
import { getDb, now, parseJson, json, transaction } from "../db";
import type { InstanceRow } from "./service";

/**
 * The ordered steps of a tournament deployment. Each one is recorded as it
 * starts, so the status shown to an organiser (and to the assistant) says where
 * a failure happened rather than only "failed".
 */
export const DEPLOY_STAGES = [
  "record",
  "database",
  "code",
  "dependencies",
  "frontend",
  "migrate",
  "static",
  "tournament",
  "start",
  "health",
] as const;

export type DeployStage = (typeof DEPLOY_STAGES)[number];

export const DEPLOY_STAGE_LABELS: Record<DeployStage, string> = {
  record: "Tournament record created",
  database: "PostgreSQL database created",
  code: "Tabbycat code checked out",
  dependencies: "Python and Node dependencies prepared",
  frontend: "Front-end assets prepared",
  migrate: "Database schema migrated",
  static: "Static files collected",
  tournament: "Tournament created in Tabbycat",
  start: "Tabbycat server started",
  health: "Tournament route and health verified",
};

export interface DeployStageEntry {
  stage: DeployStage;
  label: string;
  at: number;
  ok: boolean;
}

export async function resetDeployStages(instanceId: string): Promise<void> {
  await getDb().run(
    "UPDATE instances SET deploy_stage = '', deploy_stage_at = ?, deploy_stage_history = '[]' WHERE id = ?",
    now(),
    instanceId,
  );
}

/**
 * Record that a stage started. The history keeps every step, not just the last.
 * The row is locked for the read-modify-write so two concurrent updates cannot
 * drop an entry.
 */
export async function recordDeployStage(instanceId: string, stage: DeployStage): Promise<void> {
  await transaction(async (tx) => {
    const row = await tx.get<{ deploy_stage_history: string }>(
      "SELECT deploy_stage_history FROM instances WHERE id = ? FOR UPDATE",
      instanceId,
    );
    const history = parseJson<DeployStageEntry[]>(row?.deploy_stage_history ?? "[]", []);
    const entry: DeployStageEntry = { stage, label: DEPLOY_STAGE_LABELS[stage], at: now(), ok: true };
    history.push(entry);
    await tx.run(
      "UPDATE instances SET deploy_stage = ?, deploy_stage_at = ?, deploy_stage_history = ? WHERE id = ?",
      stage,
      entry.at,
      json(history.slice(-30)),
      instanceId,
    );
  });
}

/** Mark the recorded stages as failed up to the one that broke. */
export async function failDeployStage(
  instanceId: string,
  stage: DeployStage | null,
  message: string,
): Promise<void> {
  await transaction(async (tx) => {
    const row = await tx.get<{ deploy_stage_history: string }>(
      "SELECT deploy_stage_history FROM instances WHERE id = ? FOR UPDATE",
      instanceId,
    );
    const history = parseJson<DeployStageEntry[]>(row?.deploy_stage_history ?? "[]", []);
    if (stage) {
      const last = history[history.length - 1];
      if (last && last.stage === stage) {
        last.ok = false;
        last.label = `${DEPLOY_STAGE_LABELS[stage]} failed`;
      } else {
        history.push({ stage, label: `${DEPLOY_STAGE_LABELS[stage]} failed`, at: now(), ok: false });
      }
    }
    await tx.run(
      "UPDATE instances SET deploy_stage_history = ?, deploy_stage_at = ?, last_error = ? WHERE id = ?",
      json(history.slice(-30)),
      now(),
      message.slice(0, 4000),
      instanceId,
    );
  });
}

/** Stages recorded only after the instance database has been provisioned. */
const DATA_STAGES = new Set<DeployStage>([
  "database",
  "migrate",
  "static",
  "tournament",
  "start",
  "health",
]);

/**
 * Whether this instance may already hold tournament data or credentials.
 *
 * The on-disk deployed.json marker is not enough: hosted instances have an
 * ephemeral disk, and a late first deployment can fail after creating the
 * database and the tournament but before writing that marker. The recorded
 * stage history lives in the application database, so it survives a restart.
 */
export function hasPersistedTournamentState(instance: InstanceRow): boolean {
  if (existsSync(path.join(instance.dir, "deployed.json"))) return true;
  if (instance.admin_username || instance.admin_password_enc) return true;
  return readDeployStage(instance).history.some((entry) => DATA_STAGES.has(entry.stage));
}

export function readDeployStage(instance: InstanceRow): {
  stage: DeployStage | null;
  label: string | null;
  at: number | null;
  history: DeployStageEntry[];
} {
  const stage = (instance.deploy_stage ?? "") as DeployStage | "";
  return {
    stage: stage === "" ? null : stage,
    label: stage === "" ? null : DEPLOY_STAGE_LABELS[stage] ?? stage,
    at: instance.deploy_stage_at ?? null,
    history: parseJson<DeployStageEntry[]>(instance.deploy_stage_history ?? "[]", []),
  };
}

/**
 * Whether rebuilding a failed tournament is safe.
 *
 * A rebuild replaces the code tree and re-runs migrations. It must never drop
 * the tournament's database: a deployment that failed after the tournament was
 * imported still holds the organiser's teams and rounds. The database is only
 * recreated when this instance has never completed a deployment.
 */
export function canRebuildInstance(instance: InstanceRow): {
  safe: boolean;
  reason: string;
  preservesData: boolean;
} {
  const everDeployed = hasPersistedTournamentState(instance);
  const status = instance.status;
  if (status === "deploying" || status === "deleting") {
    return {
      safe: false,
      reason: `This tournament is currently ${status}. Wait for that operation to finish before rebuilding it.`,
      preservesData: everDeployed,
    };
  }
  if (everDeployed) {
    return {
      safe: true,
      reason:
        "Rebuilding keeps the tournament database and its media: the code tree is replaced, migrations are re-run, and the existing tournament is left in place.",
      preservesData: true,
    };
  }
  return {
    safe: true,
    reason:
      "This tournament never finished its first deployment, so rebuilding starts from a clean database. Nothing in it is lost because nothing was ever created.",
    preservesData: false,
  };
}
