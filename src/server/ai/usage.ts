import { config } from "../config";
import { getDb, now } from "../db";

/**
 * Durable, per-account daily message budget for the assistant.
 *
 * The counter lives in Lintel's PostgreSQL database, keyed by the local
 * calendar day in the account's own timezone. The database is the source of
 * truth, so signing out, using another browser, or restarting the server does
 * not reset the budget. Reservation is a single atomic UPSERT, so two requests
 * arriving at the same time cannot both take the last message.
 */

export interface AiUsage {
  /** Messages allowed per local day. */
  limit: number;
  used: number;
  remaining: number;
  /** IANA timezone the day is measured in. */
  timezone: string;
  /** Local calendar day, YYYY-MM-DD. */
  day: string;
  /** Epoch milliseconds of the next local midnight. */
  resetAt: number;
  /** Human-readable reset time in the account's timezone. */
  resetLabel: string;
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const DEFAULT_TIMEZONE = config.defaultTimezone;

export function isValidTimezone(timezone: string): boolean {
  if (!timezone || timezone.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function zonedParts(at: number, timezone: string): ZonedParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(new Date(at));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  // Intl can report hour 24 for midnight in some engines; normalise it.
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour") % 24,
    minute: get("minute"),
    second: get("second"),
  };
}

/** Local calendar day key (YYYY-MM-DD) used by the durable counter. */
export function localDayKey(timezone: string, at: number = Date.now()): string {
  const p = zonedParts(at, timezone);
  return `${String(p.year).padStart(4, "0")}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/**
 * The next local midnight as an absolute instant.
 *
 * The estimate accounts for the current UTC offset; a minute-by-minute scan
 * around it corrects for daylight-saving changes, so the reset is genuinely
 * midnight in the account's timezone rather than UTC midnight.
 */
export function nextResetAt(timezone: string, at: number = Date.now()): number {
  const p = zonedParts(at, timezone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const offset = asUtc - Math.floor(at / 1000) * 1000;
  const candidate = Date.UTC(p.year, p.month - 1, p.day + 1, 0, 0, 0) - offset;
  const currentDay = localDayKey(timezone, at);
  const start = candidate - 3 * 60 * 60_000;
  const end = candidate + 3 * 60 * 60_000;
  for (let t = start; t <= end; t += 60_000) {
    if (t > at && localDayKey(timezone, t) !== currentDay) return t;
  }
  return candidate;
}

function formatReset(timezone: string, at: number): string {
  try {
    return new Intl.DateTimeFormat("en", {
      timeZone: timezone,
      hour: "numeric",
      minute: "2-digit",
      month: "short",
      day: "numeric",
    }).format(new Date(at));
  } catch {
    return new Date(at).toISOString();
  }
}

export async function userTimezone(userId: string): Promise<string> {
  const row = await getDb().get<{ timezone: string }>("SELECT timezone FROM users WHERE id = ?", userId);
  const stored = row?.timezone ?? "";
  return isValidTimezone(stored) ? stored : DEFAULT_TIMEZONE;
}

export async function setUserTimezone(userId: string, timezone: string): Promise<void> {
  await getDb().run("UPDATE users SET timezone = ?, updated_at = ? WHERE id = ?", timezone, now(), userId);
}

async function usedToday(userId: string, day: string): Promise<number> {
  const row = await getDb().get<{ used: number }>(
    "SELECT used FROM ai_usage WHERE user_id = ? AND local_day = ?",
    userId,
    day,
  );
  return row ? Number(row.used) : 0;
}

export async function getAiUsage(userId: string, at: number = Date.now()): Promise<AiUsage> {
  const timezone = await userTimezone(userId);
  const day = localDayKey(timezone, at);
  const used = await usedToday(userId, day);
  const limit = Math.max(1, config.aiDailyMessages);
  const resetAt = nextResetAt(timezone, at);
  return {
    limit,
    used,
    remaining: Math.max(0, limit - used),
    timezone,
    day,
    resetAt,
    resetLabel: formatReset(timezone, resetAt),
  };
}

export interface Reservation {
  allowed: boolean;
  usage: AiUsage;
}

/**
 * Take one message from today's budget. Atomic: the WHERE clause on the
 * UPSERT means only as many concurrent requests succeed as there are messages
 * left.
 */
export async function reserveAiMessage(userId: string, at: number = Date.now()): Promise<Reservation> {
  const timezone = await userTimezone(userId);
  const day = localDayKey(timezone, at);
  const limit = Math.max(1, config.aiDailyMessages);
  const changed = await getDb().run(
    `INSERT INTO ai_usage (user_id, local_day, used, updated_at)
     VALUES (?, ?, 1, ?)
     ON CONFLICT(user_id, local_day) DO UPDATE SET
       used = ai_usage.used + 1,
       updated_at = excluded.updated_at
     WHERE ai_usage.used < ?`,
    userId,
    day,
    now(),
    limit,
  );
  const allowed = changed === 1;
  return { allowed, usage: await getAiUsage(userId, at) };
}

/** Give a message back when the request failed before reaching the model. */
export async function refundAiMessage(userId: string, at: number = Date.now()): Promise<void> {
  const timezone = await userTimezone(userId);
  const day = localDayKey(timezone, at);
  await getDb().run(
    `UPDATE ai_usage SET used = GREATEST(0, used - 1), updated_at = ?
     WHERE user_id = ? AND local_day = ?`,
    now(),
    userId,
    day,
  );
}

/** Record a model reply so feedback can only be sent for this account's replies. */
export async function recordAiReply(userId: string, requestId: string, model: string): Promise<void> {
  if (!requestId) return;
  await getDb().run(
    `INSERT INTO ai_replies (request_id, user_id, model, rating, note, tags, created_at, updated_at)
     VALUES (?, ?, ?, NULL, '', '[]', ?, ?)
     ON CONFLICT(request_id) DO UPDATE SET model = excluded.model, updated_at = excluded.updated_at`,
    requestId,
    userId,
    model,
    now(),
    now(),
  );
}

export async function findAiReply(
  userId: string,
  requestId: string,
): Promise<{ requestId: string; model: string } | null> {
  const row = await getDb().get<{ request_id: string; model: string }>(
    "SELECT request_id, model FROM ai_replies WHERE request_id = ? AND user_id = ?",
    requestId,
    userId,
  );
  return row ? { requestId: row.request_id, model: row.model } : null;
}

export async function saveFeedback(input: {
  requestId: string;
  rating: "up" | "down" | null;
  note: string;
  tags: string[];
}): Promise<void> {
  await getDb().run(
    `UPDATE ai_replies SET rating = ?, note = ?, tags = ?, updated_at = ?
     WHERE request_id = ?`,
    input.rating,
    input.note,
    JSON.stringify(input.tags),
    now(),
    input.requestId,
  );
}

export const AI_FEEDBACK_TAGS = [
  "correct",
  "helpful",
  "wrong",
  "unhelpful",
  "refused",
  "too_slow",
  "bad_format",
  "incomplete",
  "off_topic",
] as const;
