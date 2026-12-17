import { useId, useState } from "react";
import type { ButtonHTMLAttributes, HTMLAttributes, InputHTMLAttributes, ReactNode, SelectHTMLAttributes, TextareaHTMLAttributes } from "react";
import { Eye, EyeOff, Loader2, TriangleAlert, X } from "lucide-react";

export function Button({
  variant = "primary",
  size = "md",
  className = "",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "secondary" | "ghost" | "danger"; size?: "sm" | "md" }) {
  const variants: Record<string, string> = {
    primary:
      "bg-primary text-on-primary hover:bg-primary-hover border border-primary disabled:opacity-50",
    secondary: "bg-ink-750 text-mist hover:bg-ink-700 border border-line-strong disabled:opacity-50",
    ghost: "bg-transparent text-haze hover:text-mist hover:bg-ink-800 border border-transparent disabled:opacity-50",
    danger: "bg-rose-600/15 text-rose-500 hover:bg-rose-600/25 border border-rose-600/40 disabled:opacity-50",
  };
  const sizes: Record<string, string> = { sm: "text-xs px-2.5 py-1.5", md: "text-sm px-3.5 py-2" };
  return (
    <button
      className={`inline-flex items-center justify-center gap-1.5 rounded-md font-medium transition-colors ${variants[variant]} ${sizes[size]} ${className}`}
      {...props}
    />
  );
}

