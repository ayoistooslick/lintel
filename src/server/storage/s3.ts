import { createHash, createHmac } from "node:crypto";
import { assertSafeKey } from "./keys";
import { StorageError, type ObjectStat, type ObjectStore } from "./types";

/**
 * A small S3 client (AWS Signature Version 4) for S3-compatible object storage.
 *
 * It exists instead of a full SDK because Lintel needs five operations and the
 * AWS SDK is several megabytes of dependency for them. It targets path-style
 * addressing, which is what Neon Object Storage and MinIO/R2 expose:
 *
 *   LINTEL_S3_ENDPOINT=https://<endpoint>   (or AWS_ENDPOINT_URL_S3)
 *   LINTEL_S3_REGION=aws-eu-central-1       (or AWS_REGION)
 *   LINTEL_S3_BUCKET=lintel                 (bucket created once, outside Lintel)
 *   LINTEL_S3_ACCESS_KEY_ID / LINTEL_S3_SECRET_ACCESS_KEY
 *                                           (or AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY)
 *
 * The credentials stay on the server. Nothing here is ever sent to a browser.
 */

export interface S3Options {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

interface SignedRequest {
  url: string;
  headers: Record<string, string>;
}

const EMPTY_SHA256 = createHash("sha256").update("").digest("hex");

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmac(key: string | Uint8Array, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

/** RFC 3986 encoding, as AWS Signature Version 4 defines it. */
function uriEncode(value: string, encodeSlash = true): string {
  let out = "";
  for (const byte of new TextEncoder().encode(value)) {
    const ch = String.fromCharCode(byte);
    if (/[A-Za-z0-9\-_.~]/.test(ch)) out += ch;
    else if (ch === "/" && !encodeSlash) out += "/";
    else out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

function amzDate(now: Date): { stamp: string; short: string } {
  const stamp = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { stamp, short: stamp.slice(0, 8) };
}

export class S3ObjectStore implements ObjectStore {
  readonly driver = "s3" as const;
  private readonly endpoint: URL;

  constructor(private readonly options: S3Options) {
    this.endpoint = new URL(options.endpoint);
    if (this.endpoint.protocol !== "https:" && this.endpoint.protocol !== "http:") {
      throw new Error("LINTEL_S3_ENDPOINT must be an http(s) URL");
    }
    if (process.env.NODE_ENV === "production" && this.endpoint.protocol !== "https:") {
      throw new Error("LINTEL_S3_ENDPOINT must use HTTPS in production to protect object data and credentials in transit");
    }
  }

  describe(): string {
    return `S3-compatible bucket "${this.options.bucket}" at ${this.endpoint.host} (${this.options.region})`;
  }

  configured(): boolean {
    const o = this.options;
    return Boolean(o.endpoint && o.region && o.bucket && o.accessKeyId && o.secretAccessKey);
  }

  private encodeKey(key: string): string {
    return assertSafeKey(key)
      .split("/")
      .map((part) => uriEncode(part))
      .join("/");
  }

  private objectPath(key: string | null): string {
    return key === null
      ? `/${uriEncode(this.options.bucket)}`
      : `/${uriEncode(this.options.bucket)}/${this.encodeKey(key)}`;
  }

  private sign(
    method: string,
    key: string | null,
    query: Record<string, string>,
    extraHeaders: Record<string, string>,
    payloadHash: string,
  ): SignedRequest {
    const now = new Date();
    const { stamp, short } = amzDate(now);
    const headers: Record<string, string> = {
      host: this.endpoint.host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": stamp,
      ...extraHeaders,
    };
    if (this.options.sessionToken) headers["x-amz-security-token"] = this.options.sessionToken;

    const canonicalHeaders = Object.keys(headers)
      .map((name) => name.toLowerCase())
      .sort()
      .map((name) => `${name}:${String(headers[name] ?? headers[name.toLowerCase()]).trim()}\n`)
      .join("");
    const signedHeaders = Object.keys(headers)
      .map((name) => name.toLowerCase())
      .sort()
      .join(";");
    const canonicalQuery = Object.keys(query)
      .map((name) => [uriEncode(name), uriEncode(query[name] ?? "")] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([name, value]) => `${name}=${value}`)
      .join("&");

    const canonicalRequest = [
      method,
      this.objectPath(key),
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const scope = `${short}/${this.options.region}/s3/aws4_request`;
    const stringToSign = ["AWS4-HMAC-SHA256", stamp, scope, sha256Hex(canonicalRequest)].join("\n");
    const signingKey = hmac(hmac(hmac(hmac(`AWS4${this.options.secretAccessKey}`, short), this.options.region), "s3"), "aws4_request");
    const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");

    headers.authorization = `AWS4-HMAC-SHA256 Credential=${this.options.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    const url = new URL(this.objectPath(key), this.endpoint);
    if (canonicalQuery !== "") url.search = canonicalQuery;
    return { url: url.toString(), headers };
  }

  private async request(
    method: string,
    key: string | null,
    opts: { body?: Uint8Array; contentType?: string; query?: Record<string, string> } = {},
  ): Promise<Response> {
    if (!this.configured()) throw new StorageError("Object storage is not configured on this server.");
    const payloadHash = opts.body ? sha256Hex(opts.body) : EMPTY_SHA256;
    const extra: Record<string, string> = {};
    if (opts.contentType) extra["content-type"] = opts.contentType;
    const signed = this.sign(method, key, opts.query ?? {}, extra, payloadHash);
    let res: Response;
    try {
      res = await fetch(signed.url, {
        method,
        headers: signed.headers,
        body: opts.body as BodyInit | undefined,
        signal: AbortSignal.timeout(60_000),
      });
    } catch (err) {
      throw new StorageError(
        `Object storage could not be reached: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!res.ok && res.status !== 404) {
      const detail = (await res.text().catch(() => "")).slice(0, 300);
      throw new StorageError(`Object storage rejected the ${method} request (HTTP ${res.status})${detail ? `: ${detail}` : ""}`);
    }
    return res;
  }

  async put(key: string, bytes: Uint8Array, contentType: string): Promise<ObjectStat> {
    await this.request("PUT", key, { body: bytes, contentType });
    return { key, size: bytes.byteLength, contentType };
  }

  async get(key: string): Promise<Uint8Array> {
    const res = await this.request("GET", key);
    if (res.status === 404) throw new StorageError("That file is no longer stored", 404);
    return new Uint8Array(await res.arrayBuffer());
  }

  async stream(key: string): Promise<ReadableStream<Uint8Array> | null> {
    const res = await this.request("GET", key);
    if (res.status === 404 || !res.body) return null;
    return res.body as ReadableStream<Uint8Array>;
  }

  async head(key: string): Promise<ObjectStat | null> {
    const res = await this.request("HEAD", key);
    if (res.status === 404) return null;
    return {
      key,
      size: Number(res.headers.get("content-length") ?? 0),
      contentType: res.headers.get("content-type") ?? "application/octet-stream",
    };
  }

  async exists(key: string): Promise<boolean> {
    return (await this.head(key)) !== null;
  }

  async delete(key: string): Promise<void> {
    await this.request("DELETE", key);
  }

  /** List all objects beneath a trusted prefix, following every S3 page. */
  async list(prefix: string): Promise<ObjectStat[]> {
    const cleanPrefix = prefix.replace(/\\/+$/g, "");
    const safePrefix = assertSafeKey(cleanPrefix) + "/";
    const out: ObjectStat[] = [];
    let continuationToken: string | undefined;
    do {
      const query: Record<string, string> = {
        "list-type": "2",
        "encoding-type": "url",
        prefix: safePrefix,
      };
      if (continuationToken) query["continuation-token"] = continuationToken;
      const response = await this.request("GET", null, { query });
      if (response.status === 404) return out;
      const xml = await response.text();
      const decodeXml = (value: string) =>
        value
          .replace(/&amp;/g, "&")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&quot;/g, '"')
          .replace(/&apos;/g, "'");
      const contents = xml.match(/<Contents>[\\s\\S]*?<\\/Contents>/g) ?? [];
      for (const item of contents) {
        const encodedKey = /<Key>([\\s\\S]*?)<\\/Key>/.exec(item)?.[1];
        const sizeText = /<Size>(\\d+)<\\/Size>/.exec(item)?.[1];
        if (!encodedKey || sizeText === undefined) continue;
        const decodedKey = decodeXml(encodedKey);
        let key: string;
        try {
          key = decodeURIComponent(decodedKey);
        } catch {
          throw new StorageError("Object storage returned an invalid encoded object key.");
        }
        assertSafeKey(key);
        if (!key.startsWith(safePrefix)) continue;
        out.push({ key, size: Number(sizeText), contentType: "application/octet-stream" });
      }
      const truncated = /<IsTruncated>true<\\/IsTruncated>/.test(xml);
      const next = /<NextContinuationToken>([\\s\\S]*?)<\\/NextContinuationToken>/.exec(xml)?.[1];
      continuationToken = truncated && next ? decodeXml(next) : undefined;
      if (truncated && !continuationToken) {
        throw new StorageError("Object storage reported a truncated listing without a continuation token.");
      }
    } while (continuationToken);
    return out.sort((a, b) => a.key.localeCompare(b.key));
  }

  /**
   * A presigned GET the browser can follow for a few minutes. Lintel only
   * issues one after its own ownership check passes.
   */
  async signedUrl(key: string, expiresInSeconds: number): Promise<string | null> {
    if (!this.configured()) return null;
    const now = new Date();
    const { stamp, short } = amzDate(now);
    const scope = `${short}/${this.options.region}/s3/aws4_request`;
    const query: Record<string, string> = {
      "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
      "X-Amz-Credential": `${this.options.accessKeyId}/${scope}`,
      "X-Amz-Date": stamp,
      "X-Amz-Expires": String(Math.max(1, Math.min(expiresInSeconds, 604_800))),
      "X-Amz-SignedHeaders": "host",
    };
    if (this.options.sessionToken) query["X-Amz-Security-Token"] = this.options.sessionToken;
    const canonicalQuery = Object.keys(query)
      .map((name) => [uriEncode(name), uriEncode(query[name]!)] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([name, value]) => `${name}=${value}`)
      .join("&");
    const canonicalRequest = [
      "GET",
      this.objectPath(key),
      canonicalQuery,
      `host:${this.endpoint.host}\n`,
      "host",
      "UNSIGNED-PAYLOAD",
    ].join("\n");
    const stringToSign = ["AWS4-HMAC-SHA256", stamp, scope, sha256Hex(canonicalRequest)].join("\n");
    const signingKey = hmac(hmac(hmac(hmac(`AWS4${this.options.secretAccessKey}`, short), this.options.region), "s3"), "aws4_request");
    const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
    const url = new URL(this.objectPath(key), this.endpoint);
    url.search = `${canonicalQuery}&X-Amz-Signature=${signature}`;
    return url.toString();
  }

  async check(): Promise<{ ok: boolean; message: string }> {
    if (!this.configured()) {
      return { ok: false, message: "Object storage is not configured (endpoint, region, bucket or keys are missing)." };
    }
    try {
      const res = await this.request("HEAD", "health-probe");
      if (res.status === 404) return { ok: true, message: `Bucket "${this.options.bucket}" is reachable.` };
      return { ok: true, message: `Bucket "${this.options.bucket}" answered (HTTP ${res.status}).` };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  }
}

/** Build a store from environment variables, preferring LINTEL_S3_* names. */
export function s3OptionsFromEnv(env: NodeJS.ProcessEnv = process.env): S3Options | null {
  const endpoint = env.LINTEL_S3_ENDPOINT ?? env.AWS_ENDPOINT_URL_S3 ?? "";
  const region = env.LINTEL_S3_REGION ?? env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? "";
  const bucket = env.LINTEL_S3_BUCKET ?? "";
  const accessKeyId = env.LINTEL_S3_ACCESS_KEY_ID ?? env.AWS_ACCESS_KEY_ID ?? "";
  const secretAccessKey = env.LINTEL_S3_SECRET_ACCESS_KEY ?? env.AWS_SECRET_ACCESS_KEY ?? "";
  const sessionToken = env.LINTEL_S3_SESSION_TOKEN ?? env.AWS_SESSION_TOKEN;
  if (!endpoint && !bucket && !accessKeyId) return null;
  return { endpoint, region: region || "us-east-1", bucket, accessKeyId, secretAccessKey, sessionToken };
}
