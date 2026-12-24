import { createHash } from "node:crypto";
import { getDb, json, now, parseJson, transaction } from "../db";
import { newId } from "../lib/ids";
import { AppError } from "../lib/errors";
import { createLogger } from "../lib/logger";
import { config } from "../config";
import { storeChatAttachment } from "./attachments";
import { runAssistantTurn, type AttachmentNote, type UiMessage } from "./turn";
import { AiCanceledError } from "./agent";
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
  status: "queued" | "running" | "succeeded" | "failed" | "canceled";
  request: string;
  partial: string | null;
  result: string | null;
  error: string | null;
  error_kind: string | null;
  progress: string;
  steps: string;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  heartbeat_at: number | null;
  viewed_at: number | null;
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

async function row(id: string): Promise<AiOperationRow | null> {
  return getDb().get<AiOperationRow>("SELECT * FROM ai_operations WHERE id = ?", id);
}

export async function findOperationByKey(userId: string, requestKey: string): Promise<AiOperationRow | null> {
  return getDb().get<AiOperationRow>(
    "SELECT * FROM ai_operations WHERE user_id = ? AND request_key = ?",
    userId,
    requestKey,
  );
}

export async function getOperation(userId: string, id: string): Promise<AiOperationRow | null> {
  return getDb().get<AiOperationRow>("SELECT * FROM ai_operations WHERE id = ? AND user_id = ?", id, userId);
}

export async function listOperations(
  userId: string,
  conversationId: string,
  limit = 20,
): Promise<AiOperationRow[]> {
  return getDb().all<AiOperationRow>(
    "SELECT * FROM ai_operations WHERE user_id = ? AND conversation_id = ? ORDER BY created_at DESC LIMIT ?",
    userId,
    conversationId,
    limit,
  );
}

/**
 * Insert the operation. Returns `created: false` when the same person already
 * sent this exact message, so the caller can return the stored operation.
 */
export async function beginOperation(
  input: BeginOperationInput,
): Promise<{ operation: AiOperationRow; created: boolean }> {
  const id = newId("aio");
  const ts = now();
  const request = json({
    messages: input.messages,
    attachments: input.attachments,
  } satisfies OperationRequest);
  const inserted = await getDb().get<AiOperationRow>(
    `INSERT INTO ai_operations
      (id, user_id, request_key, conversation_id, instance_id, status, request, result, error, error_kind,
       progress, steps, created_at, started_at, finished_at, heartbeat_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'queued', ?, NULL, NULL, NULL, '[]', '[]', ?, NULL, NULL, NULL, ?)
     ON CONFLICT(user_id, request_key) DO NOTHING
     RETURNING *`,
    id,
    input.userId,
    input.requestKey,
    input.conversationId,
    input.instanceId,
    request,
    ts,
    ts,
  );
  if (!inserted) {
    const existing = await findOperationByKey(input.userId, input.requestKey);
    if (!existing) throw new AppError("internal", "The assistant operation could not be recorded.");
    return { operation: existing, created: false };
  }
  return { operation: inserted, created: true };
}

export function addProgress(operationId: string, label: string): Promise<void> {
  return (async () => {
    const current = await row(operationId);
    if (!current) return;
    const list = parseJson<{ label: string; at: number }[]>(current.progress, []);
    list.push({ label, at: now() });
    await getDb().run(
      "UPDATE ai_operations SET progress = ?, updated_at = ?, heartbeat_at = ? WHERE id = ?",
      json(list.slice(-50)),
      now(),
      now(),
      operationId,
    );
  })().catch(() => undefined);
}

async function finish(
  operationId: string,
  patch: {
    status: "succeeded" | "failed" | "canceled";
    result?: unknown;
    error?: string | null;
    errorKind?: AiErrorKind | null;
    steps?: AiOperationStep[];
  },
): Promise<void> {
  await getDb().run(
    `UPDATE ai_operations SET status = ?, result = ?, error = ?, error_kind = ?, steps = ?, partial = NULL, finished_at = ?, updated_at = ?, heartbeat_at = ?
     WHERE id = ?`,
    patch.status,
    patch.result === undefined ? null : json(patch.result),
    patch.error ?? null,
    patch.errorKind ?? null,
    json(patch.steps ?? []),
    now(),
    now(),
    now(),
    operationId,
  );
}

