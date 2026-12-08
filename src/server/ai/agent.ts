import { config } from "../config";
import { serviceUnavailable } from "../lib/errors";
import { createLogger } from "../lib/logger";

const log = createLogger("ai-agent");

/**
 * A small, dependency-free client for any OpenAI-compatible /chat/completions
 * endpoint. The assistant runs a bounded tool loop entirely in-process: no
 * provider SDK, no streaming handler complexity, secrets stay on the server.
 */
export interface WireToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ChatMessageInput {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** Assistant messages that requested tools must carry the requests back. */
  tool_calls?: WireToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface AssistantTurn {
  content: string;
  toolCalls: ToolCall[];
  /** Provider reply id, used for rating the reply with the provider. */
  requestId: string;
  model: string;
}

interface RawToolCall {
  id?: string;
  function?: { name?: string; arguments?: unknown };
}

interface ChoiceShape {
  message?: { content?: string | null; tool_calls?: RawToolCall[] };
}

export function aiConfigured(): boolean {
  if (config.aiBaseUrl.trim() === "" || config.aiModel.trim() === "") return false;
  // A key is only required for hosted providers; local servers (Ollama etc.)
  // are typically open, so treat loopback/private hosts as key-optional.
  try {
    const url = new URL(config.aiBaseUrl);
    const local = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || url.hostname.endsWith(".local");
    return local || config.aiApiKey.trim() !== "";
  } catch {
    return false;
  }
}

function asArguments(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") return JSON.stringify(value);
  return "{}";
}

export async function chatCompletion(
  messages: ChatMessageInput[],
  tools: unknown[],
): Promise<AssistantTurn> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.aiRequestTimeoutMs);
  let res: Response;
  try {
    res = await fetch(`${config.aiBaseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(config.aiApiKey ? { authorization: `Bearer ${config.aiApiKey}` } : {}),
      },
      body: JSON.stringify({
        model: config.aiModel,
        messages,
        ...(tools.length > 0 ? { tools, tool_choice: "auto", parallel_tool_calls: true } : {}),
        temperature: 0.2,
        max_tokens: 1800,
      }),
      signal: controller.signal,
    });
  } catch (err) {
    if (controller.signal.aborted) {
      throw serviceUnavailable(
        "The AI provider took too long to reply. Try again; if it keeps happening, an operator may need to choose a faster model.",
      );
    }
    log.warn("provider request failed", { message: err instanceof Error ? err.message : String(err) });
    throw serviceUnavailable(
      "Lintel could not reach the AI provider. Check the server's internet connection, then try again.",
    );
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 401 || res.status === 403) {
    throw serviceUnavailable(
      "The AI provider rejected Lintel's API key. An operator needs to check LINTEL_AI_API_KEY in the server settings.",
    );
  }
  if (res.status === 402) {
    throw serviceUnavailable(
      "The AI provider says this model needs credits. Ask an operator to choose a free model with LINTEL_AI_MODEL.",
    );
  }
  if (res.status === 429) {
    throw serviceUnavailable(
      "The AI provider is rate limiting requests right now. Wait a minute and try again.",
    );
  }
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 300);
    log.warn("provider returned an error", { status: res.status, detail });
    throw serviceUnavailable(
      "The AI provider returned an error. If this keeps happening, the configured model may be unavailable.",
      { httpStatus: res.status, detail },
    );
  }

  let body: { id?: string; model?: string; choices?: ChoiceShape[] };
  try {
    body = (await res.json()) as { id?: string; model?: string; choices?: ChoiceShape[] };
  } catch {
    throw serviceUnavailable("The AI provider sent a response Lintel could not read.");
  }
  const message = body.choices?.[0]?.message;
  const content = typeof message?.content === "string" ? message.content : "";
  const toolCalls: ToolCall[] =
    message?.tool_calls?.flatMap((call, index) =>
      call.function?.name
        ? [
            {
              id: call.id ?? `call_${index}`,
              name: call.function.name,
              arguments: asArguments(call.function.arguments),
            },
          ]
        : [],
    ) ?? [];
  if (content.trim() === "" && toolCalls.length === 0) {
    throw serviceUnavailable(
      "The AI model returned an empty response. Try rephrasing the request or choosing another model.",
    );
  }
  return {
    content,
    toolCalls,
    requestId: typeof body.id === "string" ? body.id : "",
    model: typeof body.model === "string" && body.model ? body.model : config.aiModel,
  };
}
