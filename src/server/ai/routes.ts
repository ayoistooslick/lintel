import { z } from "zod";
import type { Hono } from "hono";
import {
  AppError,
  badRequest,
  forbidden,
  serviceUnavailable,
  validationFailed,
} from "../lib/errors";
import { currentUser } from "../lib/guards";
import { clientIp, type AppEnv } from "../http/app";
import { rateLimit } from "../lib/ratelimit";
import { recordAudit } from "../lib/audit";
import { getInstance, type InstanceRow } from "../instances/service";
import { config } from "../config";
import { getDb, now } from "../db";
import { createLogger } from "../lib/logger";
import { newId } from "../lib/ids";
import { aiConfigured } from "./agent";
import type { AttachmentNote, UiMessage } from "./turn";
import { executeTool } from "./tools";
import { storeChatAttachment } from "./attachments";
import { TournamentOperationError, readTournamentOverview } from "../tabbycat/operations";
import { buildTournamentRecommendations } from "./context";
import {
  beginOperation,
  cancelOperation,
  executeToolOnce,
  findOperationByKey,
  getOperation,
  launchOperation,
  listOperations,
  toOperationDto,
} from "./operations";
import {
  AI_FEEDBACK_TAGS,
  type AiUsage,
  findAiReply,
  getAiUsage,
  refundAiMessage,
  reserveAiMessage,
  saveFeedback,
} from "./usage";

const log = createLogger("ai-routes");

const messageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().max(8_000),
});

const attachmentSchema = z.object({
  filename: z.string().trim().min(1).max(200),
  size: z.number().int().min(0).optional(),
  text: z.string().max(config.aiMaxAttachmentBytes),
});

const bodySchema = z.object({
  instanceId: z.string().trim().min(1, "Choose a tournament for the conversation").optional(),
  messages: z.array(messageSchema).min(1).max(24),
  attachments: z.array(attachmentSchema).max(config.aiMaxAttachments).default([]),
  /**
   * Stable id for this message, chosen by the client. Sending the same value
   * again returns the existing operation, so a retry after a dropped
   * connection cannot create a second tournament.
   */
  requestId: z.string().trim().min(8).max(200).optional(),
  conversationId: z.string().trim().max(200).optional(),
});

const feedbackSchema = z.object({
  requestId: z.string().trim().min(1).max(200),
  rating: z.enum(["up", "down"]).nullable(),
  note: z.string().max(2_000).default(""),
  tags: z.array(z.enum(AI_FEEDBACK_TAGS)).max(6).default([]),
});

/**
 * Every request carries the tournament the conversation is bound to, and tools
 * only ever run against tournaments the signed-in person owns, so the assistant
 * cannot be pointed at someone else's tournament by a crafted id.
 */
async function assertInstanceAccess(instanceId: string | undefined, userId: string): Promise<InstanceRow | null> {
  if (!instanceId) return null;
  const instance = await getInstance(instanceId);
  if (!instance || instance.deleted_at) throw badRequest("That tournament does not exist.");
  if (instance.user_id !== userId) throw forbidden("That tournament belongs to another account.");
  return instance;
}

function usageNote(usage: AiUsage): string {
  if (usage.remaining === 0) {
    return `You have used all ${usage.limit} AI messages for today. They reset at midnight (${usage.resetLabel}).`;
  }
  return `You have ${usage.remaining} of ${usage.limit} AI messages remaining today.`;
}

