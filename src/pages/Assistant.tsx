import { useEffect, useRef, useState } from "react";
import {
  ArrowUp,
  Bot,
  Check,
  FileText,
  Loader2,
  Paperclip,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
  TriangleAlert,
  User,
  X,
} from "../components/icons";
import { api, useApi, ApiError } from "../lib/api";
import { useAuth } from "../lib/auth";
import { Badge, ErrorBanner } from "../components/ui";
import { toast, reportActionError } from "../components/Toast";
import type { AiErrorKind, AiOperationDto, AiUsageDto, InstanceDto } from "../shared/types";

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
  requestId?: string;
  attachmentNames?: string[];
  attachmentSummary?: AttachmentSummary[];
  rating?: "up" | "down" | null;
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

/**
 * A request that has been sent but not yet answered. It is stored before the
 * network call, so closing the tab, locking the phone or losing the connection
 * leaves enough behind to recover the same operation instead of starting a new
 * one.
 */
interface PendingRequest {
  requestKey: string;
  conversationId: string;
  operationId?: string;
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
  usage: AiUsageDto;
  limits: { dailyMessages: number; maxAttachments: number; maxAttachmentBytes: number };
}

const MAX_HISTORY = 20;
const HISTORY_KEY_PREFIX = "lintel-chat:";

