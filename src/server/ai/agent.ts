import { config } from "../config";
import { serviceUnavailable } from "../lib/errors";
import { createLogger } from "../lib/logger";
import { freeModelId, isCoarenaBaseUrl, resolveAiModels } from "./models";

const log = createLogger("ai-agent");

/**
 * A small, dependency-free client for any OpenAI-compatible /chat/completions
 * endpoint. The assistant runs a bounded tool loop entirely in-process: no
 * provider SDK, secrets stay on the server.
 *
 * Coarena requests use streaming when it is available, try the configured free
 * models in order and never accept a paid model id.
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
  /** Model that produced the reply after any fallback. */
  attempts: number;
}

export interface ChatOptions {
  /** Called as streamed answer text arrives. */
  onDelta?: (delta: string) => void;
  /** Aborting this signal stops generation and is not treated as a provider failure. */
  signal?: AbortSignal;
  /** Set false to ask for one non-streaming JSON response. */
  stream?: boolean;
}

interface RawToolCall {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: unknown };
}

interface ChoiceShape {
  message?: { content?: string | null; tool_calls?: RawToolCall[] };
  delta?: { content?: string | null; tool_calls?: RawToolCall[] };
  finish_reason?: string | null;
}

interface CompletionBody {
  id?: string;
  model?: string;
  choices?: ChoiceShape[];
  error?: { message?: string } | string;
}

/** The person pressed Stop. This is not a provider failure and runs no fallback. */
export class AiCanceledError extends Error {
  constructor() {
    super("Generation stopped.");
    this.name = "AiCanceledError";
  }
}

function candidates(): string[] {
  return resolveAiModels({
    baseUrl: config.aiBaseUrl,
    primary: config.aiModel,
    fallbacks: config.aiFallbackModels ?? [],
  }).candidates;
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

function collectToolCalls(raw: RawToolCall[] | undefined): ToolCall[] {
  if (!raw || raw.length === 0) return [];
  const byIndex = new Map<number, ToolCall>();
  raw.forEach((call, position) => {
    const index = typeof call.index === "number" ? call.index : position;
    const existing = byIndex.get(index) ?? { id: call.id ?? `call_${index}`, name: "", arguments: "" };
    if (call.id) existing.id = call.id;
    if (call.function?.name) existing.name += call.function.name;
    if (call.function?.arguments !== undefined) existing.arguments += asArguments(call.function.arguments);
    byIndex.set(index, existing);
  });
  return [...byIndex.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, call]) => ({ ...call, arguments: call.arguments || "{}" }))
    .filter((call) => call.name.trim() !== "");
}

function parseJsonCompletion(body: CompletionBody, fallbackModel: string): AssistantTurn {
  if (body.error) {
    const message = typeof body.error === "string" ? body.error : body.error.message ?? "provider error";
    throw new Error(`Provider error: ${message}`);
  }
  const message = body.choices?.[0]?.message;
  const content = typeof message?.content === "string" ? message.content : "";
  const toolCalls = collectToolCalls(message?.tool_calls);
  return {
    content,
    toolCalls,
    requestId: typeof body.id === "string" ? body.id : "",
    model: typeof body.model === "string" && body.model ? body.model : fallbackModel,
    attempts: 1,
  };
}

async function parseStreamCompletion(
  res: Response,
  fallbackModel: string,
  onDelta?: (delta: string) => void,
): Promise<AssistantTurn> {
  if (!res.body) throw new Error("Provider returned an empty stream.");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let requestId = "";
  let model = "";
  const rawCalls: RawToolCall[] = [];

  const handleEvent = (payload: string) => {
    const trimmed = payload.trim();
    if (!trimmed || trimmed === "[DONE]") return;
    let parsed: CompletionBody;
    try {
      parsed = JSON.parse(trimmed) as CompletionBody;
    } catch {
      throw new Error("Provider sent a stream line Lintel could not read.");
    }
    if (parsed.error) {
      const message = typeof parsed.error === "string" ? parsed.error : parsed.error.message ?? "provider error";
      throw new Error(`Provider error: ${message}`);
    }
    if (typeof parsed.id === "string" && parsed.id) requestId = parsed.id;
    if (typeof parsed.model === "string" && parsed.model) model = parsed.model;
    const choice = parsed.choices?.[0];
    const delta = choice?.delta ?? choice?.message;
    if (typeof delta?.content === "string" && delta.content) {
      content += delta.content;
      onDelta?.(delta.content);
    }
    if (Array.isArray(delta?.tool_calls)) {
      for (const call of delta.tool_calls) {
        const index = typeof call.index === "number" ? call.index : rawCalls.length;
        const entry = rawCalls[index] ?? { index };
        if (call.id) entry.id = call.id;
        const fn = call.function;
        if (fn) {
          entry.function = entry.function ?? {};
          if (fn.name) entry.function.name = (entry.function.name ?? "") + fn.name;
          if (fn.arguments !== undefined) {
            entry.function.arguments =
              (typeof entry.function.arguments === "string" ? entry.function.arguments : "") +
              asArguments(fn.arguments);
          }
        }
        rawCalls[index] = entry;
      }
    }
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      handleEvent(line.slice(5));
    }
  }
  if (buffer.startsWith("data:")) handleEvent(buffer.slice(5));

  const toolCalls = collectToolCalls(rawCalls);
  if (content.trim() === "" && toolCalls.length === 0) {
    throw new Error("The model returned an empty streamed response.");
  }
  return {
    content,
    toolCalls,
    requestId,
    model: model || fallbackModel,
    attempts: 1,
  };
}

interface AttemptResult {
  turn?: AssistantTurn;
  error?: unknown;
  retryable: boolean;
  status?: number;
  timedOut?: boolean;
}

