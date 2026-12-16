import { config } from "../config";
import { getDb, now } from "../db";
import type { JobRow } from "../jobs/queue";
import { notify } from "./service";

/**
 * Event triggers for background work and assistant replies. Titles and bodies
 * are deliberately generic: a push notification can appear on a locked screen,
 * so private tournament names and AI content never leave the application.
 */

export async function notifyJobOutcome(job: JobRow, succeeded: boolean): Promise<void> {
  try {
    let ownerId = job.owner_id ?? null;
    if (!ownerId && job.instance_id) {
      const row = await getDb().get<{ user_id: string }>("SELECT user_id FROM instances WHERE id = ?", job.instance_id);
      ownerId = row?.user_id ?? null;
    }
    if (!ownerId) return;
    const url = job.instance_id ? `/hosting/${job.instance_id}` : "/hosting";
    const key = `job-result:${job.id}`;

    if (job.type === "instance.deploy") {
      if (succeeded) {
        await notify({
          userId: ownerId,
          eventKey: key,
          category: "tournament_success",
          title: "Tournament created",
          body: "Your tournament is ready. Open Lintel to set it up or run a round.",
          url,
        });
      } else {
        await notify({
          userId: ownerId,
          eventKey: key,
          category: "deployment_failure",
          title: "Tournament creation failed",
          body: "Setup did not finish. Open Lintel to see what happened and try again.",
          url,
        });
      }
      return;
    }

    if (job.type === "instance.redeploy") {
      await notify({
        userId: ownerId,
        eventKey: key,
        category: succeeded ? "tournament_success" : "deployment_failure",
        title: succeeded ? "Tournament deployment finished" : "Tournament deployment failed",
        body: succeeded ? "The tournament is running again." : "Deployment did not finish. Open Lintel for details.",
        url,
      });
      return;
    }

    if (!succeeded && ["maintenance.update", "maintenance.restore", "maintenance.backup", "setup.import", "setup.configure"].includes(job.type)) {
      const titles: Record<string, string> = {
        "maintenance.update": "Tournament update failed",
        "maintenance.restore": "Backup restore failed",
        "maintenance.backup": "Backup failed",
        "setup.import": "Tournament setup import failed",
        "setup.configure": "Tournament settings were not saved",
      };
      await notify({
        userId: ownerId,
        eventKey: key,
        category: job.type === "maintenance.backup" ? "account_error" : "tournament_failure",
        title: titles[job.type] ?? "Tournament operation failed",
        body: "Open Lintel to see the details. Your data was not silently changed.",
        url: job.type === "maintenance.backup" ? "/maintenance" : url,
      });
    }
  } catch {
    /* A notification failure never changes the outcome of the job. */
  }
}

/**
 * Tell an account about a finished assistant reply only when they are away
 * from the conversation. Polling updates ai_operations.viewed_at; if the page
 * fetched the operation recently, the user already sees the answer.
 */
export async function notifyAiOperationComplete(operation: {
  id: string;
  user_id: string;
  conversation_id: string;
  instance_id: string | null;
  status: "succeeded" | "failed";
}): Promise<void> {
  try {
    const row = await getDb().get<{ viewed_at: number | null }>(
      "SELECT viewed_at FROM ai_operations WHERE id = ?",
      operation.id,
    );
    const recentlyViewed = row?.viewed_at && now() - Number(row.viewed_at) < 6000;
    if (recentlyViewed) return;
    const query = new URLSearchParams();
    if (operation.conversation_id) query.set("conversation", operation.conversation_id);
    if (operation.instance_id) query.set("instance", operation.instance_id);
    const url = `/assistant${query.toString() ? `?${query.toString()}` : ""}`;
    await notify({
      userId: operation.user_id,
      eventKey: `ai-operation:${operation.id}:done`,
      category: "ai_reply",
      title: operation.status === "succeeded" ? "Assistant reply ready" : "Assistant could not finish",
      body:
        operation.status === "succeeded"
          ? "Your tournament assistant has finished. Open Lintel to read the reply."
          : "Open Lintel to see what stopped and try again.",
      url: url || `${config.baseUrl}/assistant`,
    });
  } catch {
    /* best effort */
  }
}