export function Card({ title, actions, children, className = "", ...rest }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string } & Omit<HTMLAttributes<HTMLElement>, "title">) {
  return (
    <section className={`panel min-w-0 p-4 sm:p-5 ${className}`} {...rest}>
      {(title || actions) && (
        <header className="mb-4 flex min-w-0 flex-wrap items-center justify-between gap-2">
          {typeof title === "string" ? (
            <h2 className="min-w-0 break-words text-sm font-semibold text-mist">{title}</h2>
          ) : (
            title
          )}
          {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

const badgeTones: Record<string, string> = {
  neutral: "bg-ink-750 text-haze border-line-strong",
  info: "bg-info/10 text-info border-info/30",
  success: "bg-moss-500/10 text-moss-500 border-moss-500/30",
  warning: "bg-amber-400/10 text-amber-500 border-amber-400/30",
  danger: "bg-rose-500/10 text-rose-500 border-rose-500/30",
};

export function Badge({ tone = "neutral", children, className = "" }: { tone?: keyof typeof badgeTones; children: ReactNode; className?: string }) {
  return (
    <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${badgeTones[tone]} ${className}`}>
      {children}
    </span>
  );
}

export function Input(props: InputHTMLAttributes<HTMLInputElement>) {
  const { className = "", ...rest } = props;
  return (
    <input
      className={`w-full rounded-md border border-line-strong bg-ink-900 px-3 py-2 text-sm text-mist placeholder:text-faint focus:border-focus focus:outline-none ${className}`}
      {...rest}
    />
  );
}

export function PasswordInput({ className = "", ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  const [visible, setVisible] = useState(false);
  const id = useId();
  return (
    <div className="relative">
      <input
        id={id}
        {...rest}
        type={visible ? "text" : "password"}
        className={`w-full rounded-md border border-line-strong bg-ink-900 px-3 py-2 pr-10 text-sm text-mist placeholder:text-faint focus:border-focus focus:outline-none ${className}`}
      />
      <button
        type="button"
        className="absolute inset-y-0 right-0 flex w-10 items-center justify-center rounded-r-md text-haze transition-colors hover:text-mist focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus"
        onClick={() => setVisible((value) => !value)}
        aria-label={visible ? "Hide password" : "Show password"}
        aria-controls={id}
        aria-pressed={visible}
        title={visible ? "Hide password" : "Show password"}
      >
        {visible ? <EyeOff className="h-4 w-4" aria-hidden="true" /> : <Eye className="h-4 w-4" aria-hidden="true" />}
      </button>
    </div>
  );
}

export function Select(props: SelectHTMLAttributes<HTMLSelectElement>) {
  const { className = "", ...rest } = props;
  return (
    <select
      className={`w-full rounded-md border border-line-strong bg-ink-900 px-3 py-2 text-sm text-mist focus:border-focus focus:outline-none ${className}`}
      {...rest}
    />
  );
}

export function TextArea(props: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const { className = "", ...rest } = props;
  return (
    <textarea
      className={`w-full rounded-md border border-line-strong bg-ink-900 px-3 py-2 text-sm text-mist placeholder:text-faint focus:border-focus focus:outline-none ${className}`}
      {...rest}
    />
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block space-y-1.5">
      <span className="label-caps">{label}</span>
      {children}
      {hint && <span className="block text-xs text-haze">{hint}</span>}
    </label>
  );
}

export function ErrorBanner({ message }: { message: string | null | undefined }) {
  if (!message) return null;
  return (
    <div className="flex items-start gap-2 rounded-md border border-rose-600/40 bg-rose-600/10 px-3 py-2 text-sm text-rose-500">
      <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
      <span className="break-words">{message}</span>
    </div>
  );
}

export function SuccessBanner({ message }: { message: string | null | undefined }) {
  if (!message) return null;
  return (
    <div className="break-words rounded-md border border-moss-600/40 bg-moss-600/10 px-3 py-2 text-sm text-moss-500">
      {message}
    </div>
  );
}

/**
 * A persistent inline note for account or billing states that must stay
 * visible. Toasts are for transient feedback; this is not.
 */
export function SubscriptionWarning({
  message,
  action,
}: {
  message: string;
  action?: ReactNode;
}) {
  return (
    <div
      role="status"
      className="flex flex-wrap items-start gap-2 rounded-md border border-amber-400/40 bg-amber-400/10 px-3 py-2 text-sm text-amber-500"
    >
      <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1 break-words">{message}</span>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}

export function Spinner({ label }: { label?: string }) {
  return (
    <div className="flex items-center gap-2 text-sm text-haze">
      <Loader2 className="h-4 w-4 animate-spin text-accent" />
      {label && <span>{label}</span>}
    </div>
  );
}

export function EmptyState({ title, body, action }: { title: string; body?: string; action?: ReactNode }) {
  return (
    <div className="panel-muted flex flex-col items-center justify-center gap-2 px-6 py-12 text-center">
      <div className="text-sm font-medium text-mist">{title}</div>
      {body && <p className="max-w-md text-sm text-haze">{body}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-overlay p-3 backdrop-blur-sm sm:p-4" onClick={onClose}>
      <div
        className="panel max-h-[90dvh] w-full max-w-lg overflow-y-auto p-4 shadow-2xl sm:p-5"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        <header className="mb-3 flex items-start justify-between gap-3">
          <h3 className="min-w-0 break-words text-sm font-semibold">{title}</h3>
          <button className="shrink-0 text-haze hover:text-mist" onClick={onClose} aria-label="Close dialog">
            <X className="h-4 w-4" />
          </button>
        </header>
        {children}
      </div>
    </div>
  );
}

export function ConfirmDialog({
  title,
  body,
  confirmLabel,
  phrase,
  phraseLabel,
  danger,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  title: string;
  body: ReactNode;
  confirmLabel: string;
  phrase?: string;
  phraseLabel?: string;
  danger?: boolean;
  busy?: boolean;
  error?: string | null;
  onCancel: () => void;
  onConfirm: (phrase: string) => void;
}) {
  const [typed, setTyped] = useState("");
  const ready = !phrase || typed.trim() === phrase;
  return (
    <Modal title={title} onClose={onCancel}>
      <div className="space-y-4">
        <div className="text-sm text-haze">{body}</div>
        {phrase && (
          <Field label={phraseLabel ?? `Type "${phrase}" to confirm`}>
            <Input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={phrase} autoFocus />
          </Field>
        )}
        <ErrorBanner message={error} />
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button variant={danger ? "danger" : "primary"} onClick={() => onConfirm(typed)} disabled={!ready || busy}>
            {busy ? "Working…" : confirmLabel}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

const statusTone: Record<string, keyof typeof badgeTones> = {
  running: "success",
  healthy: "success",
  succeeded: "success",
  available: "success",
  validated: "success",
  queued: "info",
  deploying: "info",
  stopped: "neutral",
  pending: "neutral",
  draft: "neutral",
  unknown: "neutral",
  degraded: "warning",
  failed: "danger",
  error: "danger",
  unhealthy: "danger",
  deleting: "danger",
  invalid: "danger",
  canceled: "neutral",
  running_job: "info",
};

export function StatusPill({ status, label }: { status: string; label?: string }) {
  return (
    <span className="inline-flex shrink-0 whitespace-nowrap">
      <Badge tone={statusTone[status] ?? "neutral"}>{label ?? status.replace(/_/g, " ")}</Badge>
    </span>
  );
}

export function KeyValue({ k, v, mono }: { k: string; v: ReactNode; mono?: boolean }) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-3 py-1">
      <span className="shrink-0 text-xs text-haze">{k}</span>
      <span className={`min-w-0 break-words text-right text-sm text-mist ${mono ? "mono" : ""}`}>{v}</span>
    </div>
  );
}

export function timeAgo(ts: number | null | undefined): string {
  if (!ts) return "never";
  const diff = Date.now() - ts;
  const abs = Math.abs(diff);
  const fmt = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ["second", 1000],
    ["minute", 60_000],
    ["hour", 3_600_000],
    ["day", 86_400_000],
    ["month", 2_592_000_000],
    ["year", 31_536_000_000],
  ];
  let unit: Intl.RelativeTimeFormatUnit = "second";
  let divisor = 1000;
  for (const [u, d] of units) {
    if (abs < d * 10 || u === "year") {
      unit = u;
      divisor = d;
      break;
    }
  }
  return fmt.format(Math.round(-diff / divisor), unit);
}

export function formatBytes(bytes: number): string {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}
