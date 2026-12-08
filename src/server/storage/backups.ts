import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { config } from "../config";
import { getObjectStore } from "./index";
import { backupObjectKey } from "./keys";
import { StorageError } from "./types";

/**
 * Backup archives are built on the machine (tar + pg_dump both need a local
 * file) and then published to the object store. A Render restart can empty the
 * disk; the verified archive in the bucket is what survives.
 */
export interface BackupLocation {
  id: string;
  instance_id: string;
  path: string | null;
  storage_key: string | null;
  storage_driver: string | null;
  sha256: string | null;
  size_bytes: number;
}

export async function publishBackupArchive(input: {
  instanceId: string;
  backupId: string;
  filePath: string;
}): Promise<{ key: string; driver: string; size: number; sha256: string }> {
  const key = backupObjectKey({ instanceId: input.instanceId, backupId: input.backupId });
  const bytes = new Uint8Array(readFileSync(input.filePath));
  const store = getObjectStore();
  await store.put(key, bytes, "application/gzip");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { key, driver: store.driver, size: bytes.byteLength, sha256 };
}

/** Where a restore, verify or download can read the archive from. */
export async function materializeBackup(row: BackupLocation): Promise<{ path: string; temporary: boolean }> {
  if (row.path && existsSync(row.path)) return { path: row.path, temporary: false };
  if (!row.storage_key) throw new StorageError("This backup has no stored archive.", 404);
  const store = getObjectStore();
  if (row.storage_driver && row.storage_driver !== store.driver) {
    throw new StorageError(
      `This backup was stored with the ${row.storage_driver} storage driver, but this server uses ${store.driver}. Set LINTEL_STORAGE_DRIVER back to reach it.`,
    );
  }
  const bytes = await store.get(row.storage_key);
  const dir = path.join(config.backupsDir, row.instance_id);
  mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${row.id}.download-${Date.now()}.tar.gz`);
  writeFileSync(target, bytes);
  return { path: target, temporary: true };
}

export async function backupArchiveStream(
  row: BackupLocation,
): Promise<{ stream: ReadableStream<Uint8Array>; size: number } | null> {
  if (row.path && existsSync(row.path)) {
    const size = statSync(row.path).size;
    return { stream: Bun.file(row.path).stream() as ReadableStream<Uint8Array>, size };
  }
  if (!row.storage_key) return null;
  const store = getObjectStore();
  if (row.storage_driver && row.storage_driver !== store.driver) {
    throw new StorageError("This backup lives in a different storage driver than the one configured now.", 409);
  }
  const stream = await store.stream(row.storage_key);
  if (!stream) return null;
  return { stream, size: row.size_bytes };
}

/** A short-lived direct link when the driver supports one (S3). */
export async function backupDownloadUrl(row: BackupLocation, expiresInSeconds = 300): Promise<string | null> {
  if (!row.storage_key) return null;
  const store = getObjectStore();
  if (row.storage_driver && row.storage_driver !== store.driver) return null;
  return store.signedUrl(row.storage_key, expiresInSeconds);
}

export async function deleteBackupObject(row: BackupLocation): Promise<void> {
  if (!row.storage_key) return;
  const store = getObjectStore();
  if (row.storage_driver && row.storage_driver !== store.driver) return;
  try {
    await store.delete(row.storage_key);
  } catch {
    // Deleting the row is the user-visible action; a leftover object is
    // preferable to a backup that refuses to disappear.
  }
}
