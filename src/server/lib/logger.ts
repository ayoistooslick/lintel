const SECRET_KEY_PATTERNS = [
  /password/i,
  /secret/i,
  /token/i,
  /key/i,
  /authorization/i,
  /cookie/i,
  /credential/i,
];

// Credential literals embedded inside otherwise ordinary strings, e.g. a
// `CREATE ROLE ... PASSWORD '...'` statement passed as a subprocess argument.
// Key-based redaction cannot catch these because the secret is a value inside
// an array of strings, not a key.
function redactString(value: string): string {
  const quoted = value.replace(
    /(PASSWORD\s+)(['"])([^'"]+)\2/gi,
    (_m, head: string, quote: string) => `${head}${quote}[redacted]${quote}`,
  );
  const assigned = quoted
    .replace(/(PGPASSWORD\s*=\s*)([^\s"']+)/gi, (_m, head: string) => `${head}[redacted]`)
    .replace(/(--password[=\s]+)([^\s"']+)/gi, (_m, head: string) => `${head}[redacted]`);
  return assigned;
}

/** Redact values that look sensitive before they reach logs. */
export function redact(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map((v) => redact(v));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_PATTERNS.some((p) => p.test(k))) {
        out[k] = "[redacted]";
      } else {
        out[k] = redact(v);
      }
    }
    return out;
  }
  return String(value);
}

type Level = "debug" | "info" | "warn" | "error";

const LEVEL_RANK: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function minimumLevel(): number {
  const configured = (process.env.LINTEL_LOG_LEVEL ?? "info").trim().toLowerCase();
  if (configured === "debug" || configured === "info" || configured === "warn" || configured === "error") {
    return LEVEL_RANK[configured];
  }
  return LEVEL_RANK.info;
}

function emit(level: Level, scope: string, message: string, meta?: Record<string, unknown>) {
  if (LEVEL_RANK[level] < minimumLevel()) return;
  const line = {
    ts: new Date().toISOString(),
    level,
    scope,
    message,
    ...(meta ? { meta: redact(meta) } : {}),
  };
  const text = JSON.stringify(line);
  if (level === "error") console.error(text);
  else if (level === "warn") console.warn(text);
  else console.log(text);
}

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export function createLogger(scope: string): Logger {
  return {
    debug: (m, meta) => emit("debug", scope, m, meta),
    info: (m, meta) => emit("info", scope, m, meta),
    warn: (m, meta) => emit("warn", scope, m, meta),
    error: (m, meta) => emit("error", scope, m, meta),
  };
}
