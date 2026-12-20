import { getDb, now } from "../db";
import { getInstance, updateInstance, releaseInstancePort } from "./service";
import type { Emit } from "../tabbycat/prepare";

/**
 * Delete an expired (or any) tournament in full: stop the process, drop its
 * database and files, remove its backups/uploads/schedules, release its port
 * and mark the row deleted. This is the same cleanup the manual delete job
 * performs, so expiry and manual deletion can never diverge.
 */
export async function deleteInstanceFully(instanceId: string, emit: Emit = () => {}): Promise<void> {
  const instance = await getInstance(instanceId);
  if (!instance) return;
  await updateInstance(instanceId, { status: "deleting" });

  const { destroyInstance } = await import("../providers/localProcess");
  await destroyInstance(instanceId, emit).catch((err) => {
    emit(`Could not fully remove files: ${err instanceof Error ? err.message : String(err)}`, { level: "warning", step: "delete" });
  });

  // Tournament media lives outside the instance directory when S3 is active.
  // Do not mark the instance deleted while its private bucket objects remain.
  const { deleteInstanceMedia } = await import("../storage/media");
  const mediaDeleted = await deleteInstanceMedia(instanceId);
  if (mediaDeleted > 0) emit(`Removed ${mediaDeleted} stored media file(s)`, { step: "delete" });

  const db = getDb();
  const { deleteBackupFile } = await import("../maintenance/backups");
  const backups = await db.all<{ id: string }>(
    "SELECT id FROM backups WHERE instance_id = ? AND deleted_at IS NULL",
    instanceId,
  );
  for (const b of backups) await deleteBackupFile(b.id).catch(() => undefined);
  await db.run("DELETE FROM schedules WHERE instance_id = ?", instanceId);
  // Reminder rows cascade with the instance, but cancel first so a concurrent
  // scheduler tick cannot claim a reminder for a tournament being deleted.
  await db.run("UPDATE instance_expiry_reminders SET status = 'cancelled', updated_at = ? WHERE instance_id = ? AND status = 'pending'", now(), instanceId).catch(() => undefined);

  const { deleteUploadObject } = await import("../storage/uploads");
  const uploads = await db.all<Record<string, unknown>>("SELECT * FROM uploads WHERE instance_id = ?", instanceId);
  for (const upload of uploads) await deleteUploadObject(upload as any).catch(() => undefined);
  await db.run("DELETE FROM uploads WHERE instance_id = ?", instanceId);

  await updateInstance(instanceId, { status: "deleted", deleted_at: now(), pid: null });
  await releaseInstancePort(instanceId).catch(() => undefined);
}

/**
 * Delete every tournament whose Free-plan lifetime has elapsed.
 *
 * Reliable and independent of the dashboard: the job worker calls this on its
 * scheduler tick, so expiry is processed even when nobody is signed in.
 */
export async function purgeExpiredInstances(): Promise<string[]> {
  const db = getDb();
  const rows = await db.all<{ id: string }>(
    "SELECT id FROM instances WHERE deleted_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?",
    now(),
  );
  const deleted: string[] = [];
  for (const row of rows) {
    try {
      await deleteInstanceFully(row.id);
      deleted.push(row.id);
    } catch (err) {
      // Leave the row in place so the next tick retries; never throw out of
      // the scheduler.
    }
  }
  return deleted;
}
