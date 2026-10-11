import { existsSync } from "node:fs";
import path from "node:path";
import { config } from "./config";
import { createLogger } from "./lib/logger";
import { getDb } from "./db";
import { listAllInstances, updateInstance, type InstanceRow } from "./instances/service";
import { isProcessAlive } from "./tabbycat/exec";
import { probeInstance } from "./tabbycat/runtime";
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
}

async function reconcileOne(instance: InstanceRow): Promise<void> {
  const codeExists = existsSync(path.join(instance.dir, "code", "tabbycat", "manage.py"));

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

  if (instance.status === "running") {
    const alive = await isProcessAlive(instance.pid ?? 0);
    if (alive) {
      const probe = await probeInstance(instance);
      if (probe.ok) {
        log.info("instance survived restart", { instance: instance.slug, pid: instance.pid });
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
