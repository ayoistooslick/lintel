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
} from "lucide-react";
import { api, useApi, ApiError } from "../lib/api";
import { useAuth } from "../lib/auth";
import { Badge, ErrorBanner } from "../components/ui";
import type { AiUsageDto, InstanceDto } from "../shared/types";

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

interface ChatResponse {
  reply: string;
  steps?: Step[];
  requestId?: string;
  usage?: AiUsageDto;
  usageNote?: string;
  attachments?: AttachmentSummary[];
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
  "Show me the tournaments I currently have.",
  "Create a five-round tournament called Regent Debate Championship.",
  "Here is my teams and speakers list. Add it to my tournament.",
  "Set the minimum speaker score to 70 and show me what changed.",
];

function storageKey(userId: string | undefined): string {
  return `${HISTORY_KEY_PREFIX}${userId ?? "anon"}`;
}

function newId(): string {
  return `m${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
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
  const { user, setUser } = useAuth();
  const [instanceId, setInstanceId] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>(() => loadHistory(user?.id));
  const [input, setInput] = useState("");
  const [pending, setPending] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [files, setFiles] = useState<PendingFile[]>([]);
  const [lastUsage, setLastUsage] = useState<AiUsageDto | null>(null);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const timezoneSynced = useRef(false);

  const instances = useApi<{ instances: InstanceDto[] }>("/api/instances");
  const ai = useApi<AiStatus>("/api/ai/status");

  // Signing in as a different person must not show the previous person's chat.
  useEffect(() => {
    setMessages(loadHistory(user?.id));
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
    setFileError(null);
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
    if (error) setFileError(error);
    if (next.length > 0) setFiles((prev) => [...prev, ...next]);
  };

  const send = async () => {
    const text = input.trim();
    if ((!text && files.length === 0) || pending || outOfMessages || aiUnavailable) return;
    setFileError(null);
    setFeedbackError(null);
    const sentFiles = files;
    const attachmentNames = sentFiles.map((f) => f.file.name);
    setMessages((prev) => [
      ...prev,
      { id: newId(), role: "user", content: text || "Here are the files.", attachmentNames },
    ]);
    setInput("");
    setPending(true);

    // The browser sends the exact bytes it was given; the server stores the
    // whole file and gives the model a summary plus an upload id.
    const attachments: { filename: string; size: number; text: string }[] = [];
    for (const pendingFile of sentFiles) {
      const body = await pendingFile.file.text().catch(() => null);
      if (body === null) {
        setFileError(`"${pendingFile.file.name}" could not be read. Attach it again.`);
        setPending(false);
        setInput(text);
        return;
      }
      attachments.push({ filename: pendingFile.file.name, size: pendingFile.file.size, text: body });
    }

    const history = messages.slice(-MAX_HISTORY).map((m) => ({ role: m.role, content: m.content }));
    history.push({ role: "user", content: text || "(files attached)" });

    try {
      const res = await api.post<ChatResponse>("/api/ai/chat", {
        instanceId: instanceId || undefined,
        messages: history,
        attachments,
      });
      setMessages((prev) => [
        ...prev,
        {
          id: newId(),
          role: "assistant",
          content: res.reply,
          steps: res.steps ?? [],
          requestId: res.requestId,
          attachmentSummary: res.attachments,
        },
      ]);
      setFiles([]);
      if (res.usage) setLastUsage(res.usage);
      instances.refresh();
    } catch (err) {
      const message = err instanceof ApiError ? err.message : err instanceof Error ? err.message : String(err);
      // Keep the person's words and files so nothing has to be retyped.
      setInput(text);
      setFiles(sentFiles);
      setMessages((prev) => [
        ...prev,
        {
          id: newId(),
          role: "assistant",
          content:
            err instanceof ApiError && err.code === "rate_limited"
              ? message
              : `${message} Your message was not lost — it is still in the box, so you can try again.`,
          failed: true,
        },
      ]);
      if (err instanceof ApiError && err.details && typeof err.details === "object" && "usage" in err.details) {
        setLastUsage((err.details as { usage: AiUsageDto }).usage);
      }
      ai.refresh();
      instances.refresh();
    } finally {
      setPending(false);
    }
  };

  const rate = async (message: ChatMessage, rating: "up" | "down") => {
    if (!message.requestId) return;
    setFeedbackError(null);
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
      setFeedbackError(err instanceof ApiError ? err.message : "Your rating could not be saved.");
    }
  };

  return (
    <div className="flex h-[calc(100dvh-3.5rem)] flex-col">
      <header className="border-b border-line px-3 py-3 sm:px-4 md:px-6">
        <div className="mx-auto flex max-w-3xl flex-col gap-2 sm:flex-row sm:items-center">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <Sparkles className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
            <h1 className="text-sm font-semibold text-mist">Tournament Assistant</h1>
            <Badge tone="info">plain-language help</Badge>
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
          {feedbackError ? <ErrorBanner message={feedbackError} /> : null}

          {messages.length === 0 ? (
            <div className="panel p-4 sm:p-5">
              <div className="flex items-center gap-2 text-sm font-semibold text-mist">
                <Bot className="h-4 w-4 text-accent" aria-hidden="true" /> Tell me what you want to do
              </div>
              <p className="mt-2 text-[15px] leading-relaxed text-haze">
                I can create tournaments, find them by name, add teams and speakers from a file, change settings,
                check whether a tournament is working, and make backups. A new tournament starts empty — that is
                normal. You can also add people and rounds inside Tabbycat itself.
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
            <div className="flex items-center gap-2 text-sm text-haze">
              <Loader2 className="h-4 w-4 animate-spin text-accent" aria-hidden="true" />
              Working — creating a tournament, importing files and backups can take a minute…
            </div>
          ) : null}

          {fileError ? <ErrorBanner message={fileError} /> : null}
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
