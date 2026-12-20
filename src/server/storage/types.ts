/**
 * Lintel's storage contract.
 *
 * File contents live in an object store; PostgreSQL (Lintel's own metadata
 * database) keeps only keys, ownership and descriptive metadata. Two drivers
 * implement the contract today:
 *
 *   local — the persistent directory at LINTEL_DATA_DIR (default, and what
 *           existing installations already use),
 *   s3    — any S3-compatible endpoint, including Neon Object Storage.
 *
 * Nothing above this layer may assume a file is on the local disk: a Render or
 * panel restart can empty the machine while the objects survive.
 */

export type StorageDriver = "local" | "s3";

export interface ObjectStat {
  key: string;
  size: number;
  contentType: string;
}

export interface ObjectStore {
  readonly driver: StorageDriver;
  /** Human-readable description for diagnostics; never includes credentials. */
  describe(): string;
  /** Whether the store has everything it needs to be used. */
  configured(): boolean;
  put(key: string, bytes: Uint8Array, contentType: string): Promise<ObjectStat>;
  get(key: string): Promise<Uint8Array>;
  /** A readable body for HTTP responses, without buffering the whole object. */
  stream(key: string): Promise<ReadableStream<Uint8Array> | null>;
  head(key: string): Promise<ObjectStat | null>;
  exists(key: string): Promise<boolean>;
  /** List every object below a trusted, server-built prefix. */
  list(prefix: string): Promise<ObjectStat[]>;
  delete(key: string): Promise<void>;
  /**
   * A short-lived download URL, or null when the driver serves bytes itself.
   * The URL is never handed to a browser without an ownership check first.
   */
  signedUrl(key: string, expiresInSeconds: number): Promise<string | null>;
  /** Verify the store is reachable and the bucket exists. */
  check(): Promise<{ ok: boolean; message: string }>;
}

export class StorageError extends Error {
  constructor(
    message: string,
    readonly status: number = 503,
  ) {
    super(message);
    this.name = "StorageError";
  }
}