const SUGGESTIONS = [
  "Prepare everything for Round 1.",
  "Add the motion and its info slide for this round.",
  "What is missing before we can make the draw?",
  "Show me the current standings.",
  "Why is the public motions page not opening?",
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

/**
 * One conversation per account, kept across reloads. The server groups
 * operations by it, so a result produced while the app was closed can be found
 * again.
 */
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

/** Plain-language explanation for each way an operation can stop. */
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
  const [files, setFiles] = useState<PendingFile[]>([]);
  const [lastUsage, setLastUsage] = useState<AiUsageDto | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const timezoneSynced = useRef(false);
  // A stable conversation id groups operations on the server, so a result can
  // be recovered after the app was closed.
  const conversation = useRef(conversationId(user?.id));
  const following = useRef<string | null>(null);

  const instances = useApi<{ instances: InstanceDto[] }>("/api/instances");
  const ai = useApi<AiStatus>("/api/ai/status");

  // Signing in as a different person must not show the previous person's chat.
  useEffect(() => {
    setMessages(loadHistory(user?.id));
    conversation.current = conversationId(user?.id);
    setOperation(null);
    following.current = null;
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

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, pending]);

  // The daily limit resets at midnight in the person's own timezone. Record the
  // browser's timezone once if the account has none yet, then re-read usage.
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
        /* the server keeps a sensible default; this is not worth interrupting chat */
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

  /** Show a settled operation as a chat message, exactly once. */
  const applyFinished = (op: AiOperationDto, meta?: PendingRequest) => {
    const result = op.result;
    if (op.status === "succeeded" && result) {
      setMessages((prev) =>
        prev.some((m) => m.id === `op-${op.id}`)
          ? prev
          : [
              ...prev,
              {
                id: `op-${op.id}`,
                role: "assistant",
                content: result.reply,
                steps: op.steps,
                requestId: result.requestId,
                attachmentSummary: result.attachments,
              },
            ],
      );
      setFiles([]);
    } else if (op.status === "failed") {
      const message = describeFailure(op.errorKind, op.error ?? "The assistant could not finish this request.");
      setMessages((prev) =>
        prev.some((m) => m.id === `op-${op.id}`)
          ? prev
          : [...prev, { id: `op-${op.id}`, role: "assistant", content: message, steps: op.steps, failed: true }],
      );
      // Nothing is lost: what the person typed stays in the box, and sending it
      // again reuses the same operation instead of acting twice.
      if (meta?.text) setInput(meta.text);
    }
    setOperation(op);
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
  };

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
        if (res.operation.status !== "running" && res.operation.status !== "queued") {
          applyFinished(res.operation, meta);
          return;
        }
      } catch {
        failures += 1;
        if (failures >= 5) setOperation((prev) => prev);
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  };

  /** Send (or re-send with the same key) a request and follow it. */
  const postRequest = async (record: PendingRequest) => {
    setPending(true);
    setOperation(null);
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
      await followOperation(res.operation.id, record);
    } catch (err) {
      const apiError = err instanceof ApiError ? err : null;
      const kind = (apiError?.code === "rate_limited" ? null : apiError?.code ?? "network") as AiErrorKind | null;
      // Keep the request so a retry reuses the same key: a tournament created
      // before the connection dropped is not created a second time.
      savePending(user?.id, record);
      setMessages((prev) => [
        ...prev,
        {
          id: newId(),
          role: "assistant",
          content: describeFailure(kind, apiError?.message ?? "The message could not be sent. It is still in the box."),
          failed: true,
        },
      ]);
      if (record.text) setInput(record.text);
      setPending(false);
    }
  };

  const send = async () => {
    const text = input.trim();
    if ((!text && files.length === 0) || pending || outOfMessages || aiUnavailable) return;
    const sentFiles = files;
    const attachmentNames = sentFiles.map((f) => f.file.name);

    // The browser sends the exact bytes it was given; the server stores the
    // whole file and gives the model a summary plus an upload id.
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
    // Saved before the network call: a reload mid-send resumes this request.
    savePending(user?.id, record);
    setMessages((prev) => [
      ...prev,
      { id: newId(), role: "user", content: text || "Here are the files.", attachmentNames },
    ]);
    setInput("");
    await postRequest(record);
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
          .filter((op) => op.status === "succeeded" || op.status === "failed")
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

  return (
    <div className="flex flex-col" style={{ height: "calc(var(--lintel-assistant-height, 100dvh) - 3.5rem)" }}>
      <header className="border-b border-line px-3 py-3 sm:px-4 md:px-6">
        <div className="mx-auto flex max-w-3xl flex-col gap-2 sm:flex-row sm:items-center">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <Sparkles className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
            <h1 className="text-sm font-semibold text-mist">Tournament assistant</h1>
            <Badge tone="info">ask in plain words</Badge>
          </div>
          <div className="flex w-full min-w-0 flex-col gap-1 sm:ml-auto sm:max-w-[260px]">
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

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-4 md:px-6">
        <div className="mx-auto flex max-w-3xl flex-col gap-3">
          {aiUnavailable ? <ErrorBanner message={status?.note ?? "The AI assistant is not available right now."} /> : null}
          {outOfMessages && !aiUnavailable ? (
            <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-500">
              You have used all {usage?.limit} AI messages for today. Your messages will reset at midnight ({usage?.resetLabel}).
              Everything else in Lintel still works.
            </div>
          ) : null}

          {messages.length === 0 ? (
            <div className="panel p-4 sm:p-5">
              <div className="flex items-center gap-2 text-sm font-semibold text-mist">
                <Bot className="h-4 w-4 text-accent" aria-hidden="true" /> Tell me what you want to do
              </div>
              <p className="mt-2 text-[15px] leading-relaxed text-haze">
                I can set up rounds, motions, draws and results, add people from a file, change settings, check problems
                and make backups. Ask in your own words.
              </p>
              <div className="mt-3 flex flex-col gap-2">
                {SUGGESTIONS.map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => setInput(s)}
                    className="rounded-md border border-line bg-ink-900 px-3 py-2.5 text-left text-[15px] text-haze hover:border-line-strong hover:text-mist"
                  >
                    {s}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {messages.map((m) => (
            <MessageBubble key={m.id} message={m} onRate={(rating) => void rate(m, rating)} />
          ))}

          {pending ? (
            <div className="flex flex-col gap-1 text-sm text-haze">
              <div className="flex items-center gap-2">
                <Loader2 className="h-4 w-4 animate-spin text-accent" aria-hidden="true" />
                {operation?.progress.at(-1)?.label ?? "Working"} — this keeps running if you close the app.
              </div>
              {operation && operation.steps.length > 0 ? (
                <p className="pl-6 text-xs text-faint">
                  {operation.steps.filter((s) => s.ok).map((s) => s.summary).join(" · ")}
                </p>
              ) : null}
            </div>
          ) : null}

        </div>
      </div>

      <div className="border-t border-line bg-ink-950/90 px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3 sm:px-4 md:px-6">
        <div className="mx-auto max-w-3xl">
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
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void send();
                }
              }}
              rows={1}
              maxLength={8000}
              placeholder={
                outOfMessages
                  ? "Daily limit reached"
                  : selected
                    ? `Ask about ${selected.name}, or anything else I can do`
                    : "Ask me to create or manage a tournament"
              }
              aria-label="Message the assistant"
              disabled={outOfMessages || aiUnavailable}
              className="max-h-40 min-h-11 min-w-0 flex-1 resize-none rounded-md border border-line-strong bg-ink-900 px-3 py-2.5 text-base text-mist placeholder:text-faint focus:border-focus focus:outline-none disabled:opacity-60"
            />
            <button
              type="button"
              className="grid h-11 w-11 shrink-0 place-items-center rounded-md border border-primary bg-primary text-on-primary disabled:opacity-40"
              aria-label="Send message"
              onClick={() => void send()}
              disabled={pending || (input.trim().length === 0 && files.length === 0) || aiUnavailable || outOfMessages}
            >
              {pending ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <ArrowUp className="h-4 w-4" aria-hidden="true" />
              )}
            </button>
          </div>
          <p className="mt-1.5 hidden text-[11px] text-faint sm:block">
            Attach .csv, .txt or .md files up to {Math.round(maxFileBytes / 1024)} KB each. Attached files are checked
            in full before anything is imported, and every change is verified against your tournament.
          </p>
        </div>
      </div>
    </div>
  );
}

