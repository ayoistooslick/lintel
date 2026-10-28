import { config } from "../config";
import { serviceUnavailable } from "../lib/errors";

/**
 * A small, dependency-free client for any OpenAI-compatible /chat/completions
 * endpoint. The assistant runs a bounded tool loop entirely in-process: no
 * provider SDK, no streaming handler complexity, secrets stay on the server.
 */
export interface ChatMessageInput {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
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
}

interface ChoiceShape {
  message?: { content?: string | null; tool_calls?: { id: string; function?: { name?: string; arguments?: string } }[] };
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

export async function chatCompletion(
  messages: ChatMessageInput[],
  tools: unknown[],
): Promise<AssistantTurn> {
  const res = await fetch(`${config.aiBaseUrl.replace(/\/+$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      // Ollama and several local servers ignore the key; hosted providers require it.
      ...(config.aiApiKey ? { authorization: `Bearer ${config.aiApiKey}` } : {}),
    },
    body: JSON.stringify({
      model: config.aiModel,
      messages,
      tools,
      tool_choice: "auto",
      temperature: 0.2,
      max_tokens: 1500,
    }),
    signal: AbortSignal.timeout(120_000),
  });

  if (res.status === 401 || res.status === 403) {
    throw serviceUnavailable(
      "The AI provider rejected Lintel's API key. Check LINTEL_AI_API_KEY in the environment settings.",
    );
  }
  if (res.status === 429) {
    throw serviceUnavailable(
      "The AI provider is rate limiting requests right now. Wait a minute and try again.",
    );
  }
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 300);
    throw serviceUnavailable(
      "Could not reach the AI provider. If this keeps happening, the configured model may be down or unavailable.",
      { httpStatus: res.status, detail },
    );
  }

  let body: { choices?: ChoiceShape[] };
  try {
    body = (await res.json()) as { choices?: ChoiceShape[] };
  } catch {
    throw serviceUnavailable("The AI provider sent a response Lintel could not read.");
  }
  const message = body.choices?.[0]?.message;
  const content = typeof message?.content === "string" ? message.content : "";
  const toolCalls =
    message?.tool_calls?.flatMap((call) =>
      call.id && call.function?.name
        ? [{ id: call.id, name: call.function.name, arguments: call.function.arguments ?? "{}" }]
        : [],
    ) ?? [];
  if (content.trim() === "" && toolCalls.length === 0) {
    throw serviceUnavailable(
      "The AI model returned an empty response. Try rephrasing the request or choosing another model.",
    );
  }
  return { content, toolCalls };
}
