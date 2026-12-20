import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { config } from "../config";
import { assertSafeKey, safeFilename } from "./keys";
import { StorageError, type ObjectStat, type ObjectStore } from "./types";

/**
 * The local driver keeps objects under LINTEL_DATA_DIR, exactly where Lintel
 * stored uploads and backups before the storage layer existed. Existing rows
 * keep working: a record without an object key falls back to its recorded
 * absolute path.
 */
export class LocalObjectStore implements ObjectStore {
  readonly driver = "local" as const;
  constructor(private readonly root: string = config.dataDir) {}

  describe(): string {
    return `local files under ${this.root}`;
  }

  configured(): boolean {
    return this.root !== "";
  }

  private resolve(key: string): string {
    const safe = assertSafeKey(key);
    const full = path.resolve(this.root, safe);
    if (full !== this.root && !full.startsWith(this.root + path.sep)) {
      throw new StorageError("Object key escapes the storage root", 400);
    }
    return full;
  }

  async put(key: string, bytes: Uint8Array, contentType: string): Promise<ObjectStat> {
    const full = this.resolve(key);
    mkdirSync(path.dirname(full), { recursive: true });
    const temp = `${full}.${process.pid}.${Date.now()}.part`;
    writeFileSync(temp, bytes);
    renameSync(temp, full);
    return { key, size: bytes.byteLength, contentType };
  }

  async get(key: string): Promise<Uint8Array> {
    const full = this.resolve(key);
    try {
      return new Uint8Array(readFileSync(full));
    } catch {
      throw new StorageError("That file is no longer stored", 404);
    }
  }

  async stream(key: string): Promise<ReadableStream<Uint8Array> | null> {
    const full = this.resolve(key);
    if (!existsSync(full)) return null;
    return Bun.file(full).stream() as ReadableStream<Uint8Array>;
  }

  async head(key: string): Promise<ObjectStat | null> {
    const full = this.resolve(key);
    if (!existsSync(full)) return null;
    const stat = statSync(full);
    return { key, size: stat.size, contentType: "application/octet-stream" };
  }

  async exists(key: string): Promise<boolean> {
    return existsSync(this.resolve(key));
  }

  async list(prefix: string): Promise<ObjectStat[]> {
    const normalized = prefix.replace(/\\/+$/g, "");
    const root = this.resolve(normalized);
    if (!existsSync(root)) return [];
    const out: ObjectStat[] = [];
    const stack = [root];
    while (stack.length > 0) {
      const current = stack.pop()!;
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile()) {
          const stat = statSync(full);
          out.push({
            key: path.relative(this.root, full).split(path.sep).join("/"),
            size: stat.size,
            contentType: "application/octet-stream",
          });
        }
      }
    }
    return out.sort((a, b) => a.key.localeCompare(b.key));
  }

  async delete(key: string): Promise<void> {
    rmSync(this.resolve(key), { force: true });
  }

  async signedUrl(_key: string, _expiresInSeconds: number): Promise<string | null> {
    return null;
  }

  async check(): Promise<{ ok: boolean; message: string }> {
    try {
      mkdirSync(this.root, { recursive: true });
      const probe = path.join(this.root, `.write-probe-${process.pid}`);
      writeFileSync(probe, "ok");
      rmSync(probe, { force: true });
      return { ok: true, message: "The data directory is writable." };
    } catch (err) {
      return { ok: false, message: `The data directory is not writable: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
}

/** A download name that is safe to put in Content-Disposition. */
export function contentDisposition(filename: string, fallback = "download"): string {
  return `attachment; filename="${safeFilename(filename, fallback)}"`;
}
