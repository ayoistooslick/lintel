import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowUp,
  Bot,
  CheckCircle2,
  FileText,
  Lightbulb,
  Loader2,
  Paperclip,
  RefreshCw,
  RotateCcw,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
  User,
  X,
  XCircle,
} from "../components/icons";
import { Markdown } from "../components/Markdown";
import { api, useApi, ApiError } from "../lib/api";
import { useAuth } from "../lib/auth";
import { Badge, ErrorBanner } from "../components/ui";
import { toast, reportActionError } from "../components/Toast";
import type {
  AiContextDto,
  AiErrorKind,
  AiOperationDto,
  AiRecommendation,
  AiUsageDto,
  InstanceDto,
} from "../shared/types";

interface Step {
  tool: string;
  summary: string;
  ok: boolean;
}

interface AttachmentSummary {
  filename: string;
  kind: string | null;
  rows: number;
  problems: number;
  duplicate: boolean;
}

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  steps?: Step[];
  failed?: boolean;
  canceled?: boolean;
  requestId?: string;
  attachmentNames?: string[];
  attachmentSummary?: AttachmentSummary[];
  rating?: "up" | "down" | null;
  /** Original text for a failed or stopped turn, so Retry can send it again. */
  retryText?: string;
}

interface PendingFile {
  file: File;
  id: string;
}

interface ChatStartResponse {
  operation: AiOperationDto;
  usage?: AiUsageDto;
  deduplicated?: boolean;
}

interface PendingRequest {
  requestKey: string;
  conversationId: string;
  operationId?: string;
  /** Failed or stopped message replaced when this retry succeeds. */
  retryOfId?: string;
  payload?: {
    instanceId?: string;
    messages: { role: "user" | "assistant"; content: string }[];
    attachments: { filename: string; size: number; text: string }[];
  };
  text?: string;
  attachmentNames?: string[];
}

interface AiStatus {
  available: boolean;
  note?: string;
  model?: string;
  models?: string[];
  fallbackModels?: string[];
  streaming?: boolean;
  usage: AiUsageDto;
  limits: { dailyMessages: number; maxAttachments: number; maxAttachmentBytes: number };
}

const MAX_HISTORY = 20;
const HISTORY_KEY_PREFIX = "lintel-chat:";

const SUGGESTIONS = [
  "Set up the next preliminary round.",
  "Add these three institutions: Regent University, Delta State, Warri College.",
  "Register a team called Delta A with speakers Ada Obi and Tunde Bello.",
  "Assign adjudicators to this tournament.",
  "Show me the current standings.",
  "Summarise the tournament's progress in a table.",
];

function storageKey(userId: string | undefined): string {
  return `${HISTORY_KEY_PREFIX}${userId ?? "anon"}`;
}