export function registerAiRoutes(app: Hono<AppEnv>) {
  app.get("/api/ai/status", async (c) => {
    currentUser(c);
    const available = aiConfigured();
    const usage = await getAiUsage(currentUser(c).id);
    return c.json({
      available,
      model: config.aiModel,
      fallbackModels: config.aiFallbackModels,
      models: [config.aiModel, ...config.aiFallbackModels],
      streaming: config.aiStream,
      limits: {
        dailyMessages: usage.limit,
        maxAttachments: config.aiMaxAttachments,
        maxAttachmentBytes: config.aiMaxAttachmentBytes,
      },
      usage,
      note: available
        ? undefined
        : "Chat is not configured yet. An operator must set LINTEL_AI_BASE_URL, LINTEL_AI_MODEL and LINTEL_AI_API_KEY in the server environment (LINTEL_AI_API_KEY is not needed for a local model server).",
    });
  });

  app.get("/api/ai/usage", async (c) => {
    const user = currentUser(c);
    const usage = await getAiUsage(user.id);
    return c.json({ usage, messages: usageNote(usage) });
  });

  app.post("/api/ai/chat", async (c) => {
    const user = currentUser(c);

    // Per-account and per-network short-window limits sit on top of the daily
    // budget; neither is charged against the daily budget.
    const limit = rateLimit(`ai:${user.id}`, 12, 60_000);
    if (!limit.ok) {
      throw new AppError(
        "rate_limited",
        `You are sending messages too quickly. Try again in ${limit.retryAfterSeconds}s.`,
        { retryAfterSeconds: limit.retryAfterSeconds },
      );
    }
    const ipLimit = rateLimit(`ai-ip:${clientIp(c)}`, 30, 60_000);
    if (!ipLimit.ok) {
      throw new AppError("rate_limited", "Too many assistant requests from this network right now. Try again shortly.", {
        retryAfterSeconds: ipLimit.retryAfterSeconds,
      });
    }

    if (!aiConfigured()) {
      throw serviceUnavailable(
        "The AI assistant is not configured on this server yet. An operator must set LINTEL_AI_BASE_URL, LINTEL_AI_MODEL and LINTEL_AI_API_KEY in the server environment.",
      );
    }

    const body = await c.req.json().catch(() => {
      throw validationFailed("Send the request as JSON with a `messages` array.");
    });
    const parsed = bodySchema.safeParse(body);
    if (!parsed.success) {
      const details = parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
      const tooLarge = details.some((d) => d.path.startsWith("attachments") && /too_big|max/i.test(d.message));
      throw validationFailed(
        tooLarge
          ? `One of those files is too large to attach. Files can be up to ${Math.round(config.aiMaxAttachmentBytes / 1024)} KB each.`
          : "This message could not be understood",
        details,
      );
    }

    const { messages, attachments, instanceId, conversationId } = parsed.data;
    if (messages[messages.length - 1]!.role !== "user") {
      throw badRequest("The last message must be from you.");
    }
    const instance = await assertInstanceAccess(instanceId, user.id);
    if (attachments.length > 0 && !instance) {
      throw badRequest("Choose a tournament before attaching tournament data.");
    }

    // Store every attachment in full before the operation starts. A file is
    // never silently clipped: if it cannot be accepted, the person is told why
    // and no message is charged.
    const notes: AttachmentNote[] = [];
    for (const attachment of attachments) {
      const stored = await storeChatAttachment({
        userId: user.id,
        instanceId: instance!.id,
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

    const requestKey = parsed.data.requestId ?? newId("req");

    // Idempotency: the same message key returns the operation that already
    // exists. This is the server-side guard, not a frontend convention.
    const existing = await findOperationByKey(user.id, requestKey);
    if (existing) {
      return c.json({
        operation: toOperationDto(existing),
        deduplicated: true,
        usage: await getAiUsage(user.id),
      });
    }

    // Last gate before spending provider credit: the durable daily budget.
    const reservation = await reserveAiMessage(user.id);
    if (!reservation.allowed) {
      throw new AppError(
        "rate_limited",
        `You have used all ${reservation.usage.limit} AI messages for today. They reset at midnight (${reservation.usage.resetLabel}).`,
        { reason: "ai_daily_limit", usage: reservation.usage },
      );
    }

    const { operation, created } = await beginOperation({
      userId: user.id,
      requestKey,
      conversationId: conversationId ?? "default",
      instanceId: instance?.id ?? null,
      messages: messages as UiMessage[],
      attachments: notes,
    });
    if (!created) {
      await refundAiMessage(user.id);
      return c.json({
        operation: toOperationDto(operation),
        deduplicated: true,
        usage: await getAiUsage(user.id),
      });
    }

    // The turn runs in the background: closing the app, locking the phone or a
    // dropped connection no longer cancels the work.
    launchOperation(operation, { id: user.id, email: user.email }, (tool, rawArgs) =>
      executeToolOnce(operation.id, tool, rawArgs, () => executeTool(tool, rawArgs, user.id)),
    );

    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "ai.chat",
      targetType: "instance",
      targetId: instance?.id ?? "",
      ip: clientIp(c),
      meta: { operationId: operation.id, attachments: attachments.length },
    });

    const usage = await getAiUsage(user.id);
    return c.json(
      {
        operation: toOperationDto((await getOperation(user.id, operation.id))!),
        usage,
        usageNote: usageNote(usage),
      },
      202,
    );
  });

  /**
   * Current state of one operation. Polled by the page, including after a
   * reload, so an answer produced while the app was closed is still delivered.
   */
  app.get("/api/ai/operations/:id", async (c) => {
    const user = currentUser(c);
    const operation = await getOperation(user.id, c.req.param("id"));
    if (!operation) throw badRequest("That assistant operation does not exist for this account.");
    // Polling is presence: while the page is watching this operation, its
    // completion does not need an away-from-conversation notification.
    await getDb()
      .run("UPDATE ai_operations SET viewed_at = ? WHERE id = ?", now(), operation.id)
      .catch(() => undefined);
    return c.json({ operation: toOperationDto(operation), usage: await getAiUsage(user.id) });
  });

  /** Stop a queued or running assistant turn. Completed work is returned unchanged. */
  app.post("/api/ai/operations/:id/cancel", async (c) => {
    const user = currentUser(c);
    const operation = await cancelOperation(user.id, c.req.param("id"));
    if (!operation) throw badRequest("That assistant operation does not exist for this account.");
    return c.json({ operation: toOperationDto(operation), usage: await getAiUsage(user.id) });
  });

  /**
   * Real tournament context and proactive recommendations for the selected
   * tournament. Everything shown comes from its current Tabbycat database.
   */
  app.get("/api/ai/context", async (c) => {
    const user = currentUser(c);
    const instanceId = (c.req.query("instanceId") ?? "").trim();
    if (!instanceId) return c.json({ instance: null, overview: null, recommendations: [] });
    const instance = await assertInstanceAccess(instanceId, user.id);
    if (!instance) throw badRequest("Choose a tournament first.");
    const base = {
      id: instance.id,
      name: instance.name,
      slug: instance.slug,
      status: instance.status,
      url: `${config.baseUrl}/t/${instance.slug}/`,
    };
    if (!["running", "stopped", "failed", "error"].includes(instance.status)) {
      return c.json({ instance: base, overview: null, recommendations: [] });
    }
    try {
      const overview = await readTournamentOverview(instance);
      return c.json({
        instance: base,
        overview,
        recommendations: buildTournamentRecommendations(overview),
      });
    } catch (err) {
      const message =
        err instanceof TournamentOperationError
          ? err.message
          : "Lintel could not read this tournament's current state.";
      return c.json({ instance: base, overview: null, recommendations: [], error: message });
    }
  });

  /** Operation history for one conversation, used to recover missed results. */
  app.get("/api/ai/operations", async (c) => {
    const user = currentUser(c);
    const conversationId = (c.req.query("conversationId") ?? "default").slice(0, 200);
    const limit = Math.min(50, Math.max(1, Number.parseInt(c.req.query("limit") ?? "20", 10) || 20));
    return c.json({
      operations: (await listOperations(user.id, conversationId, limit)).map(toOperationDto),
      usage: await getAiUsage(user.id),
    });
  });

  app.post("/api/ai/feedback", async (c) => {
    const user = currentUser(c);
    const body = await c.req.json().catch(() => null);
    const parsed = feedbackSchema.safeParse(body);
    if (!parsed.success) {
      throw validationFailed(
        "That feedback could not be read.",
        parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      );
    }
    const { requestId, rating, note, tags } = parsed.data;
    const reply = await findAiReply(user.id, requestId);
    if (!reply) {
      throw forbidden("That reply is not one of yours, so it cannot be rated.");
    }
    await saveFeedback({ requestId, rating, note, tags });

    let forwarded = false;
    let forwardMessage: string | undefined;
    if (aiConfigured() && config.aiFeedbackUrl) {
      try {
        const res = await fetch(config.aiFeedbackUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(config.aiApiKey ? { authorization: `Bearer ${config.aiApiKey}` } : {}),
          },
          // Only the provider's own reply id, the rating and the optional tags
          // or note leave Lintel. No tournament data, email or account id is sent.
          body: JSON.stringify({
            request_id: requestId,
            rating,
            tags,
            note: note.trim() === "" ? undefined : note.trim(),
          }),
          signal: AbortSignal.timeout(10_000),
        });
        forwarded = res.ok;
        if (!res.ok) forwardMessage = `The AI provider did not accept the feedback (HTTP ${res.status}). It was saved in Lintel.`;
      } catch (err) {
        forwardMessage = "Lintel could not reach the AI provider to send the rating. It was saved in Lintel.";
        log.warn("feedback forward failed", {
          requestId,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    } else {
      forwardMessage = "The rating was saved in Lintel. The AI provider is not configured, so nothing was sent to it.";
    }

    return c.json({ ok: true, saved: true, forwarded, message: forwardMessage });
  });
}
