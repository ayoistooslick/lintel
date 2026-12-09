import { createHash } from "node:crypto";
import { getDb, json, now, parseJson } from "../db";
import { newId } from "../lib/ids";
import { AppError } from "../lib/errors";
import { createLogger } from "../lib/logger";
import { config } from "../config";
import { storeChatAttachment } from "./attachments";
import { runAssistantTurn, type AttachmentNote, type UiMessage } from "./turn";
import { recordAiReply, refundAiMessage } from "./usage";
import type { AiErrorKind, AiOperationDto, AiOperationStep } from "../../shared/types";

const log = createLogger("ai-operations");

/**
 * Long-running assistant work is an operation, not an HTTP request.
 *
 * A phone that turns its screen off, a proxy that closes the socket, or a
 * platform restart must not lose or repeat the work. The operation row is
 * written before any model call, runs outside the request, and is polled by
 * id. The client sends a stable `requestKey`, so sending the same message
 * again returns the existing operation instead of starting a second one.
 */

export interface AiOperationRow {
  id: string;
  user_id: string;
  request_key: string;
  conversation_id: string;
  instance_id: string | null;
  status: "queued" | "running" | "succeeded" | "failed";
  request: string;
  result: string | null;
  error: string | null;
  error_kind: string | null;
  progress: string;
  steps: string;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  heartbeat_at: number | null;
  updated_at: number;
}

interface OperationRequest {
  messages: UiMessage[];
  /**
   * Attachments are stored and validated in the request, before the operation
   * is accepted, so an unreadable file is refused at once and never spends a
   * message. Older rows can still hold raw text, which is stored here.
   */
  attachments: AttachmentNote[] | { filename: string; size?: number; text: string }[];
}

export interface BeginOperationInput {
  userId: string;
  requestKey: string;
  conversationId: string;
  instanceId: string | null;
  messages: UiMessage[];
  attachments: AttachmentNote[];
}

function row(id: string): AiOperationRow | null {
  return (getDb().query("SELECT * FROM ai_operations WHERE id = ?").get(id) as AiOperationRow | undefined) ?? null;
}

export function findOperationByKey(userId: string, requestKey: string): AiOperationRow | null {
  return (
    (getDb()
      .query("SELECT * FROM ai_operations WHERE user_id = ? AND request_key = ?")
      .get(userId, requestKey) as AiOperationRow | undefined) ?? null
  );
}

export function getOperation(userId: string, id: string): AiOperationRow | null {
  return (
    (getDb()
      .query("SELECT * FROM ai_operations WHERE id = ? AND user_id = ?")
      .get(id, userId) as AiOperationRow | undefined) ?? null
  );
}

export function listOperations(userId: string, conversationId: string, limit = 20): AiOperationRow[] {
  return getDb()
    .query(
      "SELECT * FROM ai_operations WHERE user_id = ? AND conversation_id = ? ORDER BY created_at DESC LIMIT ?",
    )
    .all(userId, conversationId, limit) as AiOperationRow[];
}

/**
 * Insert the operation. Returns `created: false` when the same person already
 * sent this exact message, so the caller can return the stored operation.
 */
export function beginOperation(input: BeginOperationInput): { operation: AiOperationRow; created: boolean } {
  const id = newId("aio");
  const ts = now();
  const request = json({
    messages: input.messages,
    attachments: input.attachments,
  } satisfies OperationRequest);
  const inserted = getDb()
    .query(
      `INSERT INTO ai_operations
        (id, user_id, request_key, conversation_id, instance_id, status, request, result, error, error_kind,
         progress, steps, created_at, started_at, finished_at, heartbeat_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'queued', ?, NULL, NULL, NULL, '[]', '[]', ?, NULL, NULL, NULL, ?)
       ON CONFLICT(user_id, request_key) DO NOTHING`,
    )
    .run(id, input.userId, input.requestKey, input.conversationId, input.instanceId, request, ts, ts);
  if (inserted.changes === 0) {
    const existing = findOperationByKey(input.userId, input.requestKey);
    if (!existing) throw new AppError("internal", "The assistant operation could not be recorded.");
    return { operation: existing, created: false };
  }
  return { operation: row(id)!, created: true };
}

export function addProgress(operationId: string, label: string): void {
  const current = row(operationId);
  if (!current) return;
  const list = parseJson<{ label: string; at: number }[]>(current.progress, []);
  list.push({ label, at: now() });
  getDb()
    .query("UPDATE ai_operations SET progress = ?, updated_at = ?, heartbeat_at = ? WHERE id = ?")
    .run(json(list.slice(-50)), now(), now(), operationId);
}

