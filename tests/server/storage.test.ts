import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalObjectStore } from "../../src/server/storage/local";
import { getObjectStore, resetObjectStore } from "../../src/server/storage";
import { deleteInstanceMedia, migrateLocalMediaToObjectStore, replaceInstanceMediaFromDirectory, snapshotInstanceMedia } from "../../src/server/storage/media";
import { S3ObjectStore } from "../../src/server/storage/s3";
import { assertSafeKey, backupObjectKey, safeFilename, uploadObjectKey } from "../../src/server/storage/keys";
import { createUpload, getUpload, readUploadBytes, readUploadText } from "../../src/server/storage/uploads";
import {
  backupArchiveStream,
  deleteBackupObject,
  materializeBackup,
  publishBackupArchive,
} from "../../src/server/storage/backups";
import { getDb } from "../../src/server/db";
import { config } from "../../src/server/config";
import { createInstanceRow } from "../../src/server/instances/service";
import { freshDb } from "./helpers";

const root = mkdtempSync(path.join(tmpdir(), "lintel-objects-"));

describe("object keys", () => {
  test("keys are built from server ids and reject traversal", async () => {
    const key = uploadObjectKey({ instanceId: "ins_abc", uploadId: "upl_123", filename: "../../etc/passwd" });
    expect(key.startsWith("uploads/ins_abc/")).toBe(true);
    // Only the last path segment survives, and it loses its leading dots.
    expect(key).not.toContain("..");
    expect(key).not.toContain("etc/");
    expect(key).toBe("uploads/ins_abc/upl_123-passwd");

    expect(() => assertSafeKey("../secrets")).toThrow();
    expect(() => assertSafeKey("/etc/passwd")).toThrow();
    expect(() => assertSafeKey("uploads//empty")).toThrow();
    expect(() => uploadObjectKey({ instanceId: "../x", uploadId: "upl_1", filename: "a.csv" })).toThrow();
    expect(() => backupObjectKey({ instanceId: "ins_1", backupId: "../x" })).toThrow();
  });

  test("display filenames cannot escape into a path", async () => {
    expect(safeFilename("../../etc/passwd")).toBe("passwd");
    expect(safeFilename("teams (round 1).csv")).toBe("teams _round 1_.csv");
    expect(safeFilename("", "fallback.csv")).toBe("fallback.csv");
  });
});

describe("local object store", () => {
  const store = new LocalObjectStore(root);

  test("round-trips bytes, metadata and deletion", async () => {
    const bytes = new TextEncoder().encode("reference,institution\nA,B\n");
    const saved = await store.put("uploads/ins_1/upl_1-teams.csv", bytes, "text/csv");
    expect(saved.size).toBe(bytes.byteLength);
    expect(await store.exists("uploads/ins_1/upl_1-teams.csv")).toBe(true);
    expect((await store.head("uploads/ins_1/upl_1-teams.csv"))?.size).toBe(bytes.byteLength);
    await store.put("uploads/ins_1/second.csv", new TextEncoder().encode("x"), "text/csv");
    await store.put("uploads/ins_2/other.csv", new TextEncoder().encode("y"), "text/csv");
    expect((await store.list("uploads/ins_1")).map((item) => item.key)).toEqual([
      "uploads/ins_1/second.csv",
      "uploads/ins_1/upl_1-teams.csv",
    ]);

    const read = await store.get("uploads/ins_1/upl_1-teams.csv");
    expect(new TextDecoder().decode(read)).toContain("A,B");
    expect(readFileSync(path.join(root, "uploads/ins_1/upl_1-teams.csv"), "utf8")).toContain("A,B");

    await store.delete("uploads/ins_1/upl_1-teams.csv");
    expect(await store.exists("uploads/ins_1/upl_1-teams.csv")).toBe(false);
    await expect(store.get("uploads/ins_1/upl_1-teams.csv")).rejects.toThrow();
  });

  test("reports readiness and offers no direct links", async () => {
    expect((await store.check()).ok).toBe(true);
    expect(await store.signedUrl("anything", 60)).toBeNull();
  });
});

