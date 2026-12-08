import { config } from "../config";
import { LocalObjectStore } from "./local";
import { S3ObjectStore, s3OptionsFromEnv } from "./s3";
import type { ObjectStore } from "./types";

let cached: ObjectStore | null = null;

/**
 * The single object store for this process.
 *
 * `LINTEL_STORAGE_DRIVER=local` is the default and keeps every file inside
 * LINTEL_DATA_DIR. `LINTEL_STORAGE_DRIVER=s3` (or the presence of S3 settings)
 * moves uploads and backup archives to an S3-compatible bucket, so a host
 * restart that empties the machine no longer loses them.
 */
export function getObjectStore(): ObjectStore {
  if (cached) return cached;
  const requested = (process.env.LINTEL_STORAGE_DRIVER ?? "").trim().toLowerCase();
  const s3 = s3OptionsFromEnv();
  const driver = requested === "" ? (s3 ? "s3" : "local") : requested;
  if (driver === "s3") {
    if (!s3) throw new Error("LINTEL_STORAGE_DRIVER=s3 requires LINTEL_S3_* (or AWS_*) storage settings.");
    cached = new S3ObjectStore(s3);
  } else if (driver === "local") {
    cached = new LocalObjectStore();
  } else {
    throw new Error(`Unknown LINTEL_STORAGE_DRIVER "${driver}". Use "local" or "s3".`);
  }
  return cached;
}

/** Test hook: forget the cached store so new environment settings apply. */
export function resetObjectStore(): void {
  cached = null;
}

export function storageSummary(): { driver: string; description: string; dataDir: string } {
  try {
    const store = getObjectStore();
    return { driver: store.driver, description: store.describe(), dataDir: config.dataDir };
  } catch (err) {
    return {
      driver: "unconfigured",
      description: err instanceof Error ? err.message : String(err),
      dataDir: config.dataDir,
    };
  }
}