function MessageBubble({ message, onRate }: { message: ChatMessage; onRate: (rating: "up" | "down") => void }) {
  const isUser = message.role === "user";
  return (
    <div className={`flex min-w-0 gap-2 sm:gap-2.5 ${isUser ? "flex-row-reverse" : ""}`}>
      <span
        className={`mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-full border ${
          isUser ? "border-line bg-ink-800" : "border-accent/30 bg-accent/10"
        }`}
        aria-hidden="true"
      >
        {isUser ? <User className="h-3.5 w-3.5 text-haze" /> : <Bot className="h-3.5 w-3.5 text-accent" />}
      </span>
      <div className={`min-w-0 max-w-[calc(100%-2.25rem)] ${isUser ? "text-right" : ""}`}>
        <div
          className={`whitespace-pre-wrap break-words rounded-2xl border px-3.5 py-2.5 text-[15px] leading-relaxed ${
            isUser
              ? "border-line-strong bg-ink-800 text-mist"
              : message.failed
                ? "border-rose-600/40 bg-rose-600/10 text-rose-500"
                : "border-line bg-ink-900 text-haze"
          }`}
        >
          {message.content}
        </div>
        {message.attachmentNames && message.attachmentNames.length > 0 ? (
          <div className="mt-1.5 flex flex-wrap justify-end gap-1.5">
            {message.attachmentNames.map((name) => (
              <span
                key={name}
                className="inline-flex max-w-full items-center gap-1 rounded-full border border-line px-2 py-0.5 text-[11px] text-haze"
              >
                <FileText className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="max-w-[180px] truncate">{name}</span>
              </span>
            ))}
          </div>
        ) : null}
        {message.attachmentSummary && message.attachmentSummary.length > 0 ? (
          <div className="mt-1.5 space-y-1">
            {message.attachmentSummary.map((file) => (
              <div key={file.filename} className="text-[11px] text-haze">
                {file.filename}: {file.rows} row(s), {file.kind ? `read as ${file.kind.replace(/_/g, " ")}` : "not recognised"}
                {file.problems > 0 ? `, ${file.problems} problem(s)` : ""}
                {file.duplicate ? " (already attached earlier)" : ""}
              </div>
            ))}
          </div>
        ) : null}
        {message.steps && message.steps.length > 0 ? (
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {message.steps.map((s, i) => (
              <span
                key={i}
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] ${
                  s.ok
                    ? "border-moss-600/30 bg-moss-600/10 text-moss-500"
                    : "border-amber-400/30 bg-amber-400/10 text-amber-500"
                }`}
              >
                {s.ok ? <Check className="h-3 w-3" aria-hidden="true" /> : <TriangleAlert className="h-3 w-3" aria-hidden="true" />}
                {s.summary}
              </span>
            ))}
          </div>
        ) : null}
        {!isUser && !message.failed && message.requestId ? (
          <div className="mt-1.5 flex items-center gap-1 text-haze">
            <span className="mr-1 text-[11px]">Was this helpful?</span>
            <button
              type="button"
              aria-label="This reply was helpful"
              aria-pressed={message.rating === "up"}
              className={`rounded p-1 hover:bg-ink-800 ${message.rating === "up" ? "text-moss-500" : ""}`}
              onClick={() => onRate("up")}
            >
              <ThumbsUp className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              aria-label="This reply was not helpful"
              aria-pressed={message.rating === "down"}
              className={`rounded p-1 hover:bg-ink-800 ${message.rating === "down" ? "text-rose-500" : ""}`}
              onClick={() => onRate("down")}
            >
              <ThumbsDown className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
