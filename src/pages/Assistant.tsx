import { useEffect, useRef, useState } from "react";
import { ArrowUp, Bot, Check, FileText, Loader2, Paperclip, Sparkles, TriangleAlert, User, X } from "lucide-react";
import { api, useApi, ApiError } from "../lib/api";
import { useAuth } from "../lib/auth";
import { Badge, ErrorBanner } from "../components/ui";
import type { InstanceDto } from "../shared/types";

interface Step {
  tool: string;
  summary: string;
  ok: boolean;
}

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  steps?: Step[];
  failed?: boolean;
}

interface PendingFile {
  file: File;
  id: string;
}

interface ChatResponse {
  reply: string;
  steps?: Step[];
}

const MAX_FILE_BYTES = 512 * 1024;
const MAX_FILES = 4;
const MAX_HISTORY = 20;
const HISTORY_KEY_PREFIX = "lintel-chat:";

const SUGGESTIONS = [
  "Launch a 5-round tournament called Regional Open 2026",
  "Show my tournaments and check their health",
  "Here is my teams and speakers list — import it for me",
  "What are the current score settings, and set the minimum to 70?",
];

function storageKey(userId: string | undefined): string {
  return `${HISTORY_KEY_PREFIX}${userId ?? "anon"}`;
}

function loadHistory(userId: string | undefined): ChatMessage[] {
  try {
    const raw = localStorage.getItem(storageKey(userId));
    return raw ? (JSON.parse(raw) as ChatMessage[]) : [];
  } catch {
    return [];
  }
}

