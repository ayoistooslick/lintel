import { getDb, json, now } from "../db";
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

export function recordAudit(input: AuditInput): void {
  getDb()
    .query(
      `INSERT INTO audit_events (ts, actor_id, actor_email, action, target_type, target_id, ip, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      now(),
      input.actorId,
      input.actorEmail ?? "",
      input.action,
      input.targetType ?? "",
      input.targetId ?? "",
      input.ip ?? "",
      json(redact(input.meta ?? {})),
    );
}