/** Store streamed answer text while a turn is running. */
async function updatePartial(operationId: string, text: string): Promise<void> {
  await getDb()
    .run(
      "UPDATE ai_operations SET partial = ?, updated_at = ? WHERE id = ? AND status = 'running'",
      text.slice(0, 12_000),
      now(),
      operationId,
    )
    .catch(() => undefined);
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
 * second time. An advisory lock covers the whole check-run-record sequence, so
 * two processes cannot run the same call at once either.
 */
export async function executeToolOnce(
  operationId: string,
  tool: string,
  rawArgs: string,
  run: () => Promise<string>,
): Promise<string> {
  const callKey = createHash("sha256").update(`${tool}\n${rawArgs}`).digest("hex");
  const lockKey = Number.parseInt(callKey.slice(0, 12), 16) | 0;
  // A failed tool call must stay recorded so a retried turn replays the same
  // failure instead of running the action again. Throwing inside the
  // transaction would roll the record back, so the error is held and thrown
  // after the transaction commits.
  let toolFailure: Error | null = null;
  const output = await transaction(async (tx) => {
    await tx.run("SELECT pg_advisory_xact_lock(?, ?)", 0x1a17e1, lockKey);
    const prior = await tx.get<{ ok: number; output: string }>(
      "SELECT ok, output FROM ai_operation_calls WHERE operation_id = ? AND call_key = ?",
      operationId,
      callKey,
    );
    if (prior) {
      if (Number(prior.ok) === 0) throw new Error(prior.output);
      return prior.output;
    }
    try {
      const output = await run();
      await tx.run(
        "INSERT INTO ai_operation_calls (operation_id, call_key, tool, ok, output, created_at) VALUES (?, ?, ?, 1, ?, ?)",
        operationId,
        callKey,
        tool,
        output.slice(0, 60_000),
        now(),
      );
      return output;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await tx.run(
        "INSERT INTO ai_operation_calls (operation_id, call_key, tool, ok, output, created_at) VALUES (?, ?, ?, 0, ?, ?)",
        operationId,
        callKey,
        tool,
        message.slice(0, 4000),
        now(),
      );
      toolFailure = err instanceof Error ? err : new Error(message);
      return "";
    }
  });
  if (toolFailure) throw toolFailure;
  return output;
}

/**
 * Start the operation in the background. The returned promise is deliberately
 * not awaited by the HTTP handler: the client disconnects, the work continues.
 */
const activeControllers = new Map<string, AbortController>();

export function launchOperation(
  operation: AiOperationRow,
  user: { id: string; email: string },
  execute: (tool: string, rawArgs: string) => Promise<string>,
): void {
  const controller = new AbortController();
  activeControllers.set(operation.id, controller);
  void runOperation(operation, user, execute, controller.signal)
    .catch((err) => {
      log.error("operation runner crashed", {
        operationId: operation.id,
        message: err instanceof Error ? err.message : String(err),
      });
      void finish(operation.id, {
        status: "failed",
        error: "The assistant operation stopped unexpectedly.",
        errorKind: "backend_unavailable",
      });
    })
    .finally(() => {
      activeControllers.delete(operation.id);
    });
}

/**
 * Stop an operation: queued work is closed immediately, running work aborts
 * its provider request. Already finished work is returned unchanged.
 */
export async function cancelOperation(userId: string, id: string): Promise<AiOperationRow | null> {
  const operation = await getOperation(userId, id);
  if (!operation) return null;
  if (operation.status === "succeeded" || operation.status === "failed" || operation.status === "canceled") {
    return operation;
  }
  const controller = activeControllers.get(id);
  if (controller) {
    controller.abort();
    return getOperation(userId, id);
  }
  await finish(id, {
    status: "canceled",
    error: "Generation stopped.",
    errorKind: "canceled",
    steps: parseJson<AiOperationStep[]>(operation.steps, []),
  });
  return getOperation(userId, id);
}

async function runOperation(
  operation: AiOperationRow,
  user: { id: string; email: string },
  execute: (tool: string, rawArgs: string) => Promise<string>,
  signal: AbortSignal,
): Promise<void> {
  await getDb().run(
    "UPDATE ai_operations SET status = 'running', started_at = ?, heartbeat_at = ?, updated_at = ? WHERE id = ? AND status = 'queued'",
    now(),
    now(),
    now(),
    operation.id,
  );
  const heartbeat = setInterval(() => {
    void getDb()
      .run("UPDATE ai_operations SET heartbeat_at = ?, updated_at = ? WHERE id = ?", now(), now(), operation.id)
      .catch(() => undefined);
  }, 10_000);
  heartbeat.unref?.();

  const request = parseJson<OperationRequest>(operation.request, { messages: [], attachments: [] });
  const steps: AiOperationStep[] = [];
  addProgress(operation.id, "Reading your message");
  let partialText = "";
  let partialTimer: ReturnType<typeof setTimeout> | null = null;
  let lastPartialWrite = 0;
  const flushPartial = (text: string, force = false) => {
    partialText = text;
    const write = () => {
      lastPartialWrite = Date.now();
      void updatePartial(operation.id, partialText);
    };
    if (force || Date.now() - lastPartialWrite >= 300) {
      write();
      return;
    }
    if (!partialTimer) {
      partialTimer = setTimeout(() => {
        partialTimer = null;
        write();
      }, 300);
      partialTimer.unref?.();
    }
  };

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

    const result = await runAssistantTurn(
      user,
      request.messages,
      notes,
      {
        onProgress: (label) => addProgress(operation.id, label),
        onPartial: (text) => flushPartial(text),
        executeTool: async (tool, rawArgs) => {
          const output = await execute(tool, rawArgs);
          return output;
        },
        onStep: (step) => {
          steps.push(step);
          void getDb()
            .run("UPDATE ai_operations SET steps = ?, updated_at = ? WHERE id = ?", json(steps), now(), operation.id)
            .catch(() => undefined);
        },
      },
      { instanceId: operation.instance_id, signal },
    );
    if (result.requestId) await recordAiReply(user.id, result.requestId, result.model);
    await finish(operation.id, {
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
    const { notifyAiOperationComplete } = await import("../notifications/hooks");
    await notifyAiOperationComplete({
      id: operation.id,
      user_id: operation.user_id,
      conversation_id: operation.conversation_id,
      instance_id: operation.instance_id,
      status: "succeeded",
    });
  } catch (err) {
    const canceled = signal.aborted || err instanceof AiCanceledError || (err instanceof Error && err.name === "AiCanceledError");
    if (canceled) {
      await finish(operation.id, {
        status: "canceled",
        error: "Generation stopped.",
        errorKind: "canceled",
        steps,
      });
      // Stopping before any change gives the message back; completed steps stay charged.
      if (steps.length === 0) await refundAiMessage(user.id);
      addProgress(operation.id, "Stopped by you");
      log.info("operation canceled", { operationId: operation.id, steps: steps.length });
      return;
    }
    const classified = classifyError(err);
    await finish(operation.id, {
      status: "failed",
      error: classified.message,
      errorKind: classified.kind,
      steps,
    });
    // A provider outage produced no answer and no change, so give the message
    // back instead of spending the person's budget on nothing.
    if (classified.kind === "provider" && steps.length === 0) await refundAiMessage(user.id);
    addProgress(operation.id, "Stopped");
    log.warn("operation failed", {
      operationId: operation.id,
      kind: classified.kind,
      message: classified.message.slice(0, 300),
    });
    const { notifyAiOperationComplete } = await import("../notifications/hooks");
    await notifyAiOperationComplete({
      id: operation.id,
      user_id: operation.user_id,
      conversation_id: operation.conversation_id,
      instance_id: operation.instance_id,
      status: "failed",
    });
  } finally {
    if (partialTimer) clearTimeout(partialTimer);
    clearInterval(heartbeat);
  }
}

/**
 * Operations cannot resume mid-turn after a server restart: the model call and
 * its local state are gone. They are closed out with the truth, including the
 * steps that already ran. A tournament creation started by a tool continues in
 * the job queue on its own, so the user is told to check the tournament page.
 */
export async function recoverInterruptedOperations(): Promise<{ recovered: number }> {
  const stuck = await getDb().all<AiOperationRow>(
    "SELECT * FROM ai_operations WHERE status IN ('queued','running')",
  );
  for (const operation of stuck) {
    const steps = parseJson<AiOperationStep[]>(operation.steps, []);
    const done = steps
      .filter((s) => s.ok)
      .map((s) => s.summary)
      .join(", ");
    await finish(operation.id, {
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
    partial: operation.partial ?? "",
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
