import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import path from "node:path";
import { createLogger } from "./lib/logger";
import { resolveAiModels } from "./ai/models";

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n)) throw new Error(`Environment variable ${name} must be an integer, got ${JSON.stringify(raw)}`);
  return n;
}

/** A lower-case hostname without scheme, port, path or leading dots. */
function normalizeHostname(value: string): string {
  let host = value.trim().toLowerCase();
  host = host.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  host = host.split(":")[0] ?? "";
  host = host.replace(/^\*\./, "").replace(/^\^?\.+/, "").replace(/\$?$/, "");
  return host.replace(/^\.+|\.+$/g, "");
}

/**
 * Accept only a Discord invitation on an approved Discord domain. The value is
 * rejected when it points anywhere else, so a typo or a hostile configuration
 * cannot turn the community link into a redirect to an unknown site.
 */
export function approvedDiscordInvite(value: string): string {
  const trimmed = value.trim();
  if (trimmed === "") return "";
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    createLogger("config").warn("ignored LINTEL_DISCORD_INVITE_URL: not a URL", { value: trimmed });
    return "";
  }
  if (url.protocol !== "https:") {
    createLogger("config").warn("ignored LINTEL_DISCORD_INVITE_URL: it must use HTTPS");
    return "";
  }
  const host = url.hostname.toLowerCase();
  const approved = host === "discord.gg" || host === "discord.com" || host === "www.discord.com";
  const pathOk = host === "discord.gg" ? url.pathname.length > 1 : url.pathname.startsWith("/invite/");
  if (!approved || !pathOk) {
    createLogger("config").warn("ignored LINTEL_DISCORD_INVITE_URL: not an approved Discord invitation", {
      host,
      path: url.pathname,
    });
    return "";
  }
  return url.toString();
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

const port = intEnv("PORT", intEnv("SERVER_PORT", intEnv("LINTEL_PORT", 3000)));

const isProduction = process.env.NODE_ENV === "production";

/**
 * The application database (Neon PostgreSQL) is the source of truth for every
 * account, session, tournament, job and file record. `DATABASE_URL` is accepted
 * as a fallback because that is the name `neon env pull` writes.
 */
const appDatabaseUrl = (
  process.env.LINTEL_APP_DATABASE_URL ??
  process.env.DATABASE_URL ??
  ""
).trim();

/**
 * Migrations, the SQLite importer and provisioning need a direct connection,
 * not a transaction-mode pooler. When only the pooled URL is configured and it
 * is a Neon pooler hostname, the direct host is the same name without
 * `-pooler`; otherwise the pooled URL is reused.
 */
function resolveDirectDatabaseUrl(pooled: string): string {
  const explicit = (process.env.LINTEL_APP_DATABASE_URL_DIRECT ?? "").trim();
  if (explicit) return explicit;
  if (!pooled) return "";
  try {
    const url = new URL(pooled);
    if (url.hostname.includes("-pooler")) {
      url.hostname = url.hostname.replace("-pooler", "");
      return url.toString();
    }
  } catch {
    // An unparseable URL is reported by the database layer, not repaired here.
  }
  return pooled;
}

/**
 * The public base URL is typically injected as a preview URL like
 * `https://8104-<workspace>.e2b.app`, with the port embedded in the first
 * hostname label. When the panel later starts on a different port, that URL
 * goes stale and every tournament link Lintel hands out points at a dead
 * address. Normalize that first label back onto the port Lintel really listens
 * on, and log the normalization so operators can see it.
 */
function resolveBaseUrl(): string {
  const raw = (
    process.env.LINTEL_BASE_URL ??
    (process.env.LINTEL_PUBLIC_HOSTNAME ?? process.env.PUBLIC_HOSTNAME
      ? `${process.env.LINTEL_PUBLIC_SCHEME ?? "http"}://${process.env.LINTEL_PUBLIC_HOSTNAME ?? process.env.PUBLIC_HOSTNAME}`
      : `http://localhost:${port}`)
  ).replace(/\/+$/, "");
  try {
    const url = new URL(raw);
    const label = url.hostname.match(/^(\d+)-(.+)$/);
    if (label && Number(label[1]) !== port) {
      const previous = url.origin;
      url.hostname = `${port}-${label[2]}`;
      createLogger("config").info("normalized the public base URL onto the panel's actual port", {
        configured: previous,
        used: url.origin,
        port,
      });
      return url.origin;
    }
  } catch {
    // An unusable URL is reported at startup rather than half-repaired.
  }
  return raw;
}

