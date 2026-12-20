/**
 * Object keys are built here and nowhere else.
 *
 * A key is never taken from a request. It is always assembled from server-side
 * ids, so a filename such as `../../etc/passwd` cannot escape its prefix. The
 * visible name a person uploaded is stored in PostgreSQL as metadata and is
 * only used for the download's Content-Disposition header.
 */

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function assertSafeSegment(value: string, label: string): string {
  if (!SEGMENT.test(value) || value === "." || value === "..") {
    throw new Error(`Unsafe ${label} for an object key`);
  }
  return value;
}

/** Reject anything that is not a plain, relative, normalised key. */
export function assertSafeKey(key: string): string {
  if (typeof key !== "string" || key.length === 0 || key.length > 2048) {
    throw new Error("Invalid object key");
  }
  if (key.includes("\\") || key.includes("\0") || key.startsWith("/")) {
    throw new Error("Invalid object key");
  }
  for (const part of key.split("/")) {
    if (
      part === "" ||
      part === "." ||
      part === ".." ||
      /[\\\\\u0000-\u001f\u007f]/u.test(part) ||
      new TextEncoder().encode(part).byteLength > 255
    ) {
      throw new Error("Invalid object key");
    }
  }
  return key;
}

/** A filename reduced to characters that are safe in a header and a key. */
export function safeFilename(name: string, fallback = "file"): string {
  const base = String(name ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .split(/[\\/]/)
    .pop()!
    .replace(/[^A-Za-z0-9._ -]/g, "_")
    .trim()
    .replace(/\s+/g, " ");
  const trimmed = base.replace(/^\.+/, "").slice(0, 120);
  return trimmed.length > 0 ? trimmed : fallback;
}

function prefix(): string {
  const raw = (process.env.LINTEL_STORAGE_PREFIX ?? "").trim().replace(/^\/+|\/+$/g, "");
  return raw === "" ? "" : `${assertSafeKey(raw)}/`;
}

export function uploadObjectKey(input: { instanceId: string; uploadId: string; filename: string }): string {
  const instanceId = assertSafeSegment(input.instanceId, "instance id");
  const uploadId = assertSafeSegment(input.uploadId, "upload id");
  return `${prefix()}uploads/${instanceId}/${uploadId}-${safeFilename(input.filename, "upload.csv")}`;
}

export function backupObjectKey(input: { instanceId: string; backupId: string }): string {
  const instanceId = assertSafeSegment(input.instanceId, "instance id");
  const backupId = assertSafeSegment(input.backupId, "backup id");
  return `${prefix()}backups/${instanceId}/${backupId}.tar.gz`;
}

export function mediaObjectPrefix(instanceId: string): string {
  return `${prefix()}media/${assertSafeSegment(instanceId, "instance id")}`;
}

export function mediaObjectKey(instanceId: string, relativePath: string): string {
  if (relativePath.includes("\0")) throw new Error("Unsafe media path for an object key");
  const safePath = relativePath.replace(/\\/g, "/");
  const parts = safePath.split("/");
  if (
    parts.length === 0 ||
    parts.some((part) => part === "" || part === "." || part === ".." || /[\\\u0000-\u001f\u007f]/u.test(part))
  ) {
    throw new Error("Unsafe media path for an object key");
  }
  return \`\${mediaObjectPrefix(instanceId)}/\${parts.map((part) => part.normalize("NFC")).join("/")}\`;
}