function newId(): string {
  return `m${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
}

function readableName(file: File): boolean {
  return /\.(csv|txt|md)$/i.test(file.name);
}

export function AssistantPage() {
  const { user } = useAuth();
  const [instanceId, setInstanceId] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>(() => loadHistory(user?.id));
  const [input, setInput] = useState("");
  const [pending, setPending] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [files, setFiles] = useState<PendingFile[]>([]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const instances = useApi<{ instances: InstanceDto[] }>("/api/instances");
  const ai = useApi<{ available: boolean; note?: string }>("/api/ai/status");

  // Signing in as a different person must not show the previous user's chat.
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

  const selected = instances.data?.instances?.find((i) => i.id === instanceId);

  const addFiles = (list: FileList | null) => {
    if (!list) return;
    setFileError(null);
    const next: PendingFile[] = [];
    for (const file of Array.from(list)) {
      if (file.size === 0) continue;
      if (file.size > MAX_FILE_BYTES) {
        setFileError(`"${file.name}" is too large for chat (${Math.round(file.size / 1024)} KB). Keep files under ${MAX_FILE_BYTES / 1024} KB.`);
        continue;
      }
      if (!readableName(file)) {
        setFileError(`"${file.name}" cannot be read in chat. Use .csv, .txt or .md files.`);
        continue;
      }
      if (next.length + files.length >= MAX_FILES) {
        setFileError(`Up to ${MAX_FILES} files per message.`);
        break;
      }
      next.push({ file, id: newId() });
    }
    if (next.length > 0) setFiles((prev) => [...prev, ...next]);
  };

  const send = async () => {
    const text = input.trim();
    if ((!text && files.length === 0) || pending) return;
    if (ai.data && !ai.data.available) return; // banner explains why
    setFileError(null);
    setMessages((prev) => [...prev, { id: newId(), role: "user", content: text || "(files attached)" }]);
    setInput("");
    setPending(true);

    // Read file contents on the client; the server only ever receives the same
    // JSON body, so no second upload flow can drift from what the user saw.
    const attachments: { filename: string; size: number; text?: string }[] = [];
    for (const pendingFile of files) {
      const text2 = await pendingFile.file.text().catch(() => undefined);
      attachments.push({ filename: pendingFile.file.name, size: pendingFile.file.size, text: text2 });
    }
    setFiles([]);

    const history = messages.slice(-MAX_HISTORY).map((m) => ({ role: m.role, content: m.content }));
    history.push({ role: "user", content: text || "(files attached)" });

    try {
      const res = await api.post<ChatResponse>("/api/ai/chat", {
        instanceId: instanceId || undefined,
        messages: history,
        attachments,
      });
      setMessages((prev) => [...prev, { id: newId(), role: "assistant", content: res.reply, steps: res.steps ?? [] }]);
      instances.refresh();
    } catch (err) {
      const message = err instanceof ApiError ? err.message : err instanceof Error ? err.message : String(err);
      setMessages((prev) => [...prev, { id: newId(), role: "assistant", content: message, failed: true }]);
      instances.refresh();
    } finally {
      setPending(false);
    }
  };

  const aiUnavailable = Boolean(ai.data && !ai.data.available && !ai.loading);

  return (
    <div className="flex h-[calc(100dvh-3.5rem)] flex-col">
      <header className="border-b border-line px-4 py-3 md:px-6">
        <div className="mx-auto flex max-w-3xl flex-wrap items-center gap-2">
          <Sparkles className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
          <h1 className="text-sm font-semibold text-mist">Tournament Assistant</h1>
          <Badge tone="info">runs tournaments with you</Badge>
          <div className="ml-auto min-w-[190px] max-w-full">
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
                    {i.name} · {i.status}
                  </option>
                ))
              ) : (
                <option value="">No tournament selected</option>
              )}
            </select>
          </div>
        </div>
      </header>

      <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-4 md:px-6">
        <div className="mx-auto flex max-w-3xl flex-col gap-3">
          {aiUnavailable ? (
            <ErrorBanner message={ai.data?.note ?? "The AI assistant is not configured on this server."} />
          ) : null}

          {messages.length === 0 ? (
            <div className="panel p-5">
              <div className="flex items-center gap-2 text-sm font-semibold text-mist">
                <Bot className="h-4 w-4 text-accent" aria-hidden="true" /> Ask me to run your tournament
              </div>
              <p className="mt-2 text-[15px] leading-relaxed text-haze">
                I can create tournaments, import teams, speakers, adjudicators and venues from CSVs you paste or
                attach, change settings on the live tournament, run health checks, and take verified backups.
                Deletes, restores and version upgrades stay on the Hosting and Maintenance pages on purpose.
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
            <MessageBubble key={m.id} message={m} />
          ))}

          {pending ? (
            <Spinner label="Working — deployments, imports and backups can take a minute…" />
          ) : null}

          {fileError ? <ErrorBanner message={fileError} /> : null}
        </div>
      </div>

      <div className="border-t border-line bg-ink-950/90 px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3 backdrop-blur md:px-6">
        <div className="mx-auto max-w-3xl">
          {files.length > 0 ? (
            <div className="mb-2 flex flex-wrap gap-2">
              {files.map((f) => (
                <span key={f.id} className="flex items-center gap-1 rounded-md border border-line bg-ink-900 px-2 py-1 text-xs text-haze">
                  <FileText className="h-3 w-3" aria-hidden="true" />
                  <span className="max-w-[160px] truncate">{f.file.name}</span>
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
              disabled={pending}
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
              placeholder={selected ? `Ask about ${selected.name} — or anything else I can run` : "Ask me to create or manage a tournament"}
              aria-label="Message the assistant"
              className="max-h-40 min-h-11 flex-1 resize-none rounded-md border border-line-strong bg-ink-900 px-3 py-2.5 text-base text-mist placeholder:text-faint focus:border-focus focus:outline-none"
            />
            <button
              type="button"
              className="grid h-11 w-11 shrink-0 place-items-center rounded-md border border-primary bg-primary text-on-primary disabled:opacity-40"
              aria-label="Send message"
              onClick={() => void send()}
              disabled={pending || (input.trim().length === 0 && files.length === 0) || aiUnavailable}
            >
              {pending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <ArrowUp className="h-4 w-4" aria-hidden="true" />}
            </button>
          </div>
          <p className="mt-1.5 hidden text-[11px] text-faint sm:block">
            Attach .csv, .txt or .md files up to 512 KB each. Every change is validated against your tournament
            before anything is written.
          </p>
        </div>
      </div>
    </div>
  );
}

function MessageBubble({ message }: { message: ChatMessage }) {
  const isUser = message.role === "user";
  return (
    <div className={`flex gap-2.5 ${isUser ? "flex-row-reverse" : ""}`}>
      <span
        className={`mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-full border ${
          isUser ? "border-line bg-ink-800" : "border-accent/30 bg-accent/10"
        }`}
        aria-hidden="true"
      >
        {isUser ? <User className="h-3.5 w-3.5 text-haze" /> : <Bot className="h-3.5 w-3.5 text-accent" />}
      </span>
      <div className={`min-w-0 max-w-[85%] ${isUser ? "text-right" : ""}`}>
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
        {message.steps && message.steps.length > 0 ? (
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {message.steps.map((s, i) => (
              <span
                key={i}
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] ${
                  s.ok ? "border-moss-600/30 bg-moss-600/10 text-moss-500" : "border-amber-400/30 bg-amber-400/10 text-amber-500"
                }`}
              >
                {s.ok ? <Check className="h-3 w-3" aria-hidden="true" /> : <TriangleAlert className="h-3 w-3" aria-hidden="true" />}
                {s.summary}
              </span>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function Spinner({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-2 text-sm text-haze">
      <Loader2 className="h-4 w-4 animate-spin text-accent" aria-hidden="true" />
      {label}
    </div>
  );
}
