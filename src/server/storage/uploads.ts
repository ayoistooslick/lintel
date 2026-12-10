import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { config } from "../config";
import { getDb, now } from "../db";
import { newId } from "../lib/ids";
import { getObjectStore } from "./index";
import { safeFilename, uploadObjectKey } from "./keys";
import { StorageError } from "./types";

/**
 * Uploaded files (CSV imports and chat attachments) live in the object store.
 * PostgreSQL keeps the row: who owns it, which tournament it belongs to, its
 * kind, size, checksum and the object key.
 *
 * Rows created before the storage layer existed have no `storage_key`; their
 * `path` still points at a local file, and reads fall back to it so an upgrade
 * never strands existing uploads.
 */

export interface UploadRow {
  id: string;
  user_id: string;
  instance_id: string;
  filename: string;
  path: string;
  kind: string;
  size_bytes: number;
  created_at: number;
  sha256: string;
  storage_key: string | null;
  storage_driver: string | null;
  content_type: string | null;
}

export async function getUpload(id: string): Promise<UploadRow | null> {
  return getDb().get<UploadRow>("SELECT * FROM uploads WHERE id = ?", id);
}

export interface CreateUploadInput {
  userId: string;
  instanceId: string;
  kind: string;
  /** Stored filename, e.g. "teams.csv". Never taken from a request unvalidated. */
  filename: string;
  contentType: string;
  bytes: Uint8Array;
  sha256?: string;
}

export async function createUpload(input: CreateUploadInput): Promise<UploadRow> {
  const id = newId("upl");
  const filename = safeFilename(input.filename, "upload.csv");
  const key = uploadObjectKey({ instanceId: input.instanceId, uploadId: id, filename });
  const store = getObjectStore();
  await store.put(key, input.bytes, input.contentType);

  // For the local driver the object is a real file; record its absolute path so
  // older code paths, and an operator looking at the data directory, still see
  // the same layout as before.
  const localPath = store.driver === "local" ? path.join(config.dataDir, key) : "";

  try {
    await getDb().run(
      `INSERT INTO uploads (id, user_id, instance_id, filename, path, kind, size_bytes, created_at, sha256,
        storage_key, storage_driver, content_type)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.userId,
      input.instanceId,
      filename,
      localPath,
      input.kind,
      input.bytes.byteLength,
      now(),
      input.sha256 ?? "",
      key,
      store.driver,
      input.contentType,
    );
  } catch (err) {
    // The object was uploaded but its row could not be written. Remove it so
    // the bucket does not collect files nothing can find.
    await store.delete(key).catch(() => undefined);
    throw err;
  }
  return (await getUpload(id))!;
}

function assertSameDriver(row: UploadRow): void {
  const store = getObjectStore();
  if (row.storage_driver && row.storage_driver !== store.driver) {
    throw new StorageError(
      `"${row.filename}" was stored with the ${row.storage_driver} storage driver, but this server now uses ${store.driver}. Set LINTEL_STORAGE_DRIVER back, or move the file into the configured store before importing it.`,
    );
  }
}

export async function readUploadBytes(row: UploadRow): Promise<Uint8Array> {
  if (row.storage_key) {
    assertSameDriver(row);
    return getObjectStore().get(row.storage_key);
  }
  if (row.path && existsSync(row.path)) return new Uint8Array(readFileSync(row.path));
  throw new StorageError(`The stored copy of "${row.filename}" is missing. Attach the file again.`, 410);
}

export async function readUploadText(row: UploadRow): Promise<string> {
  return new TextDecoder().decode(await readUploadBytes(row));
}

export async function deleteUploadObject(row: UploadRow): Promise<void> {
  if (row.storage_key) {
    try {
      await getObjectStore().delete(row.storage_key);
    } catch {
      // The row is removed either way; an orphaned object is preferable to an
      // upload that cannot be deleted.
    }
  }
}