function finish(
  operationId: string,
  patch: {
    status: "succeeded" | "failed";
    result?: unknown;
    error?: string | null;
    errorKind?: AiErrorKind | null;
    steps?: AiOperationStep[];
  },
): void {
  getDb()
    .query(
      `UPDATE ai_operations SET status = ?, result = ?, error = ?, error_kind = ?, steps = ?, finished_at = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      patch.status,
      patch.result === undefined ? null : json(patch.result),
      patch.error ?? null,
      patch.errorKind ?? null,
      json(patch.steps ?? []),
      now(),
      now(),
      operationId,
    );
}

/** Classify a failure so the page can say what actually went wrong. */
export function classifyError(err: unknown): { kind: AiErrorKind; message: string } {
  if (err instanceof AppError) {
    const message = err.message;
    if (err.code === "service_unavailable") {
      return { kind: /took too long/i.test(message) ? "timeout" : "provider", message };
    }
    if (err.code === "internal") {
      return { kind: "backend_unavailable", message };
    }
    return { kind: "tool", message };
  }
  if (err instanceof Error) {
    if (err.name === "AbortError" || err.name === "TimeoutError") {
      return { kind: "timeout", message: "The AI provider took too long to reply." };
    }
    if (/fetch failed|ECONNREFUSED|ENOTFOUND|network/i.test(err.message)) {
      return { kind: "backend_unavailable", message: "Lintel's server could not reach the AI provider." };
    }
    return { kind: "tool", message: err.message };
  }
  return { kind: "tool", message: String(err) };
}

/**
 * Run one tool call with a recorded result.
 *
 * The call is keyed by the operation and the exact arguments. If the model
 * repeats a call — because a turn was retried after a dropped connection, for
 * example — the stored output is returned and the action is not performed a
 * second time. That is what makes "create a tournament for Ottawa WSDC" safe
 * to send again.
 */
export async function executeToolOnce(
  operationId: string,
  tool: string,
  rawArgs: string,
  run: () => Promise<string>,
): Promise<string> {
  const callKey = createHash("sha256").update(`${tool}\n${rawArgs}`).digest("hex");
  const prior = getDb()
    .query("SELECT ok, output FROM ai_operation_calls WHERE operation_id = ? AND call_key = ?")
    .get(operationId, callKey) as { ok: number; output: string } | undefined;
  if (prior) {
    if (prior.ok === 0) throw new Error(prior.output);
    return prior.output;
  }
  try {
    const output = await run();
    getDb()
      .query(
        "INSERT INTO ai_operation_calls (operation_id, call_key, tool, ok, output, created_at) VALUES (?, ?, ?, 1, ?, ?)",
      )
      .run(operationId, callKey, tool, output.slice(0, 60_000), now());
    return output;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    getDb()
      .query(
        "INSERT INTO ai_operation_calls (operation_id, call_key, tool, ok, output, created_at) VALUES (?, ?, ?, 0, ?, ?)",
      )
      .run(operationId, callKey, tool, message.slice(0, 4000), now());
    throw err;
  }
}

/**
 * Start the operation in the background. The returned promise is deliberately
 * not awaited by the HTTP handler: the client disconnects, the work continues.
 */
export function launchOperation(
  operation: AiOperationRow,
  user: { id: string; email: string },
  execute: (tool: string, rawArgs: string) => Promise<string>,
): void {
  void runOperation(operation, user, execute).catch((err) => {
    log.error("operation runner crashed", {
      operationId: operation.id,
      message: err instanceof Error ? err.message : String(err),
    });
    finish(operation.id, { status: "failed", error: "The assistant operation stopped unexpectedly.", errorKind: "backend_unavailable" });
  });
}

async function runOperation(
  operation: AiOperationRow,
  user: { id: string; email: string },
  execute: (tool: string, rawArgs: string) => Promise<string>,
): Promise<void> {
  getDb()
    .query("UPDATE ai_operations SET status = 'running', started_at = ?, heartbeat_at = ?, updated_at = ? WHERE id = ? AND status = 'queued'")
    .run(now(), now(), now(), operation.id);
  const heartbeat = setInterval(() => {
    getDb().query("UPDATE ai_operations SET heartbeat_at = ?, updated_at = ? WHERE id = ?").run(now(), now(), operation.id);
  }, 10_000);
  heartbeat.unref?.();

  const request = parseJson<OperationRequest>(operation.request, { messages: [], attachments: [] });
  const steps: AiOperationStep[] = [];
  addProgress(operation.id, "Reading your message");

  try {
    const notes: AttachmentNote[] = [];
    for (const attachment of request.attachments) {
      if ("uploadId" in attachment) {
        notes.push(attachment);
        continue;
      }
      // Legacy rows: store the raw text now that the operation is running.
      if (!operation.instance_id) throw new Error("Choose a tournament before attaching tournament data.");
      addProgress(operation.id, `Storing ${attachment.filename}`);
      const stored = await storeChatAttachment({
        userId: user.id,
        instanceId: operation.instance_id,
        filename: attachment.filename,
        text: attachment.text,
      });
      notes.push({
        uploadId: stored.uploadId,
        filename: stored.filename,
        size: stored.sizeBytes,
        kind: stored.kind,
        rows: stored.rows,
        header: stored.header,
        issues: stored.issues,
        preview: stored.preview,
        duplicate: stored.duplicate,
        note: stored.note,
      });
    }

    const result = await runAssistantTurn(user, request.messages, notes, {
      onProgress: (label) => addProgress(operation.id, label),
      executeTool: async (tool, rawArgs) => {
        const output = await execute(tool, rawArgs);
        return output;
      },
      onStep: (step) => {
        steps.push(step);
        getDb().query("UPDATE ai_operations SET steps = ?, updated_at = ? WHERE id = ?").run(json(steps), now(), operation.id);
      },
    });
    if (result.requestId) recordAiReply(user.id, result.requestId, result.model);
    finish(operation.id, {
      status: "succeeded",
      result: {
        reply: result.reply,
        requestId: result.requestId || undefined,
        model: result.model,
        attachments: notes.map((note) => ({
          uploadId: note.uploadId,
          filename: note.filename,
          kind: note.kind,
          rows: note.rows,
          problems: note.issues.filter((i) => i.severity === "error").length,
          duplicate: note.duplicate,
        })),
      },
      steps,
    });
    addProgress(operation.id, "Done");
    log.info("operation succeeded", { operationId: operation.id, tools: steps.length });
  } catch (err) {
    const classified = classifyError(err);
    finish(operation.id, {
      status: "failed",
      error: classified.message,
      errorKind: classified.kind,
      steps,
    });
    // A provider outage produced no answer and no change, so give the message
    // back instead of spending the person's budget on nothing.
    if (classified.kind === "provider" && steps.length === 0) refundAiMessage(user.id);
    addProgress(operation.id, "Stopped");
    log.warn("operation failed", { operationId: operation.id, kind: classified.kind, message: classified.message.slice(0, 300) });
  } finally {
    clearInterval(heartbeat);
  }
}

/**
 * Operations cannot resume mid-turn after a server restart: the model call and
 * its local state are gone. They are closed out with the truth, including the
 * steps that already ran. A tournament creation started by a tool continues in
 * the job queue on its own, so the user is told to check the tournament page.
 */
export function recoverInterruptedOperations(): { recovered: number } {
  const stuck = getDb()
    .query("SELECT * FROM ai_operations WHERE status IN ('queued','running')")
    .all() as AiOperationRow[];
  for (const operation of stuck) {
    const steps = parseJson<AiOperationStep[]>(operation.steps, []);
    const done = steps.filter((s) => s.ok).map((s) => s.summary).join(", ");
    finish(operation.id, {
      status: "failed",
      error: done
        ? `Lintel restarted while this was running. These steps had already finished: ${done}. Check the tournament page to see the current state; sending the same message again will not repeat them.`
        : "Lintel restarted while this was running, before any change was made. Send the message again to retry.",
      errorKind: "server_restart",
      steps,
    });
  }
  return { recovered: stuck.length };
}

export function toOperationDto(operation: AiOperationRow): AiOperationDto {
  const result = parseJson<AiOperationDto["result"]>(operation.result, null);
  return {
    id: operation.id,
    conversationId: operation.conversation_id,
    instanceId: operation.instance_id,
    status: operation.status,
    progress: parseJson<{ label: string; at: number }[]>(operation.progress, []),
    steps: parseJson<AiOperationStep[]>(operation.steps, []),
    result,
    error: operation.error,
    errorKind: (operation.error_kind as AiErrorKind | null) ?? null,
    createdAt: operation.created_at,
    startedAt: operation.started_at,
    finishedAt: operation.finished_at,
    updatedAt: operation.updated_at,
  };
}

export const aiOperationLimits = {
  /** How long a client should keep polling before reporting a stall. */
  stallAfterMs: Math.max(config.aiRequestTimeoutMs * 2, 180_000),
};
