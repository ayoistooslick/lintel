import { z } from "zod";
import type { Hono } from "hono";
import { badRequest, forbidden, serviceUnavailable, validationFailed } from "../lib/errors";
import { currentUser } from "../lib/guards";
import { clientIp, type AppEnv } from "../http/app";
import { rateLimit } from "../lib/ratelimit";
import { recordAudit } from "../lib/audit";
import { getInstance, type InstanceRow } from "../instances/service";
import { aiConfigured } from "./agent";
import { runAssistantTurn, type AttachmentNote, type UiMessage } from "./turn";

const MAX_ATTACHMENT_BYTES = 512 * 1024;
const MAX_ATTACHMENTS = 4;

const messageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().max(8_000),
});

const attachmentSchema = z.object({
  filename: z.string().trim().min(1).max(120),
  size: z.number().int().min(0).max(MAX_ATTACHMENT_BYTES),
  text: z.string().max(MAX_ATTACHMENT_BYTES).optional(),
});

const bodySchema = z.object({
  instanceId: z.string().trim().min(1, "Choose a tournament for the conversation").optional(),
  messages: z.array(messageSchema).min(1).max(24),
  attachments: z.array(attachmentSchema).max(MAX_ATTACHMENTS).default([]),
});

function attachmentKind(filename: string, size: number, text?: string): AttachmentNote {
  const lower = filename.toLowerCase();
  const trimmed = text?.replace(/\r\n/g, "\n");
  if (lower.endsWith(".csv")) {
    return { filename, size, kind: "csv", text: trimmed?.slice(0, 100_000) };
  }
  if (lower.endsWith(".txt") || lower.endsWith(".md")) {
    return { filename, size, kind: "text", text: trimmed?.slice(0, 100_000) };
  }
  return { filename, size, kind: "unsupported" };
}

/**
 * Every request carries the tournament the conversation is bound to, and tools
 * only ever run against tournaments the signed-in user owns, so the assistant
 * cannot be pointed at someone else's instance by a crafted id.
 */
function assertInstanceAccess(instanceId: string | undefined, userId: string): InstanceRow | null {
  if (!instanceId) return null;
  const instance = getInstance(instanceId);
  if (!instance || instance.deleted_at) throw badRequest("That tournament does not exist.");
  if (instance.user_id !== userId) throw forbidden("That tournament belongs to another account.");
  return instance;
}

export function registerAiRoutes(app: Hono<AppEnv>) {
  app.get("/api/ai/status", (c) => {
    currentUser(c);
    const available = aiConfigured();
    return c.json({
      available,
      note: available
        ? undefined
        : "Chat is not configured yet. An operator must set LINTEL_AI_BASE_URL, LINTEL_AI_MODEL and LINTEL_AI_API_KEY in the environment (LINTEL_AI_API_KEY is not needed for a local server).",
    });
  });

  app.post("/api/ai/chat", async (c) => {
    const user = currentUser(c);

    // Generous but real: chat turns are expensive (provider cost + tool runtimes),
    // so each account gets its own small per-minute budget.
    const limit = rateLimit(`ai:${user.id}`, 12, 60_000);
    if (!limit.ok) {
      throw forbidden(`You are sending messages too quickly. Try again in ${limit.retryAfterSeconds}s.`);

    }
    const ipLimit = rateLimit(`ai-ip:${clientIp(c)}`, 30, 60_000);
    if (!ipLimit.ok) {
      throw forbidden("Too many assistant requests from this network right now. Try again shortly.");
    }

    if (!aiConfigured()) {
      throw serviceUnavailable(
        "The AI assistant is not configured on this server yet. An operator must set LINTEL_AI_BASE_URL, LINTEL_AI_MODEL and LINTEL_AI_API_KEY in the environment.",
      );
    }

    const body = await c.req.json().catch(() => {
      throw validationFailed("Send the request as JSON with a `messages` array.");
    });
    const parsed = bodySchema.safeParse(body);
    if (!parsed.success) {
      throw validationFailed(
        "This message could not be understood",
        parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      );
    }

    const { messages, attachments, instanceId } = parsed.data;
    if (messages[messages.length - 1]!.role !== "user") {
      throw badRequest("The last message must be from you.");
    }
    const instance = assertInstanceAccess(instanceId, user.id);

    const notes = attachments.map((a) => attachmentKind(a.filename, a.size, a.text));

    let result;
    try {
      result = await runAssistantTurn(
        { id: user.id, email: user.email },
        messages as UiMessage[],
        notes,
      );
    } catch (err) {
      // Provider errors are already shaped as AppError; anything else is the
      // same surfacing used by the job queue.
      throw err;
    }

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
      },
    });

    return c.json({
      reply: result.reply,
      steps: result.steps,
      instance: instance
        ? { id: instance.id, name: instance.name, slug: instance.slug, status: instance.status }
        : null,
    });
  });
}
