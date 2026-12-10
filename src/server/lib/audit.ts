import { getDb, json, now } from "../db";
import { createLogger } from "./logger";
import { redact } from "./logger";

export interface AuditInput {
  actorId: string | null;
  actorEmail?: string;
  action: string;
  targetType?: string;
  targetId?: string;
  ip?: string;
  meta?: Record<string, unknown>;
}

const log = createLogger("audit");

/**
 * Write one audit event to PostgreSQL.
 *
 * The write is intentionally fire-and-forget: an audit row must never make the
 * action it describes fail, and callers are not made to wait. A failure is
 * logged, not swallowed silently, and never falls back to a local file.
 */
export function recordAudit(input: AuditInput): void {
  void getDb()
    .run(
      `INSERT INTO audit_events (ts, actor_id, actor_email, action, target_type, target_id, ip, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      now(),
      input.actorId,
      input.actorEmail ?? "",
      input.action,
      input.targetType ?? "",
      input.targetId ?? "",
      input.ip ?? "",
      json(redact(input.meta ?? {})),
    )
    .catch((err) => {
      log.warn("could not record an audit event", {
        action: input.action,
        message: err instanceof Error ? err.message : String(err),
      });
    });
}