function describeProviderStatus(status: number, detail: string): string {
  if (status === 401 || status === 403) {
    return "The AI provider rejected Lintel's API key. An operator needs to check LINTEL_AI_API_KEY in the server settings.";
  }
  if (status === 402) {
    return "The AI provider says this model needs credits. Lintel only uses free models; an operator should check the configured model.";
  }
  if (status === 429) {
    return "The AI provider is rate limiting requests right now. Wait a minute and try again.";
  }
  if (status === 404) {
    return "The configured AI model is unavailable. An operator should check LINTEL_AI_MODEL and the fallback list.";
  }
  return detail
    ? "The AI provider returned an error. If this keeps happening, the configured model may be unavailable."
    : "The AI provider returned an error. If this keeps happening, the configured model may be unavailable.";
}

async function requestModel(
  model: string,
  messages: ChatMessageInput[],
  tools: unknown[],
  opts: ChatOptions,
): Promise<AttemptResult> {
  const controller = new AbortController();
  let timedOut = false;
  const external = opts.signal;
  if (external?.aborted) throw new AiCanceledError();
  const onExternalAbort = () => controller.abort();
  external?.addEventListener("abort", onExternalAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(1_000, config.aiAttemptTimeoutMs || config.aiRequestTimeoutMs || 60_000));
  const base = config.aiBaseUrl.replace(/\/+$/, "");
  const useStream = opts.stream !== false && config.aiStream !== false;

  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: useStream ? "text/event-stream, application/json" : "application/json",
        ...(config.aiApiKey ? { authorization: `Bearer ${config.aiApiKey}` } : {}),
      },
      body: JSON.stringify({
        model,
        messages,
        ...(tools.length > 0 ? { tools, tool_choice: "auto", parallel_tool_calls: true } : {}),
        temperature: 0.2,
        max_tokens: 1800,
        ...(useStream ? { stream: true, stream_options: { include_usage: true } } : {}),
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).slice(0, 300);
      const retryable = res.status === 402 || res.status === 404 || res.status === 408 || res.status === 409 || res.status === 429 || res.status >= 500;
      return {
        error: serviceUnavailable(describeProviderStatus(res.status, detail), {
          httpStatus: res.status,
          model,
          detail,
        }),
        retryable: retryable && res.status !== 401 && res.status !== 403,
        status: res.status,
      };
    }

    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    let turn: AssistantTurn;
    if (useStream && contentType.includes("text/event-stream")) {
      turn = await parseStreamCompletion(res, model, opts.onDelta);
    } else {
      let body: CompletionBody;
      try {
        body = (await res.json()) as CompletionBody;
      } catch {
        return { error: serviceUnavailable("The AI provider sent a response Lintel could not read."), retryable: true };
      }
      const raw: CompletionBody = body;
      if (body.choices?.[0]?.message?.content && opts.onDelta) {
        opts.onDelta(body.choices[0].message.content);
      }
      turn = parseJsonCompletion(raw, model);
    }

    // Never accept a paid model from Coarena, even if the provider redirected
    // the request to one. Treat it as a failed attempt and try the next free model.
    if (isCoarenaBaseUrl(config.aiBaseUrl)) {
      const returned = turn.model || model;
      if (!freeModelId(returned)) {
        return {
          error: serviceUnavailable(
            `The AI provider returned model "${returned}", which is not on Coarena's free list. Lintel did not use that reply.`,
          ),
          retryable: true,
        };
      }
      turn.model = freeModelId(returned)!;
    }
    if (turn.content.trim() === "" && turn.toolCalls.length === 0) {
      return {
        error: serviceUnavailable("The AI model returned an empty response. Try rephrasing the request."),
        retryable: true,
      };
    }
    return { turn, retryable: false };
  } catch (err) {
    if (external?.aborted) throw new AiCanceledError();
    if (err instanceof Error && /Provider error|stream line Lintel could not read/.test(err.message)) {
      return { error: serviceUnavailable("The AI provider sent a response Lintel could not read."), retryable: true };
    }
    if (timedOut || (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError"))) {
      return {
        error: serviceUnavailable(
          `The AI model took too long to reply (${model}). Lintel tried the next free model.`,
        ),
        retryable: true,
        timedOut: true,
      };
    }
    return {
      error: serviceUnavailable(
        "Lintel could not reach the AI provider. Check the server's internet connection, then try again.",
        { model, detail: err instanceof Error ? err.message : String(err) },
      ),
      retryable: true,
    };
  } finally {
    clearTimeout(timer);
    external?.removeEventListener("abort", onExternalAbort);
  }
}

export async function chatCompletion(
  messages: ChatMessageInput[],
  tools: unknown[],
  opts: ChatOptions = {},
): Promise<AssistantTurn> {
  const models = candidates();
  let lastError: unknown = null;
  let totalAttempts = 0;

  for (let index = 0; index < models.length; index++) {
    if (opts.signal?.aborted) throw new AiCanceledError();
    const model = models[index]!;
    totalAttempts += 1;
    const result = await requestModel(model, messages, tools, opts);
    if (result.turn) {
      if (index > 0) {
        log.info("assistant reply came from a fallback model", { model: result.turn.model, attempts: totalAttempts });
      }
      return { ...result.turn, attempts: totalAttempts };
    }
    lastError = result.error;
    const hasNext = index < models.length - 1;
    if (!result.retryable || !hasNext) break;
    log.warn("AI model failed; trying the next free model", {
      model,
      status: result.status,
      timedOut: Boolean(result.timedOut),
      message: result.error instanceof Error ? result.error.message.slice(0, 240) : String(result.error).slice(0, 240),
    });
  }

  if (lastError instanceof Error) throw lastError;
  throw serviceUnavailable(
    "All configured free AI models are unavailable right now. Try again in a moment.",
  );
}
