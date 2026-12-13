import { useEffect, useState, type ReactNode } from "react";
import { CheckCircle2, Info, TriangleAlert, X, XCircle } from "lucide-react";

export type ToastVariant = "success" | "error" | "warning" | "info";

export interface ToastOptions {
  id?: string;
  title?: string;
  description?: string;
  message?: string;
  variant?: ToastVariant;
  duration?: number;
}

export interface ToastItem extends Required<Pick<ToastOptions, "variant">> {
  id: string;
  title?: string;
  description?: string;
  duration: number;
}

type Listener = (toasts: ToastItem[]) => void;

const listeners = new Set<Listener>();
let current: ToastItem[] = [];
let counter = 0;

function emit() {
  const snapshot = [...current];
  listeners.forEach((listener) => listener(snapshot));
}

function normalize(options: ToastOptions | string): ToastOptions {
  if (typeof options === "string") return { description: options };
  return options;
}

export function toast(options: ToastOptions | string): string {
  const opts = normalize(options);
  const id = opts.id ?? `toast-${++counter}`;
  const variant = opts.variant ?? "info";
  const duration =
    opts.duration ?? (variant === "error" ? 6000 : variant === "warning" ? 5000 : 4000);
  const title = opts.title;
  const description = opts.description ?? opts.message;
  // Replace an existing toast with the same id instead of duplicating it.
  current = current.filter((item) => item.id !== id);
  current = [...current, { id, title, description, variant, duration }];
  emit();
  if (duration > 0) {
    window.setTimeout(() => dismiss(id), duration);
  }
  return id;
}

toast.success = (options: ToastOptions | string) =>
  toast(typeof options === "string" ? { description: options, variant: "success" } : { ...options, variant: "success" });
toast.error = (options: ToastOptions | string) =>
  toast(typeof options === "string" ? { description: options, variant: "error" } : { ...options, variant: "error" });
toast.warning = (options: ToastOptions | string) =>
  toast(typeof options === "string" ? { description: options, variant: "warning" } : { ...options, variant: "warning" });
toast.info = (options: ToastOptions | string) =>
  toast(typeof options === "string" ? { description: options, variant: "info" } : { ...options, variant: "info" });

export function dismiss(id: string) {
  current = current.filter((item) => item.id !== id);
  emit();
}

export function useToast() {
  const [toasts, setToasts] = useState<ToastItem[]>(current);
  useEffect(() => {
    const listener: Listener = (next) => setToasts(next);
    listeners.add(listener);
    setToasts([...current]);
    return () => {
      listeners.delete(listener);
    };
  }, []);

  return {
    toasts,
    toast,
    success: toast.success,
    error: toast.error,
    warning: toast.warning,
    info: toast.info,
    dismiss,
  };
}

const variantStyles: Record<ToastVariant, string> = {
  success: "border-moss-600/40 bg-ink-850 text-mist",
  error: "border-rose-600/40 bg-ink-850 text-mist",
  warning: "border-amber-400/40 bg-ink-850 text-mist",
  info: "border-info/30 bg-ink-850 text-mist",
};

const variantIcon: Record<ToastVariant, ReactNode> = {
  success: <CheckCircle2 className="h-4 w-4 shrink-0 text-moss-500" />,
  error: <XCircle className="h-4 w-4 shrink-0 text-rose-500" />,
  warning: <TriangleAlert className="h-4 w-4 shrink-0 text-amber-500" />,
  info: <Info className="h-4 w-4 shrink-0 text-info" />,
};

export function Toaster() {
  const { toasts } = useToast();
  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed right-3 top-3 z-[100] flex w-full max-w-sm flex-col gap-2 sm:right-4 sm:top-4"
      data-testid="toaster"
    >
      {toasts.map((item) => (
        <div
          key={item.id}
          role={item.variant === "error" || item.variant === "warning" ? "alert" : "status"}
          data-testid="toast"
          data-variant={item.variant}
          className={`pointer-events-auto flex items-start gap-3 rounded-md border px-3 py-2.5 text-sm shadow-2xl backdrop-blur ${variantStyles[item.variant]}`}
        >
          {variantIcon[item.variant]}
          <div className="min-w-0 flex-1">
            {item.title && <div className="font-medium text-mist">{item.title}</div>}
            {item.description && (
              <div className="break-words text-sm text-haze">{item.description}</div>
            )}
          </div>
          <button
            type="button"
            onClick={() => dismiss(item.id)}
            className="shrink-0 text-haze hover:text-mist"
            aria-label="Dismiss notification"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      ))}
    </div>
  );
}
