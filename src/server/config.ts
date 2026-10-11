import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import path from "node:path";

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n)) throw new Error(`Environment variable ${name} must be an integer, got ${JSON.stringify(raw)}`);
  return n;
}

function boolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  return ["1", "true", "yes", "on"].includes(raw.toLowerCase());
}

/** Resolve (and create) the data directory. */
const dataDir = path.resolve(process.env.LINTEL_DATA_DIR ?? path.join(process.cwd(), ".lintel-data"));
mkdirSync(dataDir, { recursive: true });

/**
 * The master secret is used to derive keys for session token hashing and
 * encrypting per-instance admin credentials at rest. If LINTEL_SECRET_KEY is
 * not provided, a random one is generated once and persisted (0600) inside the
 * data directory so sessions survive restarts. There is deliberately no
 * fixed default secret.
 */
function resolveMasterSecret(): { secret: string; generated: boolean } {
  const fromEnv = process.env.LINTEL_SECRET_KEY;
  if (fromEnv && fromEnv.length >= 16) return { secret: fromEnv, generated: false };
  if (fromEnv && fromEnv.length > 0) {
    throw new Error("LINTEL_SECRET_KEY must be at least 16 characters long.");
  }
  const secretFile = path.join(dataDir, "master.key");
  if (existsSync(secretFile)) {
    return { secret: readFileSync(secretFile, "utf8").trim(), generated: true };
  }
  const secret = randomBytes(32).toString("base64url");
  writeFileSync(secretFile, secret + "\n", { mode: 0o600 });
  try {
    chmodSync(secretFile, 0o600);
  } catch {
    /* best effort */
  }
  return { secret, generated: true };
}

const master = resolveMasterSecret();
const configuredUvPath = process.env.LINTEL_UV_PATH;
const uvPath = configuredUvPath && configuredUvPath.includes(path.sep) ? path.resolve(configuredUvPath) : configuredUvPath ?? "uv";
const configuredUvxPath = process.env.LINTEL_UVX_PATH;
const uvxPath = configuredUvxPath && configuredUvxPath.includes(path.sep)
  ? path.resolve(configuredUvxPath)
  : configuredUvPath && configuredUvPath.includes(path.sep)
    ? path.join(path.dirname(uvPath), "uvx")
    : configuredUvxPath ?? "uvx";

export const config = {
  port: intEnv("PORT", intEnv("LINTEL_PORT", 3000)),
  host: process.env.LINTEL_HOST ?? "0.0.0.0",
  baseUrl: (process.env.LINTEL_BASE_URL ?? `http://localhost:${intEnv("PORT", intEnv("LINTEL_PORT", 3000))}`).replace(/\/+$/, ""),
  secretKey: master.secret,
  secretKeyGenerated: master.generated,
  dataDir,
  dbPath: process.env.LINTEL_DB && process.env.LINTEL_DB.length > 0 ? path.resolve(process.env.LINTEL_DB) : path.join(dataDir, "lintel.sqlite3"),
  instancesDir: path.join(dataDir, "instances"),
  cacheDir: path.join(dataDir, "cache"),
  backupsDir: path.join(dataDir, "backups"),
  uploadsDir: path.join(dataDir, "uploads"),
  logsDir: path.join(dataDir, "logs"),
  portRangeStart: intEnv("LINTEL_PORT_RANGE_START", 8100),
  portRangeEnd: intEnv("LINTEL_PORT_RANGE_END", 8299),
  maxInstances: intEnv("LINTEL_MAX_INSTANCES", 10),
  jobConcurrency: intEnv("LINTEL_JOB_CONCURRENCY", 2),
  jobPollIntervalMs: intEnv("LINTEL_JOB_POLL_MS", 700),
  schedulerEnabled: boolEnv("LINTEL_SCHEDULER_ENABLED", true),
  autoRestartInstances: boolEnv("LINTEL_AUTO_RESTART", true),
  tabbycatRepoUrl: process.env.LINTEL_TABBYCAT_REPO ?? "https://github.com/TabbycatDebate/tabbycat.git",
  /** Versions offered for new deployments (tags in the official repo). */
  tabbycatVersions: (process.env.LINTEL_TABBYCAT_VERSIONS ?? "v2.11.0")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean),
  defaultTabbycatVersion: process.env.LINTEL_DEFAULT_TABBYCAT_VERSION ?? "",
  sessionTtlMs: intEnv("LINTEL_SESSION_TTL_DAYS", 30) * 24 * 60 * 60 * 1000,
  uvPath,
  uvxPath,
  pythonVersion: process.env.LINTEL_PYTHON_VERSION ?? "3.11",
  nodeMaxWorkers: intEnv("LINTEL_TABBYCAT_WORKERS", 2),
  logLineLimit: intEnv("LINTEL_LOG_LINE_LIMIT", 2000),
  isTest: process.env.NODE_ENV === "test" || process.env.LINTEL_TEST === "1",
};

if (!config.defaultTabbycatVersion) {
  config.defaultTabbycatVersion = config.tabbycatVersions[0]!;
}

for (const dir of [
  config.instancesDir,
  config.cacheDir,
  config.backupsDir,
  config.uploadsDir,
  config.logsDir,
]) {
  mkdirSync(dir, { recursive: true });
}