function newId(): string {
  return `m${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
}

function uuid(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
}

function conversationId(userId: string | undefined): string {
  const key = `lintel-chat-conv:${userId ?? "anon"}`;
  try {
    const existing = localStorage.getItem(key);
    if (existing) return existing;
    const created = uuid();
    localStorage.setItem(key, created);
    return created;
  } catch {
    return "default";
  }
}

function pendingKey(userId: string | undefined): string {
  return `lintel-chat-pending:${userId ?? "anon"}`;
}

function loadPending(userId: string | undefined): PendingRequest | null {
  try {
    const raw = localStorage.getItem(pendingKey(userId));
    return raw ? (JSON.parse(raw) as PendingRequest) : null;
  } catch {
    return null;
  }
}

function savePending(userId: string | undefined, pending: PendingRequest | null): void {
  try {
    if (pending) localStorage.setItem(pendingKey(userId), JSON.stringify(pending));
    else localStorage.removeItem(pendingKey(userId));
  } catch {
    /* storage may be unavailable */
  }
}

function describeFailure(kind: AiErrorKind | null, fallback: string): string {
  switch (kind) {
    case "network":
      return "Your connection dropped before Lintel could answer. The work continues on the server — check this page again in a moment.";
    case "timeout":
      return "Lintel's server took too long to answer. The work may still be running; check this page again in a moment.";
    case "backend_unavailable":
      return "Lintel's server is restarting or unavailable. The work was saved and will not run twice.";
    case "server_restart":
      return fallback;
    case "provider":
      return fallback;
    case "tool":
      return `The action did not complete: ${fallback}`;
    case "job":
      return `A background job failed: ${fallback}`;
    case "canceled":
      return fallback;
    default:
      return fallback;
  }
}

function loadHistory(userId: string | undefined): ChatMessage[] {
  try {
    const raw = localStorage.getItem(storageKey(userId));
    return raw ? (JSON.parse(raw) as ChatMessage[]) : [];
  } catch {
    return [];
  }
}

function readableName(file: File): boolean {
  return /\.(csv|txt|md)$/i.test(file.name);
}

function isSpreadsheet(file: File): boolean {
  return /\.(xlsx|xls|ods)$/i.test(file.name);
}

function currentTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch {
    return "";
  }
}

function TypingDots() {
  return (
    <span className="inline-flex items-center gap-1" aria-hidden="true">
      {[0, 1, 2].map((i) => (
        <span
          key={i}
          className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent"
          style={{ animationDelay: `${i * 160}ms` }}
        />
      ))}
    </span>
  );
}

function severityTone(severity: AiRecommendation["severity"]): string {
  if (severity === "high") return "border-rose-500/35 bg-rose-500/5 text-rose-400";
  if (severity === "medium") return "border-amber-500/35 bg-amber-500/5 text-amber-500";
  return "border-line-strong bg-ink-900 text-haze";
}

function ActionSteps({ steps }: { steps: Step[] }) {
  if (steps.length === 0) return null;
  return (
    <ul className="mt-3 space-y-1.5" aria-label="Actions taken">
      {steps.map((step, index) => (
        <li
          key={`${step.tool}-${index}`}
          className={`flex items-start gap-2 rounded-md border px-2.5 py-1.5 text-xs ${
            step.ok ? "border-moss-600/30 bg-moss-600/5 text-mist" : "border-rose-500/30 bg-rose-500/5 text-rose-300"
          }`}
        >
          {step.ok ? (
            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-moss-500" aria-hidden="true" />
          ) : (
            <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-500" aria-hidden="true" />
          )}
          <span className="min-w-0 break-words">
            <span className="font-medium">{step.summary}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

function MessageBubble({
  message,
  onRate,
  onRetry,
  retryBusy,
}: {
  message: ChatMessage;
  onRate: (rating: "up" | "down") => void;
  onRetry: () => void;
  retryBusy: boolean;
}) {
  const isUser = message.role === "user";
  if (isUser) {
    return (
      <div className="flex justify-end gap-2">
        <div className="min-w-0 max-w-[92%] rounded-2xl rounded-br-md border border-line-strong bg-ink-800 px-3.5 py-2.5 text-sm text-mist sm:max-w-[80%]">
          <p className="whitespace-pre-wrap break-words leading-relaxed">{message.content}</p>
          {message.attachmentNames && message.attachmentNames.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {message.attachmentNames.map((name) => (
                <span
                  key={name}
                  className="inline-flex max-w-full items-center gap-1 rounded border border-line bg-ink-900 px-1.5 py-0.5 text-[11px] text-haze"
                >
                  <FileText className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span className="truncate">{name}</span>
                </span>
              ))}
            </div>
          )}
        </div>
        <span className="mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-full border border-line-strong bg-ink-850 text-haze">
          <User className="h-3.5 w-3.5" aria-hidden="true" />
        </span>
      </div>
    );
  }

  return (
    <div className="flex gap-2">
      <span className="mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-full border border-signal/25 bg-signal/10">
        <Bot className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
      </span>
      <div
        className={`min-w-0 flex-1 rounded-xl border px-3.5 py-3 ${
          message.failed
            ? "border-rose-500/35 bg-rose-500/5"
            : message.canceled
              ? "border-amber-500/30 bg-amber-500/5"
              : "border-line bg-ink-900/60"
        }`}
      >
        <Markdown text={message.content} />
        <ActionSteps steps={message.steps ?? []} />
        {message.attachmentSummary && message.attachmentSummary.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5 text-[11px] text-haze">
            {message.attachmentSummary.map((file) => (
              <span key={file.filename} className="rounded border border-line bg-ink-900 px-1.5 py-0.5">
                {file.filename}: {file.rows} row{file.rows === 1 ? "" : "s"}
                {file.problems > 0 ? `, ${file.problems} problem${file.problems === 1 ? "" : "s"}` : ""}
              </span>
            ))}
          </div>
        )}

        {(message.failed || message.canceled) && (
          <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-line pt-2.5 text-[11px] text-haze">
            <span className={message.failed ? "text-rose-400" : "text-amber-500"}>
              {message.failed ? "This answer did not finish." : "Generation stopped."}
            </span>
            {message.retryText ? (
              <button
                type="button"
                onClick={onRetry}
                disabled={retryBusy}
                className="inline-flex items-center gap-1 rounded-md border border-line-strong bg-ink-850 px-2 py-1 text-xs text-mist hover:bg-ink-800 disabled:opacity-50"
              >
                <RotateCcw className="h-3 w-3" aria-hidden="true" /> Retry
              </button>
            ) : null}
          </div>
        )}

        {!message.failed && !message.canceled && message.requestId && (
          <div className="mt-2 flex items-center gap-1">
            <button
              type="button"
              aria-label="Helpful reply"
              aria-pressed={message.rating === "up"}
              onClick={() => onRate("up")}
              className={`rounded p-1 hover:bg-ink-800 ${message.rating === "up" ? "text-moss-500" : "text-faint hover:text-haze"}`}
            >
              <ThumbsUp className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label="Not helpful"
              aria-pressed={message.rating === "down"}
              onClick={() => onRate("down")}
              className={`rounded p-1 hover:bg-ink-800 ${message.rating === "down" ? "text-rose-400" : "text-faint hover:text-haze"}`}
            >
              <ThumbsDown className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export function AssistantPage() {
  useEffect(() => {
    const viewport = window.visualViewport;
    const root = document.documentElement;
    const updateViewportHeight = () => {
      const height = viewport?.height ?? window.innerHeight;
      root.style.setProperty("--lintel-assistant-height", `${Math.round(height)}px`);
    };
    updateViewportHeight();
    viewport?.addEventListener("resize", updateViewportHeight);
    viewport?.addEventListener("scroll", updateViewportHeight);
    window.addEventListener("resize", updateViewportHeight);
    return () => {
      viewport?.removeEventListener("resize", updateViewportHeight);
      viewport?.removeEventListener("scroll", updateViewportHeight);
      window.removeEventListener("resize", updateViewportHeight);
      root.style.removeProperty("--lintel-assistant-height");
    };
  }, []);

  const { user, setUser } = useAuth();
  const [instanceId, setInstanceId] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>(() => loadHistory(user?.id));
  const [input, setInput] = useState("");
  const [pending, setPending] = useState(false);
  const [operation, setOperation] = useState<AiOperationDto | null>(null);
  const [partial, setPartial] = useState("");
  const [files, setFiles] = useState<PendingFile[]>([]);
  const [lastUsage, setLastUsage] = useState<AiUsageDto | null>(null);
  const [context, setContext] = useState<AiContextDto | null>(null);
  const [contextLoading, setContextLoading] = useState(false);
  const [contextError, setContextError] = useState<string | null>(null);
  const [contextNonce, setContextNonce] = useState(0);
  const [showJump, setShowJump] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const timezoneSynced = useRef(false);
  const conversation = useRef(conversationId(user?.id));
  const following = useRef<string | null>(null);
  const atBottomRef = useRef(true);
  const stopRequestedRef = useRef(false);
  const sendingRef = useRef(false);

  const instances = useApi<{ instances: InstanceDto[] }>("/api/instances");
  const ai = useApi<AiStatus>("/api/ai/status");

  // Signing in as a different person must not show the previous person's chat.
  useEffect(() => {
    setMessages(loadHistory(user?.id));
    conversation.current = conversationId(user?.id);
    setOperation(null);
    setPartial("");
    setContext(null);
    following.current = null;
    atBottomRef.current = true;
  }, [user?.id]);

  useEffect(() => {
    try {
      localStorage.setItem(storageKey(user?.id), JSON.stringify(messages.slice(-60)));
    } catch {
      /* storage may be unavailable */
    }
  }, [messages, user?.id]);

  useEffect(() => {
    if (!instanceId && !instances.loading && instances.data?.instances?.length) {
      setInstanceId(instances.data.instances[0]!.id);
    }
  }, [instances.data, instances.loading, instanceId]);

  // Real tournament context and proactive recommendations for the selected tournament.
  useEffect(() => {
    if (!instanceId) {
      setContext(null);
      setContextError(null);
      return;
    }
    let alive = true;
    setContextLoading(true);
    void api
      .get<AiContextDto>(`/api/ai/context?instanceId=${encodeURIComponent(instanceId)}`)
      .then((res) => {
        if (!alive) return;
        setContext(res);
        setContextError(res.error ?? null);
      })
      .catch((err) => {
        if (!alive) return;
        setContext(null);
        setContextError(err instanceof Error ? err.message : "Could not read the tournament's current state.");
      })
      .finally(() => {
        if (alive) setContextLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [instanceId, contextNonce]);

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    atBottomRef.current = true;
    setShowJump(false);
  }, []);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = gap < 80;
    atBottomRef.current = atBottom;
    setShowJump(!atBottom);
  }, []);

  // Follow the conversation only while the person is already at the bottom.
  useEffect(() => {
    if (atBottomRef.current) scrollToBottom();
  }, [messages, pending, partial, operation?.steps, context, scrollToBottom]);

  useEffect(() => {
    if (!user || timezoneSynced.current) return;
    timezoneSynced.current = true;
    if (user.timezone) return;
    const timezone = currentTimezone();
    if (!timezone) return;
    void api
      .patch<{ user: typeof user }>("/api/account", { timezone })
      .then((res) => {
        setUser(res.user);
        ai.refresh();
      })
      .catch(() => {
        /* the server keeps a sensible default */
      });
  }, [user, setUser, ai]);

  const status = ai.data;
  const usage = lastUsage ?? status?.usage ?? null;
  const maxFileBytes = status?.limits.maxAttachmentBytes ?? 512 * 1024;
  const maxFiles = status?.limits.maxAttachments ?? 4;
  const outOfMessages = Boolean(usage && usage.remaining <= 0);
  const selected = instances.data?.instances?.find((i) => i.id === instanceId);
  const aiUnavailable = Boolean(status && !status.available);

  const addFiles = (list: FileList | null) => {
    if (!list) return;
    const next: PendingFile[] = [];
    let error: string | null = null;
    for (const file of Array.from(list)) {
      if (file.size === 0) {
        error = `"${file.name}" is empty.`;
        continue;
      }
      if (isSpreadsheet(file)) {
        error = `"${file.name}" is a spreadsheet. Open it and save it as a CSV, then attach that.`;
        continue;
      }
      if (!readableName(file)) {
        error = `"${file.name}" cannot be read. Attach a .csv, .txt or .md file.`;
        continue;
      }
      if (file.size > maxFileBytes) {
        error = `"${file.name}" is ${Math.round(file.size / 1024)} KB. Files can be up to ${Math.round(maxFileBytes / 1024)} KB. Split it into smaller files.`;
        continue;
      }
      if (files.length + next.length >= maxFiles) {
        error = `Up to ${maxFiles} files per message.`;
        break;
      }
      if ([...files, ...next].some((f) => f.file.name === file.name && f.file.size === file.size)) {
        error = `"${file.name}" is already attached to this message.`;
        continue;
      }
      next.push({ file, id: newId() });
    }
    if (error) toast.error(error);
    if (next.length > 0) setFiles((prev) => [...prev, ...next]);
  };

  const refreshContext = () => setContextNonce((n) => n + 1);

  /** Show a settled operation as a chat message, exactly once. */
  const applyFinished = useCallback(
    (op: AiOperationDto, meta?: PendingRequest) => {
      const result = op.result;
      const append = (prev: ChatMessage[], message: ChatMessage): ChatMessage[] => {
        const base = meta?.retryOfId ? prev.filter((m) => m.id !== meta.retryOfId) : prev;
        return base.some((m) => m.id === message.id) ? base : [...base, message];
      };
      if (op.status === "succeeded" && result) {
        setMessages((prev) =>
          append(prev, {
            id: `op-${op.id}`,
            role: "assistant",
            content: result.reply,
            steps: op.steps,
            requestId: result.requestId,
            attachmentSummary: result.attachments,
          }),
        );
        setFiles([]);
      } else if (op.status === "failed") {
        const message = describeFailure(op.errorKind, op.error ?? "The assistant could not finish this request.");
        setMessages((prev) =>
          append(prev, {
            id: `op-${op.id}`,
            role: "assistant",
            content: message,
            steps: op.steps,
            failed: true,
            retryText: meta?.text,
          }),
        );
        if (meta?.text) setInput(meta.text);
      } else if (op.status === "canceled") {
        const streamed = op.partial?.trim() ?? "";
        setMessages((prev) =>
          append(prev, {
            id: `op-${op.id}`,
            role: "assistant",
            content: streamed || "Generation stopped before an answer was written. Send the message again when you are ready.",
            steps: op.steps,
            canceled: true,
            retryText: meta?.text,
          }),
        );
        setInput((current) => (current.trim() === "" ? (meta?.text ?? "") : current));
      }
      setOperation(op);
      setPartial("");
      setPending(false);
      following.current = null;
      savePending(user?.id, null);
      void api
        .get<{ usage: AiUsageDto }>("/api/ai/usage")
        .then((res) => setLastUsage(res.usage))
        .catch(() => undefined);
      void api
        .get<{ instances: InstanceDto[] }>("/api/instances")
        .then(() => instances.refresh())
        .catch(() => undefined);
      ai.refresh();
      refreshContext();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [user?.id, ai, instances],
  );

  /**
   * Poll an operation until it settles. The connection may drop at any point;
   * the loop retries quietly because the work is on the server, not here.
   */
  const followOperation = async (id: string, meta?: PendingRequest) => {
    following.current = id;
    setPending(true);
    let failures = 0;
    for (;;) {
      if (following.current !== id) return;
      try {
        const res = await api.get<{ operation: AiOperationDto }>(`/api/ai/operations/${id}`);
        failures = 0;
        setOperation(res.operation);
        if (typeof res.operation.partial === "string") setPartial(res.operation.partial);
        if (res.operation.status !== "running" && res.operation.status !== "queued") {
          applyFinished(res.operation, meta);
          return;
        }
      } catch {
        failures += 1;
        if (failures >= 5) setOperation((prev) => prev);
      }
      await new Promise((resolve) => setTimeout(resolve, 700));
    }
  };

  /** Send (or re-send with the same key) a request and follow it. */
  const postRequest = async (record: PendingRequest) => {
    setPending(true);
    setOperation(null);
    setPartial("");
    try {
      const res = await api.post<ChatStartResponse>("/api/ai/chat", {
        instanceId: record.payload?.instanceId,
        messages: record.payload?.messages ?? [],
        attachments: record.payload?.attachments ?? [],
        requestId: record.requestKey,
        conversationId: record.conversationId,
      });
      record.operationId = res.operation.id;
      savePending(user?.id, record);
      setOperation(res.operation);
      if (res.usage) setLastUsage(res.usage);
      if (stopRequestedRef.current) {
        stopRequestedRef.current = false;
        following.current = null;
        try {
          const canceled = await api.post<{ operation: AiOperationDto }>(
            `/api/ai/operations/${res.operation.id}/cancel`,
          );
          applyFinished(canceled.operation, record);
        } catch (err) {
          reportActionError(err, "Generation could not be stopped. Try again.");
          setPending(false);
        }
        return;
      }
      await followOperation(res.operation.id, record);
    } catch (err) {
      const apiError = err instanceof ApiError ? err : null;
      const kind = (apiError?.code === "rate_limited" ? null : apiError?.code ?? "network") as AiErrorKind | null;
      savePending(user?.id, record);
      setMessages((prev) => [
        ...prev,
        {
          id: newId(),
          role: "assistant",
          content: describeFailure(kind, apiError?.message ?? "The message could not be sent. It is still in the box."),
          failed: true,
          retryText: record.text,
        },
      ]);
      if (record.text) setInput(record.text);
      setPending(false);
      setPartial("");
    }
  };

  /** Ask the server to stop the current generation and keep any streamed text. */
  const stopGeneration = async () => {
    if (!pending) return;
    const id = operation?.id;
    if (!id) {
      stopRequestedRef.current = true;
      return;
    }
    following.current = null;
    try {
      const res = await api.post<{ operation: AiOperationDto }>(`/api/ai/operations/${id}/cancel`);
      setOperation(res.operation);
      if (res.operation.status === "running" || res.operation.status === "queued") {
        const stored = loadPending(user?.id) ?? undefined;
        await followOperation(id, stored);
      } else {
        const stored = loadPending(user?.id) ?? undefined;
        applyFinished(res.operation, stored);
      }
    } catch (err) {
      reportActionError(err, "Generation could not be stopped. Try again.");
    }
  };

  const send = async () => {
    const text = input.trim();
    if ((!text && files.length === 0) || pending || sendingRef.current || outOfMessages || aiUnavailable) return;
    sendingRef.current = true;
    stopRequestedRef.current = false;
    try {
      const sentFiles = files;
      const attachmentNames = sentFiles.map((f) => f.file.name);

      const attachments: { filename: string; size: number; text: string }[] = [];
      for (const pendingFile of sentFiles) {
        const body = await pendingFile.file.text().catch(() => null);
        if (body === null) {
          toast.error(`"${pendingFile.file.name}" could not be read. Attach it again.`);
          setInput(text);
          return;
        }
        attachments.push({ filename: pendingFile.file.name, size: pendingFile.file.size, text: body });
      }

      const history = messages.slice(-MAX_HISTORY).map((m) => ({ role: m.role, content: m.content }));
      history.push({ role: "user", content: text || "(files attached)" });

      const record: PendingRequest = {
        requestKey: uuid(),
        conversationId: conversation.current,
        payload: { instanceId: instanceId || undefined, messages: history, attachments },
        text,
        attachmentNames,
      };
      savePending(user?.id, record);
      setMessages((prev) => [
        ...prev,
        { id: newId(), role: "user", content: text || "Here are the files.", attachmentNames },
      ]);
      setInput("");
      await postRequest(record);
    } finally {
      sendingRef.current = false;
    }
  };

  /** Re-send a failed or stopped user message with a fresh request key. */
  const retryMessage = async (message: ChatMessage) => {
    const text = message.retryText?.trim();
    if (!text || pending || sendingRef.current || outOfMessages || aiUnavailable) return;
    if (input.trim() === text) setInput("");
    sendingRef.current = true;
    stopRequestedRef.current = false;
    try {
      const index = messages.findIndex((m) => m.id === message.id);
      const prior = messages.slice(0, index < 0 ? messages.length : index).slice(-MAX_HISTORY);
      const history = prior.map((m) => ({ role: m.role, content: m.content }));
      const last = history[history.length - 1];
      if (!last || last.role !== "user" || last.content !== text) history.push({ role: "user", content: text });
      const record: PendingRequest = {
        requestKey: uuid(),
        conversationId: conversation.current,
        retryOfId: message.id,
        payload: { instanceId: instanceId || undefined, messages: history, attachments: [] },
        text,
      };
      savePending(user?.id, record);
      await postRequest(record);
    } finally {
      sendingRef.current = false;
    }
  };

  // Recover work that outlived the page: an unfinished operation, or a result
  // that arrived while the app was closed.
  useEffect(() => {
    if (!user) return;
    const stored = loadPending(user.id);
    if (stored?.operationId) {
      void followOperation(stored.operationId, stored);
    } else if (stored?.payload) {
      void postRequest(stored);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id]);

  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    void api
      .get<{ operations: AiOperationDto[] }>(
        `/api/ai/operations?conversationId=${encodeURIComponent(conversation.current)}`,
      )
      .then((res) => {
        if (cancelled) return;
        const missing = res.operations
          .filter((op) => op.status !== "queued" && op.status !== "running")
          .reverse();
        if (missing.length === 0) return;
        setMessages((prev) => {
          const next = [...prev];
          for (const op of missing) {
            const id = `op-${op.id}`;
            if (next.some((m) => m.id === id)) continue;
            const outcome = op.result;
            if (op.status === "succeeded" && outcome) {
              next.push({ id, role: "assistant", content: outcome.reply, steps: op.steps, requestId: outcome.requestId });
            } else if (op.status === "failed") {
              next.push({
                id,
                role: "assistant",
                content: describeFailure(op.errorKind, op.error ?? "That request did not finish."),
                steps: op.steps,
                failed: true,
              });
            } else if (op.status === "canceled") {
              next.push({
                id,
                role: "assistant",
                content: op.partial?.trim() || "Generation stopped before an answer was written.",
                steps: op.steps,
                canceled: true,
              });
            }
          }
          return next;
        });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id]);

  const rate = async (message: ChatMessage, rating: "up" | "down") => {
    if (!message.requestId) return;
    const nextRating = message.rating === rating ? null : rating;
    setMessages((prev) => prev.map((m) => (m.id === message.id ? { ...m, rating: nextRating } : m)));
    try {
      await api.post("/api/ai/feedback", {
        requestId: message.requestId,
        rating: nextRating,
        tags: nextRating === "up" ? ["helpful"] : nextRating === "down" ? ["unhelpful"] : [],
      });
    } catch (err) {
      setMessages((prev) => prev.map((m) => (m.id === message.id ? { ...m, rating: message.rating } : m)));
      reportActionError(err, "Your rating could not be saved.");
    }
  };

  const overview = context?.overview;
  const roundsWithDraw = overview ? overview.rounds.filter((round) => round.drawStatus !== "none").length : 0;
  const progressPercent = overview && overview.rounds.length > 0 ? Math.round((roundsWithDraw / overview.rounds.length) * 100) : 0;
  const progressLabel = operation?.progress.at(-1)?.label ?? "Working";
  const stats = overview
    ? [
        ["Teams", overview.counts.teams],
        ["Adjudicators", overview.counts.adjudicators],
        ["Rooms", overview.counts.venues],
        ["Rounds", overview.counts.rounds],
        ["Motions", overview.counts.motions],
      ]
    : [];

  return (
    <div className="flex flex-col" style={{ height: "calc(var(--lintel-assistant-height, 100dvh) - 3.5rem)" }}>
      <header className="border-b border-line px-3 py-3 sm:px-4 md:px-6">
        <div className="mx-auto flex max-w-4xl flex-col gap-2 sm:flex-row sm:items-center">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <Sparkles className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
            <h1 className="text-sm font-semibold text-mist">Tournament assistant</h1>
            <Badge tone="info">runs your tournament</Badge>
            {status?.model ? (
              <span className="hidden text-[11px] text-faint sm:inline" title="Free Coarena model used for this conversation">
                {status.model}
              </span>
            ) : null}
          </div>
          <div className="flex w-full min-w-0 flex-col gap-1 sm:ml-auto sm:max-w-[280px]">
            <label className="sr-only" htmlFor="assistant-instance">
              Which tournament the conversation is about
            </label>
            <select
              id="assistant-instance"
              className="w-full rounded-md border border-line-strong bg-ink-900 px-2.5 py-1.5 text-xs text-mist focus:border-focus focus:outline-none"
              value={instanceId}
              onChange={(e) => setInstanceId(e.target.value)}
            >
              {instances.data?.instances?.length ? (
                instances.data.instances.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.name}
                  </option>
                ))
              ) : (
                <option value="">No tournament selected</option>
              )}
            </select>
            {usage && (
              <p className={`text-[11px] ${outOfMessages ? "text-amber-500" : "text-haze"}`}>
                {outOfMessages
                  ? `All ${usage.limit} messages used today. Reset ${usage.resetLabel}.`
                  : `${usage.remaining} of ${usage.limit} messages left today`}
              </p>
            )}
          </div>
        </div>
      </header>

      <div ref={scrollRef} onScroll={onScroll} className="relative min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-4 md:px-6">
        <div className="mx-auto flex max-w-4xl flex-col gap-3">
          {aiUnavailable ? <ErrorBanner message={status?.note ?? "The AI assistant is not available right now."} /> : null}
          {outOfMessages && !aiUnavailable ? (
            <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-500">
              You have used all {usage?.limit} AI messages for today. Your messages will reset at midnight ({usage?.resetLabel}).
              Everything else in Lintel still works.
            </div>
          ) : null}

          {selected ? (
            <section className="panel p-3 sm:p-4" aria-label="Tournament context">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="label-caps text-haze">Working on</div>
                  <div className="mt-0.5 truncate text-sm font-semibold text-mist">{selected.name}</div>
                </div>
                <div className="flex items-center gap-2">
                  {contextLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin text-haze" aria-hidden="true" /> : null}
                  <button
                    type="button"
                    onClick={refreshContext}
                    className="inline-flex items-center gap-1 rounded-md border border-line-strong bg-ink-850 px-2 py-1 text-[11px] text-haze hover:text-mist"
                    aria-label="Refresh tournament context"
                  >
                    <RefreshCw className="h-3 w-3" aria-hidden="true" /> Refresh
                  </button>
                </div>
              </div>

              {overview ? (
                <>
                  <div className="mt-3 grid grid-cols-3 gap-2 sm:grid-cols-5">
                    {stats.map(([label, value]) => (
                      <div key={String(label)} className="rounded-md border border-line bg-ink-900/60 px-2.5 py-2">
                        <div className="truncate text-[10px] uppercase tracking-wide text-haze">{label}</div>
                        <div className="mt-0.5 text-lg font-semibold leading-none text-mist">{value}</div>
                      </div>
                    ))}
                  </div>
                  <div className="mt-3">
                    <div className="flex items-center justify-between text-[11px] text-haze">
                      <span>Round progress</span>
                      <span>
                        {roundsWithDraw} of {overview.rounds.length} round{overview.rounds.length === 1 ? "" : "s"} with a draw
                      </span>
                    </div>
                    <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-ink-800" aria-hidden="true">
                      <div className="h-full rounded-full bg-signal transition-all" style={{ width: `${progressPercent}%` }} />
                    </div>
                    {overview.rounds.length > 0 ? (
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {overview.rounds.slice(0, 6).map((round) => (
                          <span
                            key={round.id}
                            className={`rounded border px-1.5 py-0.5 text-[10px] ${
                              round.drawStatus === "released"
                                ? "border-moss-600/40 bg-moss-600/10 text-moss-400"
                                : round.drawStatus === "none"
                                  ? "border-line bg-ink-900 text-haze"
                                  : "border-amber-500/35 bg-amber-500/5 text-amber-500"
                            }`}
                          >
                            {round.name}:{" "}
                            {round.drawStatus === "none" ? "no draw" : round.drawStatus === "released" ? "published" : "draft"}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <p className="mt-2 text-xs text-haze">No rounds exist yet. Ask me to create them.</p>
                    )}
                  </div>
                </>
              ) : contextError ? (
                <p className="mt-2 text-xs text-amber-500">
                  The tournament's live state could not be read: {contextError}
                </p>
              ) : (
                <p className="mt-2 text-xs text-haze">Reading the tournament's current teams, rounds and results…</p>
              )}

              {context?.recommendations && context.recommendations.length > 0 && (
                <div className="mt-3 border-t border-line pt-3">
                  <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wide text-haze">
                    <Lightbulb className="h-3.5 w-3.5 text-amber-500" aria-hidden="true" />
                    Needs attention ({context.recommendations.length})
                  </div>
                  <div className="mt-2 grid gap-2 sm:grid-cols-2">
                    {context.recommendations.slice(0, 4).map((item) => (
                      <div key={item.id} className={`rounded-md border px-2.5 py-2 ${severityTone(item.severity)}`}>
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="break-words text-xs font-medium text-mist">{item.title}</div>
                            <p className="mt-0.5 break-words text-[11px] leading-snug text-haze">{item.detail}</p>
                          </div>
                          {item.prompt ? (
                            <button
                              type="button"
                              onClick={() => {
                                setInput(item.prompt!);
                                textareaRef.current?.focus();
                              }}
                              className="shrink-0 rounded border border-line-strong bg-ink-850 px-1.5 py-0.5 text-[10px] text-mist hover:bg-ink-800"
                            >
                              Ask
                            </button>
                          ) : null}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </section>
          ) : null}

          {messages.length === 0 ? (
            <div className="panel p-4 sm:p-5">
              <div className="flex items-center gap-2 text-sm font-semibold text-mist">
                <Bot className="h-4 w-4 text-accent" aria-hidden="true" /> Tell me what you want to do
              </div>
              <p className="mt-2 text-[15px] leading-relaxed text-haze">
                I can create and manage tournaments, add institutions, teams and adjudicators, run rounds and draws,
                publish motions and show real standings. I read the tournament's live data before acting and ask before
                anything irreversible.
              </p>
              <div className="mt-3 grid gap-2 sm:grid-cols-2">
                {SUGGESTIONS.map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => {
                      setInput(s);
                      textareaRef.current?.focus();
                    }}
                    className="rounded-md border border-line bg-ink-900 px-3 py-2.5 text-left text-sm text-haze hover:border-line-strong hover:text-mist"
                  >
                    {s}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {messages.map((m) => (
            <MessageBubble
              key={m.id}
              message={m}
              onRate={(rating) => void rate(m, rating)}
              onRetry={() => void retryMessage(m)}
              retryBusy={pending}
            />
          ))}

          {pending ? (
            <div className="flex gap-2">
              <span className="mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-full border border-signal/25 bg-signal/10">
                <Bot className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
              </span>
              <div className="min-w-0 flex-1 rounded-xl border border-line bg-ink-900/60 px-3.5 py-3">
                {partial.trim() ? (
                  <Markdown text={partial} />
                ) : (
                  <div className="flex items-center gap-2 text-sm text-haze">
                    <Loader2 className="h-4 w-4 animate-spin text-accent" aria-hidden="true" />
                    {progressLabel} — this keeps running if you close the app.
                  </div>
                )}
                <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-faint">
                  <span className="inline-flex items-center gap-1.5">
                    <Loader2 className="h-3 w-3 animate-spin text-accent" aria-hidden="true" />
                    {partial.trim() ? "Generating" : progressLabel}
                    <TypingDots />
                  </span>
                  <button
                    type="button"
                    onClick={() => void stopGeneration()}
                    className="ml-auto inline-flex items-center gap-1 rounded-md border border-line-strong bg-ink-850 px-2 py-1 text-[11px] text-mist hover:bg-ink-800"
                  >
                    <X className="h-3 w-3" aria-hidden="true" /> Stop
                  </button>
                </div>
                {operation && operation.steps.length > 0 ? <ActionSteps steps={operation.steps} /> : null}
              </div>
            </div>
          ) : null}

          {showJump ? (
            <button
              type="button"
              onClick={scrollToBottom}
              className="sticky bottom-2 mx-auto rounded-full border border-line-strong bg-ink-850 px-3 py-1.5 text-xs text-mist shadow-lg hover:bg-ink-800"
            >
              Jump to latest
            </button>
          ) : null}
        </div>
      </div>

      <div className="border-t border-line bg-ink-950/90 px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3 sm:px-4 md:px-6">
        <div className="mx-auto max-w-4xl">
          {files.length > 0 ? (
            <div className="mb-2 flex flex-wrap gap-2">
              {files.map((f) => (
                <span
                  key={f.id}
                  className="flex min-w-0 max-w-full items-center gap-1 rounded-md border border-line bg-ink-900 px-2 py-1 text-xs text-haze"
                >
                  <FileText className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span className="max-w-[200px] truncate">{f.file.name}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${f.file.name}`}
                    className="rounded p-0.5 hover:bg-ink-800"
                    onClick={() => setFiles((prev) => prev.filter((p) => p.id !== f.id))}
                  >
                    <X className="h-3 w-3" aria-hidden="true" />
                  </button>
                </span>
              ))}
            </div>
          ) : null}
          <div className="flex items-end gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept=".csv,.txt,.md,text/csv,text/plain"
              multiple
              className="hidden"
              onChange={(e) => {
                addFiles(e.target.files);
                e.target.value = "";
              }}
            />
            <button
              type="button"
              className="grid h-11 w-11 shrink-0 place-items-center rounded-md border border-line-strong bg-ink-850 text-haze hover:bg-ink-800 hover:text-mist disabled:opacity-40"
              aria-label="Attach files"
              onClick={() => fileInputRef.current?.click()}
              disabled={pending || outOfMessages || aiUnavailable}
            >
              <Paperclip className="h-4 w-4" aria-hidden="true" />
            </button>
            <textarea
              ref={textareaRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  if (!pending) void send();
                }
              }}
              rows={1}
              maxLength={8000}
              placeholder={
                outOfMessages
                  ? "Daily limit reached"
                  : pending
                    ? "Generating… use Stop to end it"
                    : selected
                      ? `Ask about ${selected.name}, or anything else I can do`
                      : "Ask me to create or manage a tournament"
              }
              aria-label="Message the assistant"
              disabled={aiUnavailable || outOfMessages}
              className="min-h-[2.75rem] min-w-0 flex-1 resize-none rounded-md border border-line-strong bg-ink-900 px-3 py-2.5 text-[15px] text-mist placeholder:text-faint focus:border-focus focus:outline-none disabled:opacity-50 sm:text-sm"
            />
            {pending ? (
              <button
                type="button"
                onClick={() => void stopGeneration()}
                aria-label="Stop generating"
                className="grid h-11 shrink-0 place-items-center rounded-md border border-line-strong bg-ink-850 px-3 text-xs font-medium text-mist hover:bg-ink-800"
              >
                <span className="inline-flex items-center gap-1">
                  <X className="h-4 w-4" aria-hidden="true" /> Stop
                </span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void send()}
                disabled={(!input.trim() && files.length === 0) || outOfMessages || aiUnavailable}
                aria-label="Send message"
                className="grid h-11 w-11 shrink-0 place-items-center rounded-md border border-primary bg-primary text-on-primary hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-40"
              >
                <ArrowUp className="h-4 w-4" aria-hidden="true" />
              </button>
            )}
          </div>
          <p className="mt-1.5 text-[11px] text-faint">
            The assistant reads the tournament's live data and verifies every change. It never carries out actions that
            are not allowed for your account.
          </p>
        </div>
      </div>
    </div>
  );
}
