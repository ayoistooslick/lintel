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
import { createLogger } from "../lib/logger";
import { aiConfigured } from "./agent";
import { runAssistantTurn, type AttachmentNote, type UiMessage } from "./turn";
import { storeChatAttachment } from "./attachments";
import {
  AI_FEEDBACK_TAGS,
  findAiReply,
  getAiUsage,
  recordAiReply,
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
function assertInstanceAccess(instanceId: string | undefined, userId: string): InstanceRow | null {
  if (!instanceId) return null;
  const instance = getInstance(instanceId);
  if (!instance || instance.deleted_at) throw badRequest("That tournament does not exist.");
  if (instance.user_id !== userId) throw forbidden("That tournament belongs to another account.");
  return instance;
}

function usageNote(usage: ReturnType<typeof getAiUsage>): string {
  if (usage.remaining === 0) {
    return `You have used all ${usage.limit} AI messages for today. They reset at midnight (${usage.resetLabel}).`;
  }
  return `You have ${usage.remaining} of ${usage.limit} AI messages remaining today.`;
}

export function registerAiRoutes(app: Hono<AppEnv>) {
  app.get("/api/ai/status", (c) => {
    currentUser(c);
    const available = aiConfigured();
    const usage = getAiUsage(currentUser(c).id);
    return c.json({
      available,
      model: config.aiModel,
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

  app.get("/api/ai/usage", (c) => {
    const user = currentUser(c);
    return c.json({ usage: getAiUsage(user.id), messages: usageNote(getAiUsage(user.id)) });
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

    const { messages, attachments, instanceId } = parsed.data;
    if (messages[messages.length - 1]!.role !== "user") {
      throw badRequest("The last message must be from you.");
    }
    const instance = assertInstanceAccess(instanceId, user.id);

    // Store every attachment in full before the model runs. A file is never
    // silently clipped: if it cannot be accepted, the person is told why and
    // no message is charged.
    const notes: AttachmentNote[] = [];
    if (attachments.length > 0) {
      if (!instance) throw badRequest("Choose a tournament before attaching tournament data.");
      for (const attachment of attachments) {
        const stored = await storeChatAttachment({
          userId: user.id,
          instanceId: instance.id,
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
    }

    // Last gate before spending provider credit: the durable daily budget.
    const reservation = reserveAiMessage(user.id);
    if (!reservation.allowed) {
      throw new AppError(
        "rate_limited",
        `You have used all ${reservation.usage.limit} AI messages for today. They reset at midnight (${reservation.usage.resetLabel}).`,
        { reason: "ai_daily_limit", usage: reservation.usage },
      );
    }

    try {
      const result = await runAssistantTurn(
        { id: user.id, email: user.email },
        messages as UiMessage[],
        notes,
      );
      if (result.requestId) recordAiReply(user.id, result.requestId, result.model);

      recordAudit({
        actorId: user.id,
        actorEmail: user.email,
        action: "ai.chat",
        targetType: "instance",
        targetId: instance?.id ?? "",
        ip: clientIp(c),
        meta: {
          tools: result.steps.map((s) => s.tool).join(","),
          attachments: notes.length,
          model: result.model,
        },
      });

      const usage = getAiUsage(user.id);
      return c.json({
        reply: result.reply,
        steps: result.steps,
        requestId: result.requestId || undefined,
        model: result.model,
        usage,
        usageNote: usageNote(usage),
        attachments: notes.map((note) => ({
          uploadId: note.uploadId,
          filename: note.filename,
          kind: note.kind,
          rows: note.rows,
          problems: note.issues.filter((i) => i.severity === "error").length,
          duplicate: note.duplicate,
        })),
        instance: instance
          ? { id: instance.id, name: instance.name, slug: instance.slug, status: instance.status, url: `/t/${instance.slug}/` }
          : null,
      });
    } catch (err) {
      // A provider outage produced no answer, so give the message back rather
      // than spending the person's budget on nothing.
      if (err instanceof AppError && err.code === "service_unavailable") {
        refundAiMessage(user.id);
      }
      throw err;
    }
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
    const reply = findAiReply(user.id, requestId);
    if (!reply) {
      throw forbidden("That reply is not one of yours, so it cannot be rated.");
    }
    saveFeedback({ requestId, rating, note, tags });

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