const aiBaseUrl = (process.env.LINTEL_AI_BASE_URL ?? "https://coarena.ai/api/v1").trim();
const resolvedAiModels = resolveAiModels({
  baseUrl: aiBaseUrl,
  primary: process.env.LINTEL_AI_MODEL,
  fallbacks: process.env.LINTEL_AI_FALLBACK_MODELS,
});
for (const warning of resolvedAiModels.warnings) {
  createLogger("config").warn(warning);
}

export const config = {
  port,
  host: "0.0.0.0",
  publicHostname: process.env.LINTEL_PUBLIC_HOSTNAME ?? process.env.PUBLIC_HOSTNAME ?? "",
  allocationIp: process.env.SERVER_IP ?? process.env.P_SERVER_IP ?? "",
  baseUrl: resolveBaseUrl(),
  secretKey: master.secret,
  secretKeyGenerated: master.generated,
  isProduction,
  dataDir,
  /** Only the SQLite importer reads this; the runtime never opens SQLite. */
  legacyDbPath: process.env.LINTEL_DB && process.env.LINTEL_DB.length > 0 ? path.resolve(process.env.LINTEL_DB) : path.join(dataDir, "lintel.sqlite3"),
  appDatabaseUrl,
  appDatabaseUrlDirect: resolveDirectDatabaseUrl(appDatabaseUrl),
  databasePoolSize: intEnv("LINTEL_APP_DATABASE_POOL", 5),
  databaseQueryAttempts: intEnv("LINTEL_APP_DATABASE_ATTEMPTS", 3),
  /** "", "require" or "disable"; empty lets the connection string decide. */
  databaseSsl: (process.env.LINTEL_APP_DATABASE_SSL ?? "").trim().toLowerCase(),
  instancesDir: path.join(dataDir, "instances"),
  cacheDir: path.join(dataDir, "cache"),
  backupsDir: path.join(dataDir, "backups"),
  uploadsDir: path.join(dataDir, "uploads"),
  logsDir: path.join(dataDir, "logs"),
  portRangeStart: intEnv("LINTEL_PORT_RANGE_START", 8100),
  portRangeEnd: intEnv("LINTEL_PORT_RANGE_END", 8299),
  maxInstances: intEnv("LINTEL_MAX_INSTANCES", 10),
  jobConcurrency: intEnv("LINTEL_JOB_CONCURRENCY", 2),
  backupRetention: intEnv("LINTEL_BACKUP_RETENTION", 30),
  /**
   * Proxies whose X-Forwarded-For header may be trusted. Empty (the default)
   * means the header is ignored, so callers cannot forge their own address to
   * dodge rate limits.
   */
  trustedProxies: (process.env.LINTEL_TRUSTED_PROXIES ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean),
  jobPollIntervalMs: intEnv("LINTEL_JOB_POLL_MS", 700),
  /** Upstream Tabbycat request timeout and safe GET/HEAD retry policy. */
  proxyTimeoutMs: intEnv("LINTEL_PROXY_TIMEOUT_MS", 30_000),
  proxyRetries: intEnv("LINTEL_PROXY_RETRIES", 2),
  schedulerEnabled: boolEnv("LINTEL_SCHEDULER_ENABLED", true),
  autoRestartInstances: boolEnv("LINTEL_AUTO_RESTART", true),
  tabbycatRepoUrl: process.env.LINTEL_TABBYCAT_REPO ?? "https://github.com/TabbycatDebate/tabbycat.git",
  /** Versions offered for new deployments (tags in the official repo). */
  tabbycatVersions: (process.env.LINTEL_TABBYCAT_VERSIONS ?? "v2.12.1")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean),
  defaultTabbycatVersion: process.env.LINTEL_DEFAULT_TABBYCAT_VERSION ?? "",
  /**
   * Browsers cap persistent cookies at 400 days. Lintel renews this cookie on
   * authenticated requests, while the session row itself has no routine
   * expiry until the user logs out or an administrator revokes it.
   */
  sessionCookieMaxAgeSeconds: 400 * 24 * 60 * 60,
  uvPath: process.env.LINTEL_UV_PATH ?? "uv",
  pythonVersion: process.env.LINTEL_PYTHON_VERSION ?? "3.11",
  nodeMaxWorkers: intEnv("LINTEL_TABBYCAT_WORKERS", 2),
  logLineLimit: intEnv("LINTEL_LOG_LINE_LIMIT", 2000),
  paystackSecretKey: (process.env.PAYSTACK_SECRET_KEY ?? "").trim(),
  paystackPublicKey: (process.env.PAYSTACK_PUBLIC_KEY ?? "").trim(),
  paystackWebhookSecret: (process.env.PAYSTACK_WEBHOOK_SECRET ?? "").trim(),
  /**
   * Transactional email for verification and password recovery. Resend's HTTP
   * API is used when RESEND_API_KEY and LINTEL_EMAIL_FROM are present. Without
   * both, no provider is configured and the API reports that honestly instead
   * of claiming an email was sent.
   */
  emailProvider: (process.env.LINTEL_EMAIL_PROVIDER ?? "").trim().toLowerCase(),
  resendApiKey: (process.env.RESEND_API_KEY ?? "").trim(),
  emailFrom: (process.env.LINTEL_EMAIL_FROM ?? process.env.EMAIL_FROM ?? "").trim(),
  emailReplyTo: (process.env.LINTEL_EMAIL_REPLY_TO ?? process.env.EMAIL_REPLY_TO ?? "").trim(),
  emailBaseUrl: (process.env.LINTEL_EMAIL_BASE_URL ?? "").trim(),
  /**
   * Repeatable bootstrap administrator. The email defaults to the initial
   * owner address; a password is only ever read from the environment or CLI,
   * never committed to source. Without a password the bootstrap does nothing.
   */
  adminEmail: (process.env.LINTEL_ADMIN_EMAIL ?? "davidayodele847@gmail.com").trim().toLowerCase(),
  adminPassword: process.env.LINTEL_ADMIN_PASSWORD ?? "",
  adminName: (process.env.LINTEL_ADMIN_NAME ?? "Administrator").trim() || "Administrator",
  /**
   * Optional explicit Web Push VAPID keys. When these are empty, Lintel derives
   * a stable P-256 key pair from the master secret (never a hardcoded secret).
   */
  vapidPublicKey: (process.env.VAPID_PUBLIC_KEY ?? process.env.LINTEL_VAPID_PUBLIC_KEY ?? "").trim(),
  vapidPrivateKey: (process.env.VAPID_PRIVATE_KEY ?? process.env.LINTEL_VAPID_PRIVATE_KEY ?? "").trim(),
  vapidSubject: (process.env.VAPID_SUBJECT ?? process.env.LINTEL_VAPID_SUBJECT ?? "").trim(),
  /**
   * The wildcard domain for tournament addresses, for example
   * `lintel.goldens.dev`. A tournament at slug `regent-open` is then reachable
   * at `regent-open.lintel.goldens.dev` as well as `/t/regent-open/`.
   */
  tournamentDomain: normalizeHostname(process.env.LINTEL_TOURNAMENT_DOMAIN ?? "lintel.goldens.dev"),
  /**
   * The Discord invitation shown on the home page, footer and support page.
   * Only an approved Discord invitation address is accepted; anything else is
   * ignored with a warning rather than shown to visitors.
   */
  discordInviteUrl: approvedDiscordInvite(
    process.env.LINTEL_DISCORD_INVITE_URL ?? "https://discord.gg/wCGzg6dBP",
  ),
  /**
   * Storage driver: "local" (default, LINTEL_DATA_DIR) or "s3" (any
   * S3-compatible bucket, including Neon Object Storage). The store itself is
   * built in src/server/storage so credentials never reach config logging.
   */
  storageDriver: (process.env.LINTEL_STORAGE_DRIVER ?? "").trim().toLowerCase(),
  /** An explicit opt-in for a self-hosted server that has its own volume. */
  allowLocalStorage: boolEnv("LINTEL_ALLOW_LOCAL_STORAGE", false),
  isTest: process.env.NODE_ENV === "test" || process.env.LINTEL_TEST === "1",
  /**
   * PostgreSQL is now optional for the app process itself. When the operator
   * provides an explicit admin connection, Lintel can still provision roles and
   * instance databases against it. Otherwise it starts with PostgreSQL reported
   * as unavailable and lets the admin surface describe the gap.
   */
  pgAdminUser: process.env.LINTEL_PG_ADMIN_USER ?? "",
  pgAdminHost: process.env.LINTEL_PG_ADMIN_HOST ?? "",
  pgAdminPort: process.env.LINTEL_PG_ADMIN_PORT ?? "",
  pgAdminPassword: process.env.LINTEL_PG_ADMIN_PASSWORD ?? "",
  pgAdminDb: process.env.LINTEL_PG_ADMIN_DB ?? "",
  /**
   * The chat assistant calls any OpenAI-compatible /chat/completions endpoint.
   * Lintel targets Coarena's free Model API by default; the model id was chosen
   * after live tool-calling tests. Only the model, base URL and key are
   * configurable — there is deliberately no provider SDK, and the key never
   * leaves the server.
   */
  aiBaseUrl: aiBaseUrl || "https://coarena.ai/api/v1",
  aiApiKey: process.env.LINTEL_AI_API_KEY ?? "",
  /** Primary model. On Coarena this is always one of the free models. */
  aiModel: resolvedAiModels.primary,
  /** Ordered free fallback models tried when the primary fails or is rate limited. */
  aiFallbackModels: resolvedAiModels.fallbacks,
  /** Full ordered model chain at startup. Re-resolved from the fields above on each call. */
  aiModelCandidates: resolvedAiModels.candidates,
  /** Configured paid or retired models that were refused on Coarena. */
  aiIgnoredModels: resolvedAiModels.ignored,
  aiModelWarnings: resolvedAiModels.warnings,
  /** Stream model text as it arrives when the provider supports it. */
  aiStream: boolEnv("LINTEL_AI_STREAM", true),
  aiMaxToolRounds: intEnv("LINTEL_AI_TOOL_ROUNDS", 6),
  /** Timeout for one model attempt before moving to the next free model. */
  aiAttemptTimeoutMs: intEnv("LINTEL_AI_ATTEMPT_TIMEOUT_MS", 60_000),
  /** Overall assistant request timeout budget shown in the UI. */
  aiRequestTimeoutMs: intEnv("LINTEL_AI_TIMEOUT_MS", 120_000),
  /** Hard per-account budget: every user gets this many assistant messages a day. */
  aiDailyMessages: intEnv("LINTEL_AI_DAILY_MESSAGES", 5),
  /** Used when an account has not chosen a timezone yet. */
  defaultTimezone: process.env.LINTEL_DEFAULT_TIMEZONE ?? "UTC",
  /** Attachment handling for chat: full files are stored, not clipped into the prompt. */
  aiMaxAttachments: intEnv("LINTEL_AI_MAX_ATTACHMENTS", 4),
  aiMaxAttachmentBytes: intEnv("LINTEL_AI_MAX_ATTACHMENT_KB", 2 * 1024) * 1024,
  aiFeedbackUrl: process.env.LINTEL_AI_FEEDBACK_URL ?? "https://coarena.ai/api/v1/feedback",
};

