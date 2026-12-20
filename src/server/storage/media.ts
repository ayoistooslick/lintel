import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { getObjectStore } from "./index";
import { mediaObjectKey, mediaObjectPrefix } from "./keys";
import type { ObjectStore } from "./types";

function filesBelow(root: string): { absolute: string; relative: string }[] {
  if (!existsSync(root)) return [];
  const out: { absolute: string; relative: string }[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(absolute);
      else if (entry.isFile()) {
        out.push({ absolute, relative: path.relative(root, absolute).split(path.sep).join("/") });
      }
    }
  }
  return out.sort((a, b) => a.relative.localeCompare(b.relative));
}

function contentType(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  const known: Record<string, string> = {
    ".avif": "image/avif",
    ".gif": "image/gif",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".webp": "image/webp",
  };
  return known[ext] ?? "application/octet-stream";
}

function safeDestination(root: string, relative: string): string {
  const resolvedRoot = path.resolve(root);
  const destination = path.resolve(resolvedRoot, relative);
  if (destination !== resolvedRoot && !destination.startsWith(resolvedRoot + path.sep)) {
    throw new Error("Media object path escapes the snapshot directory");
  }
  return destination;
}

/**
 * Move pre-existing local media into the durable object store without
 * overwriting newer remote objects. Safe to repeat during deploy and restart.
 */
export async function migrateLocalMediaToObjectStore(
  instanceId: string,
  localMediaDir: string,
): Promise<number> {
  const store = getObjectStore();
  if (store.driver !== "s3") return 0;
  let migrated = 0;
  for (const file of filesBelow(localMediaDir)) {
    const key = mediaObjectKey(instanceId, file.relative);
    if (await store.exists(key)) continue;
    const bytes = new Uint8Array(readFileSync(file.absolute));
    await store.put(key, bytes, contentType(file.relative));
    migrated += 1;
  }
  return migrated;
}

/** Materialize a consistent copy of an instance's media for a backup or rollback. */
export async function snapshotInstanceMedia(
  instanceId: string,
  localMediaDir: string,
  destinationDir: string,
): Promise<number> {
  rmSync(destinationDir, { recursive: true, force: true });
  mkdirSync(destinationDir, { recursive: true });
  const store = getObjectStore();
  if (store.driver === "local") {
    if (existsSync(localMediaDir)) {
      cpSync(localMediaDir, destinationDir, { recursive: true });
    }
    return filesBelow(destinationDir).length;
  }

  const prefix = mediaObjectPrefix(instanceId);
  const objects = await store.list(prefix);
  for (const object of objects) {
    const relative = object.key.slice(prefix.length + 1);
    const destination = safeDestination(destinationDir, relative);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, await store.get(object.key));
  }
  return objects.length;
}

/**
 * Replace remote media from a verified local snapshot. The caller must stop
 * the tournament first and keep a second snapshot for rollback.
 */
export async function replaceInstanceMediaFromDirectory(
  instanceId: string,
  sourceDir: string,
): Promise<number> {
  const store: ObjectStore = getObjectStore();
  if (store.driver !== "s3") {
    throw new Error("Remote media replacement was requested while local storage is configured.");
  }

  const prefix = mediaObjectPrefix(instanceId);
  const existing = await store.list(prefix);
  for (const object of existing) await store.delete(object.key);

  const files = filesBelow(sourceDir);
  for (const file of files) {
    const key = mediaObjectKey(instanceId, file.relative);
    await store.put(key, new Uint8Array(readFileSync(file.absolute)), contentType(file.relative));
  }

  const verified = await store.list(prefix);
  if (verified.length !== files.length) {
    throw new Error(
      `Media restore verification failed: expected ${files.length} objects, found ${verified.length}.`,
    );
  }
  return verified.length;
}


/** Remove only this tournament's private media objects. */
export async function deleteInstanceMedia(instanceId: string): Promise<number> {
  const store = getObjectStore();
  if (store.driver !== "s3") return 0;
  const prefix = mediaObjectPrefix(instanceId);
  const objects = await store.list(prefix);
  for (const object of objects) await store.delete(object.key);
  const remaining = await store.list(prefix);
  if (remaining.length > 0) {
    throw new Error(`Could not fully remove tournament media: ${remaining.length} object(s) remain.`);
  }
  return objects.length;
}