describe("S3-compatible store (Neon Object Storage shape)", () => {
  const secret = "test-secret-key";
  const accessKey = "test-access-key";
  const objects = new Map<string, Uint8Array>();
  let server: ReturnType<typeof Bun.serve>;
  let base = "";

  function enc(value: string): string {
    return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  }

  /** Verify a request exactly the way S3 would, from the request it received. */
  function signatureValid(req: Request, url: URL): boolean {
    const auth = req.headers.get("authorization") ?? "";
    const match = /Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]+)/.exec(auth);
    if (!match) return false;
    const [, , date, region, signedHeadersRaw, signature] = match;
    const signedHeaders = signedHeadersRaw!.split(";");
    const canonicalHeaders = signedHeaders
      .map((name) => `${name}:${(req.headers.get(name) ?? "").trim()}\n`)
      .join("");
    const canonicalQuery = [...url.searchParams.entries()]
      .map(([k, v]) => [enc(k), enc(v)] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([k, v]) => `${k}=${v}`)
      .join("&");
    const payloadHash = req.headers.get("x-amz-content-sha256") ?? "";
    const canonicalRequest = [
      req.method,
      url.pathname,
      canonicalQuery,
      canonicalHeaders,
      signedHeadersRaw,
      payloadHash,
    ].join("\n");
    const scope = `${date}/${region}/s3/aws4_request`;
    const stringToSign = ["AWS4-HMAC-SHA256", req.headers.get("x-amz-date"), scope, createHash("sha256").update(canonicalRequest).digest("hex")].join("\n");
    const k1 = createHmac("sha256", `AWS4${secret}`).update(date!).digest();
    const k2 = createHmac("sha256", k1).update(region!).digest();
    const k3 = createHmac("sha256", k2).update("s3").digest();
    const signingKey = createHmac("sha256", k3).update("aws4_request").digest();
    const key = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
    return key === signature;
  }

  beforeAll(async () => {
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (!signatureValid(req, url)) {
          return new Response("SignatureDoesNotMatch", { status: 403 });
        }
        const key = decodeURIComponent(url.pathname);
        if (req.method === "PUT") {
          const body = new Uint8Array(await req.arrayBuffer());
          const claimed = req.headers.get("x-amz-content-sha256");
          if (claimed !== createHash("sha256").update(body).digest("hex")) {
            return new Response("BadDigest", { status: 400 });
          }
          objects.set(key, body);
          return new Response(null, { status: 200 });
        }
        if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
          const prefix = url.searchParams.get("prefix") ?? "";
          const items = [...objects.entries()]
            .filter(([objectKey]) => objectKey.startsWith(`/lintel/${prefix}`))
            .map(([objectKey, body]) => {
              const encoded = encodeURIComponent(objectKey.slice("/lintel/".length));
              return `<Contents><Key>${encoded}</Key><Size>${body.byteLength}</Size></Contents>`;
            })
            .join("");
          return new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`, {
            status: 200,
            headers: { "content-type": "application/xml" },
          });
        }
        if (req.method === "GET" || req.method === "HEAD") {
          const body = objects.get(key);
          if (!body) return new Response("NoSuchKey", { status: 404 });
          return new Response(req.method === "HEAD" ? null : (body as unknown as BodyInit), {
            status: 200,
            headers: { "content-length": String(body.byteLength), "content-type": "application/gzip" },
          });
        }
        if (req.method === "DELETE") {
          objects.delete(key);
          return new Response(null, { status: 204 });
        }
        return new Response("Unsupported", { status: 405 });
      },
    });
    base = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => server.stop(true));

  test("signs and performs put, head, get and delete", async () => {
    const store = new S3ObjectStore({
      endpoint: base,
      region: "aws-eu-central-1",
      bucket: "lintel",
      accessKeyId: accessKey,
      secretAccessKey: secret,
    });
    const bytes = new TextEncoder().encode("backup-bytes");
    const info = await store.put("backups/ins_1/bkp_1.tar.gz", bytes, "application/gzip");
    expect(info.size).toBe(bytes.byteLength);
    await store.put("backups/ins_1/second.tar.gz", new TextEncoder().encode("second"), "application/gzip");
    await store.put("backups/ins_2/other.tar.gz", new TextEncoder().encode("other"), "application/gzip");

    const listed = await store.list("backups/ins_1");
    expect(listed.map((item) => item.key)).toEqual([
      "backups/ins_1/bkp_1.tar.gz",
      "backups/ins_1/second.tar.gz",
    ]);

    expect(await store.exists("backups/ins_1/bkp_1.tar.gz")).toBe(true);
    expect((await store.head("backups/ins_1/bkp_1.tar.gz"))?.size).toBe(bytes.byteLength);
    expect(new TextDecoder().decode(await store.get("backups/ins_1/bkp_1.tar.gz"))).toBe("backup-bytes");
    expect(objects.has("/lintel/backups/ins_1/bkp_1.tar.gz")).toBe(true);

    await store.delete("backups/ins_1/bkp_1.tar.gz");
    expect(await store.exists("backups/ins_1/bkp_1.tar.gz")).toBe(false);
  });

  test("requires HTTPS for production object storage", () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      expect(
        () =>
          new S3ObjectStore({
            endpoint: base,
            region: "aws-eu-central-1",
            bucket: "lintel",
            accessKeyId: accessKey,
            secretAccessKey: secret,
          }),
      ).toThrow(/must use HTTPS in production/);
    } finally {
      if (previous === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous;
    }
  });

  test("presigns a download link without sending a request", async () => {
    const store = new S3ObjectStore({
      endpoint: base,
      region: "aws-eu-central-1",
      bucket: "lintel",
      accessKeyId: accessKey,
      secretAccessKey: secret,
    });
    const url = await store.signedUrl("backups/ins_1/bkp_2.tar.gz", 300);
    expect(url).toContain("X-Amz-Signature=");
    expect(url).toContain("X-Amz-Expires=300");
    expect(url).toContain("/lintel/backups/ins_1/bkp_2.tar.gz");
    expect(url).not.toContain(secret);
  });

  test("a wrong secret is rejected by the server, not silently accepted", async () => {
    const store = new S3ObjectStore({
      endpoint: base,
      region: "aws-eu-central-1",
      bucket: "lintel",
      accessKeyId: accessKey,
      secretAccessKey: "wrong-secret",
    });
    await expect(store.put("uploads/x/y.csv", new TextEncoder().encode("a"), "text/csv")).rejects.toThrow(/403/);
  });

  test("migrates legacy tournament media and snapshots/replaces it in durable storage", async () => {
    const envNames = [
      "LINTEL_STORAGE_DRIVER",
      "LINTEL_S3_ENDPOINT",
      "LINTEL_S3_REGION",
      "LINTEL_S3_BUCKET",
      "LINTEL_S3_ACCESS_KEY_ID",
      "LINTEL_S3_SECRET_ACCESS_KEY",
      "LINTEL_STORAGE_PREFIX",
    ];
    const previous = new Map(envNames.map((name) => [name, process.env[name]]));
    const source = path.join(root, "legacy-media");
    const replacement = path.join(root, "replacement-media");
    const snapshot = path.join(root, "media-snapshot");
    const bytes = new TextEncoder().encode("legacy image bytes");
    try {
      process.env.LINTEL_STORAGE_DRIVER = "s3";
      process.env.LINTEL_S3_ENDPOINT = base;
      process.env.LINTEL_S3_REGION = "aws-eu-central-1";
      process.env.LINTEL_S3_BUCKET = "lintel";
      process.env.LINTEL_S3_ACCESS_KEY_ID = accessKey;
      process.env.LINTEL_S3_SECRET_ACCESS_KEY = secret;
      delete process.env.LINTEL_STORAGE_PREFIX;
      resetObjectStore();

      mkdirSync(path.join(source, "round 1"), { recursive: true });
      writeFileSync(path.join(source, "round 1", "logo café.png"), bytes);
      expect(getObjectStore().driver).toBe("s3");
      expect(await migrateLocalMediaToObjectStore("ins_media", source)).toBe(1);
      expect(await migrateLocalMediaToObjectStore("ins_media", source)).toBe(0);

      expect(await snapshotInstanceMedia("ins_media", source, snapshot)).toBe(1);
      expect(Buffer.from(readFileSync(path.join(snapshot, "round 1", "logo café.png")))).toEqual(Buffer.from(bytes));

      mkdirSync(replacement, { recursive: true });
      writeFileSync(path.join(replacement, "replacement.png"), "new image");
      expect(await replaceInstanceMediaFromDirectory("ins_media", replacement)).toBe(1);

      const restored = path.join(root, "restored-media");
      expect(await snapshotInstanceMedia("ins_media", source, restored)).toBe(1);
      expect(readFileSync(path.join(restored, "replacement.png"), "utf8")).toBe("new image");
      expect(existsSync(path.join(restored, "round 1", "logo café.png"))).toBe(false);

      await getObjectStore().put("media/ins_other/keep.png", new TextEncoder().encode("keep"), "image/png");
      expect(await deleteInstanceMedia("ins_media")).toBe(1);
      expect(await getObjectStore().list("media/ins_media")).toEqual([]);
      expect(await getObjectStore().exists("media/ins_other/keep.png")).toBe(true);
    } finally {
      resetObjectStore();
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      resetObjectStore();
      rmSync(source, { recursive: true, force: true });
      rmSync(replacement, { recursive: true, force: true });
      rmSync(snapshot, { recursive: true, force: true });
    }
  });
});

describe("upload records", () => {
  beforeEach(async () => await freshDb());

  test("store ownership, metadata and contents together", async () => {
    const user = await getTestUser();
    const instance = await createInstanceRow({
      userId: user,
      name: "Storage One",
      slug: "storage-one",
      version: config.defaultTabbycatVersion,
      rounds: 3,
      dir: path.join(root, "storage-one"),
    });
    const bytes = new TextEncoder().encode("reference,institution\nAlpha,Beta\n");
    const row = await createUpload({
      userId: user,
      instanceId: instance.id,
      kind: "teams",
      filename: "teams.csv",
      contentType: "text/csv; charset=utf-8",
      bytes,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    expect(row.storage_driver).toBe("local");
    expect(row.storage_key?.startsWith(`uploads/${instance.id}/`)).toBe(true);
    expect(row.size_bytes).toBe(bytes.byteLength);
    expect(row.content_type).toBe("text/csv; charset=utf-8");
    expect(row.path).toBeTruthy();
    expect(existsSync(row.path)).toBe(true);
    expect(await readUploadText(row)).toContain("Alpha,Beta");
    expect((await getUpload(row.id))?.storage_key).toBe(row.storage_key);
  });

  test("a row created before the storage layer still reads from its path", async () => {
    const userId = await getTestUser();
    const instance = await createInstanceRow({
      userId,
      name: "Storage Legacy",
      slug: "storage-legacy",
      version: config.defaultTabbycatVersion,
      rounds: 3,
      dir: path.join(root, "storage-legacy"),
    });
    const legacy = path.join(root, "legacy-upload.csv");
    writeFileSync(legacy, "reference,institution\nOld,School\n");
    await getDb().query(
        `INSERT INTO uploads (id, user_id, instance_id, filename, path, kind, size_bytes, created_at)
         VALUES ('upl_legacy', ?, ?, 'teams.csv', ?, 'teams', 30, ?)`,
      )
      .run(userId, instance.id, legacy, Date.now());
    const row = (await getUpload("upl_legacy"))!;
    expect(row.storage_key).toBeNull();
    expect(await readUploadText(row)).toContain("Old,School");
    expect(new TextDecoder().decode(await readUploadBytes(row))).toContain("Old,School");
  });
});

describe("backup archives in object storage", () => {
  beforeEach(async () => await freshDb());

  test("an archive is published, fetched for verify and restore, and deleted", async () => {
    const archivePath = path.join(root, "built-backup.tar.gz");
    writeFileSync(archivePath, "pretend-tar-gz-bytes");

    const published = await publishBackupArchive({
      instanceId: "ins_bkp_1",
      backupId: "bkp_1",
      filePath: archivePath,
    });
    expect(published.driver).toBe("local");
    expect(published.key).toBe("backups/ins_bkp_1/bkp_1.tar.gz");
    expect(existsSync(path.join(config.dataDir, published.key))).toBe(true);
    expect(published.sha256).toHaveLength(64);

    // The record as the database would hold it after the local file is gone
    // (a host restart on an ephemeral disk): restore still finds the bytes.
    const record = {
      id: "bkp_1",
      instance_id: "ins_bkp_1",
      path: null as string | null,
      storage_key: published.key,
      storage_driver: published.driver,
      sha256: published.sha256,
      size_bytes: published.size,
    };
    const materialized = await materializeBackup(record);
    expect(materialized.temporary).toBe(true);
    expect(readFileSync(materialized.path, "utf8")).toBe("pretend-tar-gz-bytes");

    const streamed = await backupArchiveStream(record);
    expect(streamed?.size).toBe(published.size);
    expect(await new Response(streamed!.stream).text()).toBe("pretend-tar-gz-bytes");

    await deleteBackupObject(record);
    expect(existsSync(path.join(config.dataDir, published.key))).toBe(false);
  });

  test("a backup recorded under another driver is refused with an explanation", async () => {
    const record = {
      id: "bkp_2",
      instance_id: "ins_bkp_2",
      path: null,
      storage_key: "backups/ins_bkp_2/bkp_2.tar.gz",
      storage_driver: "s3",
      sha256: null,
      size_bytes: 0,
    };
    await expect(materializeBackup(record)).rejects.toThrow(/storage driver/i);
  });
});

async function getTestUser(): Promise<string> {
  const id = "usr_storage_test";
  await getDb().query(
      `INSERT INTO users (id, email, name, password_hash, role, disabled, created_at, updated_at)
       VALUES (?, ?, 'Storage', 'x', 'user', 0, ?, ?)`,
    )
    .run(id, `${id}-${Date.now()}@example.test`, Date.now(), Date.now());
  return id;
}