if (!config.defaultTabbycatVersion) {
  config.defaultTabbycatVersion = config.tabbycatVersions[0]!;
}

if (config.tabbycatVersions.length === 0) {
  throw new Error("LINTEL_TABBYCAT_VERSIONS must list at least one Tabbycat release tag.");
}
if (config.portRangeEnd < config.portRangeStart) {
  throw new Error(
    `LINTEL_PORT_RANGE_END (${config.portRangeEnd}) must not be lower than LINTEL_PORT_RANGE_START (${config.portRangeStart}).`,
  );
}
if (config.jobConcurrency < 1) {
  throw new Error("LINTEL_JOB_CONCURRENCY must be at least 1.");
}
if (config.maxInstances < 1) {
  throw new Error("LINTEL_MAX_INSTANCES must be at least 1.");
}
if (config.backupRetention < 1) {
  throw new Error("LINTEL_BACKUP_RETENTION must be at least 1.");
}
if (config.storageDriver && !["local", "s3"].includes(config.storageDriver)) {
  throw new Error(`LINTEL_STORAGE_DRIVER must be "local" or "s3", got ${JSON.stringify(config.storageDriver)}.`);
}
if (config.tournamentDomain !== "" && !/^[a-z0-9.-]+$/.test(config.tournamentDomain)) {
  throw new Error(
    `LINTEL_TOURNAMENT_DOMAIN must be a hostname such as lintel.example.com, got ${JSON.stringify(config.tournamentDomain)}.`,
  );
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
