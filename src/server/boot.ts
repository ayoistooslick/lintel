import { existsSync } from "node:fs";
import path from "node:path";
import { config } from "./config";
import { createLogger } from "./lib/logger";
import { getDb } from "./db";
import {
  getInstance,
  listAllInstances,
  reassignPortIfConflictingWithPanel,
  updateInstance,
  type InstanceRow,
} from "./instances/service";
import { isProcessAlive } from "./tabbycat/exec";
import { probeInstance, writeInstanceSettings } from "./tabbycat/runtime";
import { clearAllStaleMaintenanceTasks } from "./maintenance/tasks";
import { enqueueJob, getJob } from "./jobs/queue";
import { newId } from "./lib/ids";

const log = createLogger("boot");

/**
 * Reconcile persisted instance state with actual infrastructure after a
 * (re)start. Deployed instances are never lost: records live in PostgreSQL, and
 * a running instance whose process died is restarted (or marked stopped).
 */
export async function reconcileInstances(): Promise<void> {
  const instances = await listAllInstances(500);
  for (const instance of instances) {
    try {
      await reconcileOne(instance);
    } catch (err) {
      log.error("reconcile failed", {
        instance: instance.slug,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  // Maintenance work that lost its job is closed out, so the UI never shows a
  // task as running when nothing is doing the work.
  const cleared = await clearAllStaleMaintenanceTasks();
  if (cleared.length > 0) log.info("closed out interrupted maintenance tasks", { count: cleared.length });

  // Older versions stored an encrypted copy of each tournament's administrator
  // password. Lintel signs owners in with a server-side session instead and
  // never reads that column again, so the leftover ciphertext is removed rather
  // than kept at rest.
  const removed = await getDb().run(
    "UPDATE instances SET admin_password_enc = NULL WHERE admin_password_enc IS NOT NULL",
  );
  if (removed > 0) {
    log.info("removed stored instance administrator passwords", { count: removed });
  }
}

export async function reconcileOne(instance: InstanceRow): Promise<void> {
  // The instance list is read before each instance is handled. Another request
  // can remove one in between, so re-read it and stop instead of writing a job
  // that points at a missing row.
  const current = await getInstance(instance.id);
  if (!current) {
    log.info("skipping reconciliation for a tournament that no longer exists", { instance: instance.slug });
    return;
  }
  instance = current;

  // A panel restart claims its own port before instances are brought back, so a
  // tournament that was handed that port must be moved to a free one first —
  // otherwise it can never bind again.
  const reassigned = await reassignPortIfConflictingWithPanel(instance);
  instance = reassigned.instance;
  if (!instance) {
    log.info("skipping reconciliation because the tournament disappeared", { instance: current.slug });
    return;
  }

  const codeExists = existsSync(path.join(instance.dir, "code", "tabbycat", "manage.py"));

  // Refresh the generated Django settings so an instance always runs with the
  // settings module this version of Lintel expects. When a running instance's
  // settings actually changed (typically after a Lintel upgrade), restart it so
  // the live process picks the new module up instead of serving stale values.
  let settingsChanged = false;
  if (codeExists) {
    try {
      settingsChanged = writeInstanceSettings(instance);
    } catch (err) {
      log.warn("could not refresh generated settings", {
        instance: instance.slug,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (instance.status === "deploying" || instance.status === "recovering") {
    const job = instance.deploy_job_id ? await getJob(instance.deploy_job_id) : null;
    if (job && (job.status === "running" || job.status === "queued")) {
      log.info("deployment job still active after restart", { instance: instance.slug, jobId: job.id });
      return;
    }
    await updateInstance(instance.id, {
      status: "failed",
      last_error: "Deployment was interrupted by a server restart. Redeploy the instance.",
      pid: null,
      health_status: "unhealthy",
      health_message: "Deployment was interrupted",
    });
    return;
  }

  if (instance.status === "deleting") {
    const job = await getDb().get(
      "SELECT id FROM jobs WHERE instance_id = ? AND type = 'instance.delete' AND status IN ('queued','running')",
      instance.id,
    );
    if (!job) {
      await enqueueJob({
        type: "instance.delete",
        instanceId: instance.id,
        ownerId: instance.user_id,
        payload: { instanceId: instance.id },
        priority: 10,
        idempotencyKey: `delete:${instance.id}`,
      });
    }
    return;
  }

  // A host that loses its disk (Render's free plan, a panel container
  // recreation) leaves the record intact but the Tabbycat checkout gone. The
  // runtime is reconstructible: the record, its database and its backups stay,
  // and a deploy job rebuilds the files from the pinned release and restores
  // media from object storage. Until that health check passes the tournament is
  // reported as recovering, never as healthy.
  if (!codeExists && (instance.status === "running" || instance.status === "error" || instance.status === "stopped")) {
    const pending = await getDb().get(
      "SELECT id FROM jobs WHERE instance_id = ? AND type = 'instance.redeploy' AND status IN ('queued','running')",
      instance.id,
    );
    if (config.autoRestartInstances && !pending) {
      await updateInstance(instance.id, {
        status: "recovering",
        pid: null,
        health_status: "unknown",
        health_message: "Rebuilding the tournament runtime after a restart",
        last_error: null,
      });
      const job = await enqueueJob({
        type: "instance.redeploy",
        instanceId: instance.id,
        ownerId: instance.user_id,
        payload: { instanceId: instance.id, recovery: true },
        priority: 20,
        maxAttempts: 2,
        // A completed recovery must not block a later recovery after another
        // Render filesystem loss. The pending query above prevents concurrent
        // attempts; each distinct recovery may therefore use a fresh key.
        idempotencyKey: `redeploy:${instance.id}:${newId("recovery").slice(9)}`,
      });
      await updateInstance(instance.id, { deploy_job_id: job.id });
      log.info("rebuilding a tournament whose runtime files are gone", { instance: instance.slug });
    } else {
      await updateInstance(instance.id, {
        status: "stopped",
        pid: null,
        health_status: "unknown",
        health_message: "Deployment files are missing; redeploy to rebuild them",
        last_error:
          "This tournament's runtime files are not on this machine. Its database and backups were not touched. Redeploy it from the Hosting page to rebuild the files.",
      });
    }
    return;
  }

  if (instance.status === "running") {
    const alive = await isProcessAlive(instance.pid ?? 0);
    if (alive) {
      const probe = await probeInstance(instance);
      if (probe.ok) {
        log.info("instance survived restart", { instance: instance.slug, pid: instance.pid });
        if (settingsChanged) {
          const pendingRestart = await getDb().get(
            "SELECT id FROM jobs WHERE instance_id = ? AND status IN ('queued','running')",
            instance.id,
          );
          if (!pendingRestart) {
            log.info("restarting instance to pick up updated settings", { instance: instance.slug });
            await enqueueJob({
              type: "instance.restart",
              instanceId: instance.id,
              ownerId: instance.user_id,
              payload: { instanceId: instance.id },
              priority: 30,
              idempotencyKey: `restart-settings:${instance.id}:${instance.updated_at}`,
            });
          }
        }
        return;
      }
    }
    if (config.autoRestartInstances && codeExists) {
      log.warn("instance process lost; restarting", { instance: instance.slug, pid: instance.pid });
      const pending = await getDb().get(
        "SELECT id FROM jobs WHERE instance_id = ? AND type = 'instance.start' AND status IN ('queued','running')",
        instance.id,
      );
      if (!pending) {
        await updateInstance(instance.id, { status: "recovering", health_message: "Restarting the tournament process" });
        await enqueueJob({
          type: "instance.start",
          instanceId: instance.id,
          ownerId: instance.user_id,
          payload: { instanceId: instance.id },
          priority: 20,
          idempotencyKey: `start:${instance.id}`,
        });
      }
    } else {
      await updateInstance(instance.id, {
        status: "stopped",
        pid: null,
        health_status: "unknown",
        health_message: "Stopped by host restart",
      });
    }
    return;
  }

  if (instance.status === "error" && config.autoRestartInstances && codeExists) {
    const pending = await getDb().get(
      "SELECT id FROM jobs WHERE instance_id = ? AND type = 'instance.start' AND status IN ('queued','running')",
      instance.id,
    );
    if (!pending) {
      await enqueueJob({
        type: "instance.start",
        instanceId: instance.id,
        ownerId: instance.user_id,
        payload: { instanceId: instance.id },
        priority: 30,
        idempotencyKey: `start:${instance.id}`,
      });
    }
  }
}
