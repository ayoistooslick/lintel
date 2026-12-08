import { existsSync } from "node:fs";
import path from "node:path";
import { config } from "./config";
import { createLogger } from "./lib/logger";
import { getDb } from "./db";
import { listAllInstances, reassignPortIfConflictingWithPanel, updateInstance, type InstanceRow } from "./instances/service";
import { isProcessAlive } from "./tabbycat/exec";
import { probeInstance, writeInstanceSettings } from "./tabbycat/runtime";
import { clearAllStaleMaintenanceTasks } from "./maintenance/tasks";
import { enqueueJob, getJob } from "./jobs/queue";

const log = createLogger("boot");

/**
 * Reconcile persisted instance state with actual infrastructure after a
 * (re)start. Deployed instances are never lost: records live in SQLite, and a
 * running instance whose process died is restarted (or marked stopped).
 */
export async function reconcileInstances(): Promise<void> {
  const instances = listAllInstances(500);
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
  const cleared = clearAllStaleMaintenanceTasks();
  if (cleared.length > 0) log.info("closed out interrupted maintenance tasks", { count: cleared.length });

  // Older versions stored an encrypted copy of each tournament's administrator
  // password. Lintel signs owners in with a server-side session instead and
  // never reads that column again, so the leftover ciphertext is removed rather
  // than kept at rest.
  const legacySecrets = getDb()
    .query("UPDATE instances SET admin_password_enc = NULL WHERE admin_password_enc IS NOT NULL")
    .run();
  if (legacySecrets.changes > 0) {
    log.info("removed stored instance administrator passwords", { count: legacySecrets.changes });
  }
}

async function reconcileOne(instance: InstanceRow): Promise<void> {
  // A panel restart claims its own port before instances are brought back, so a
  // tournament that was handed that port must be moved to a free one first —
  // otherwise it can never bind again.
  const reassigned = reassignPortIfConflictingWithPanel(instance);
  instance = reassigned.instance;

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

  if (instance.status === "deploying") {
    const job = instance.deploy_job_id ? getJob(instance.deploy_job_id) : null;
    if (job && (job.status === "running" || job.status === "queued")) {
      log.info("deployment job still active after restart", { instance: instance.slug, jobId: job.id });
      return;
    }
    updateInstance(instance.id, {
      status: "failed",
      last_error: "Deployment was interrupted by a server restart. Redeploy the instance.",
      pid: null,
    });
    return;
  }

  if (instance.status === "deleting") {
    const job = getDb()
      .query("SELECT id FROM jobs WHERE instance_id = ? AND type = 'instance.delete' AND status IN ('queued','running')")
      .get(instance.id);
    if (!job) {
      enqueueJob({ type: "instance.delete", instanceId: instance.id, ownerId: instance.user_id, payload: { instanceId: instance.id }, priority: 10 });
    }
    return;
  }

  // A host that loses its disk (Render's free plan, a panel container
  // recreation) leaves the record intact but the Tabbycat checkout gone. Say
  // that plainly instead of restarting a process that cannot exist.
  if (!codeExists && (instance.status === "running" || instance.status === "error" || instance.status === "stopped")) {
    updateInstance(instance.id, {
      status: "error",
      pid: null,
      health_status: "unhealthy",
      health_message: "Deployment files are missing",
      last_error:
        "This tournament's deployment files are not on this machine. That happens after a restart on a host without a persistent disk. Redeploy the tournament from the Hosting page; its database and backups were not touched.",
    });
    log.warn("instance files are missing after restart", { instance: instance.slug });
    return;
  }

  if (instance.status === "running") {
    const alive = await isProcessAlive(instance.pid ?? 0);
    if (alive) {
      const probe = await probeInstance(instance);
      if (probe.ok) {
        log.info("instance survived restart", { instance: instance.slug, pid: instance.pid });
        if (settingsChanged) {
          const pendingRestart = getDb()
            .query("SELECT id FROM jobs WHERE instance_id = ? AND status IN ('queued','running')")
            .get(instance.id);
          if (!pendingRestart) {
            log.info("restarting instance to pick up updated settings", { instance: instance.slug });
            enqueueJob({
              type: "instance.restart",
              instanceId: instance.id,
              ownerId: instance.user_id,
              payload: { instanceId: instance.id },
              priority: 30,
            });
          }
        }
        return;
      }
    }
    if (config.autoRestartInstances && codeExists) {
      log.warn("instance process lost; restarting", { instance: instance.slug, pid: instance.pid });
      const pending = getDb()
        .query("SELECT id FROM jobs WHERE instance_id = ? AND type = 'instance.start' AND status IN ('queued','running')")
        .get(instance.id);
      if (!pending) {
        enqueueJob({
          type: "instance.start",
          instanceId: instance.id,
          ownerId: instance.user_id,
          payload: { instanceId: instance.id },
          priority: 20,
        });
      }
    } else {
      updateInstance(instance.id, { status: "stopped", pid: null, health_status: "unknown", health_message: "Stopped by host restart" });
    }
    return;
  }

  if (instance.status === "error" && config.autoRestartInstances && codeExists) {
    const pending = getDb()
      .query("SELECT id FROM jobs WHERE instance_id = ? AND type = 'instance.start' AND status IN ('queued','running')")
      .get(instance.id);
    if (!pending) {
      enqueueJob({
        type: "instance.start",
        instanceId: instance.id,
        ownerId: instance.user_id,
        payload: { instanceId: instance.id },
        priority: 30,
      });
    }
  }
}
