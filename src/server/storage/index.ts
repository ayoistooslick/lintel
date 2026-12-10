import { config } from "../config";
import { createLogger } from "../lib/logger";
import { LocalObjectStore } from "./local";
import { S3ObjectStore, s3OptionsFromEnv } from "./s3";
import type { ObjectStore } from "./types";

const log = createLogger("storage");

let cached: ObjectStore | null = null;

/**
 * The single object store for this process.
 *
 * `LINTEL_STORAGE_DRIVER=s3` moves uploads, chat attachments and backup
 * archives to an S3-compatible bucket (including Neon Object Storage).
 * `local` exists for development and for a self-hosted server that has a real
 * volume. In production it is refused unless the operator explicitly sets
 * LINTEL_ALLOW_LOCAL_STORAGE=1, so a disposable Render runtime can never
 * pretend a file on its ephemeral disk is persistent.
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
    if (config.isProduction && !config.allowLocalStorage) {
      throw new Error(
        "Object storage is not configured. In production Lintel will not store uploads or backups on the local filesystem because a restart would delete them. Set LINTEL_STORAGE_DRIVER=s3 with LINTEL_S3_ENDPOINT, LINTEL_S3_REGION, LINTEL_S3_BUCKET, LINTEL_S3_ACCESS_KEY_ID and LINTEL_S3_SECRET_ACCESS_KEY (or LINTEL_ALLOW_LOCAL_STORAGE=1 on a server with a real volume).",
      );
    }
    cached = new LocalObjectStore();
  } else {
    throw new Error(`Unknown LINTEL_STORAGE_DRIVER "${driver}". Use "local" or "s3".`);
  }
  return cached;
}

/**
 * Called once at startup. It fails fast and says what is wrong, instead of
 * letting the first upload be the moment the operator learns that files are
 * not persistent.
 */
export function validateStorageConfiguration(): { driver: string; description: string } {
  const store = getObjectStore();
  if (config.isProduction && store.driver === "local" && !config.allowLocalStorage) {
    throw new Error("Refusing to start with local file storage in production.");
  }
  const summary = { driver: store.driver, description: store.describe() };
  log.info("object storage configured", summary);
  return summary;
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
