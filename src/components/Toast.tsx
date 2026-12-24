import type { ReactNode } from "react";
import { Toaster as SonnerToaster, toast as sonner, type ExternalToast } from "sonner";
import { CheckCircle2, Info, Loader2, TriangleAlert, XCircle } from "./icons";
import { ApiError } from "../lib/api";

/**
 * Lintel's notifications, on Sonner.
 *
 * The public shape is the one Lintel already used (`toast.success("…")`,
 * `toast.error({ description, action })`, `dismiss`), so call sites did not have
 * to change. Sonner owns the queue, timers, stacking, hover pause and the
 * accessible live region; Lintel owns the look.
 */

export type ToastVariant = "success" | "error" | "warning" | "info" | "loading";

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastOptions {
  id?: string;
  title?: string;
  /** Body text. `message` is the older name for the same field. */
  description?: string;
  message?: string;
  variant?: ToastVariant;
  duration?: number;
  action?: ToastAction;
  onDismiss?: () => void;
}

/** Brief successes, longer problems. Loading stays until it is replaced. */
const DURATIONS: Record<ToastVariant, number> = {
  success: 3500,
  info: 4500,
  warning: 6000,
  error: 8000,
  loading: Number.POSITIVE_INFINITY,
};

function normalize(options: ToastOptions | string): ToastOptions {
  return typeof options === "string" ? { description: options } : options;
}

function payload(options: ToastOptions, variant: ToastVariant): ExternalToast {
  const description = options.title ? (options.description ?? options.message) : undefined;
  return {
    id: options.id,
    duration: options.duration ?? DURATIONS[variant],
    description,
    action: options.action
      ? { label: options.action.label, onClick: options.action.onClick }
      : undefined,
    onDismiss: options.onDismiss,
  };
}

function body(options: ToastOptions): string {
  return options.title ?? options.description ?? options.message ?? "";
}

export function toast(options: ToastOptions | string): string {
  const opts = normalize(options);
  const variant = opts.variant ?? "info";
  const text = body(opts);
  const data = payload(opts, variant);
  const id =
    variant === "success"
      ? sonner.success(text, data)
      : variant === "error"
        ? sonner.error(text, data)
        : variant === "warning"
          ? sonner.warning(text, data)
          : variant === "loading"
            ? sonner.loading(text, data)
            : sonner.info(text, data);
  return String(id);
}

toast.success = (options: ToastOptions | string) =>
  toast({ ...normalize(options), variant: "success" });
toast.error = (options: ToastOptions | string) =>
  toast({ ...normalize(options), variant: "error" });
toast.warning = (options: ToastOptions | string) =>
  toast({ ...normalize(options), variant: "warning" });
toast.info = (options: ToastOptions | string) =>
  toast({ ...normalize(options), variant: "info" });

/** A toast that stays until it is replaced, for work that takes time. */
export function loading(message: string, options: Omit<ToastOptions, "description"> = {}): string {
  return toast({ ...options, description: message, variant: "loading" });
}

/**
 * Loading → success/error in one place.
 *
 * The success text is shown only when the promise resolves, so a notification
 * can never claim work finished before the server confirmed it.
 */
export function promise<T>(
  work: Promise<T>,
  messages: {
    loading: string;
    success: string | ((value: T) => string);
    error: string | ((error: unknown) => string);
  },
): Promise<T> {
  void sonner.promise(work, {
    loading: messages.loading,
    success: (value) =>
      typeof messages.success === "function" ? messages.success(value) : messages.success,
    error: (error) =>
      typeof messages.error === "function"
        ? messages.error(error)
        : error instanceof Error && error.message
          ? error.message
          : messages.error,
    style: toastStyle,
    classNames: toastClassNames,
    closeButton: true,
  });
  return work;
}

export function dismiss(id?: string): void {
  sonner.dismiss(id);
}

export interface ToastItem {
  id: string;
  variant: ToastVariant;
  title?: string;
  description?: string;
}

/**
 * Kept for callers that used the old hook. State lives in Sonner now.
 */
export function useToast() {
  return {
    toasts: [] as ToastItem[],
    toast,
    success: toast.success,
    error: toast.error,
    warning: toast.warning,
    info: toast.info,
    loading,
    promise,
    dismiss,
  };
}

/**
 * Report a failed action without turning a subscription restriction into a
 * generic error. The API layer already opened the contextual paywall, so the
 * only thing left is to not also shout "request failed" at the same time.
 */
export function reportActionError(
  error: unknown,
  fallback: string,
  retry?: () => void,
): string | null {
  if (error instanceof ApiError && error.code === "subscription_required") return null;
  const message =
    error instanceof Error && error.message.trim() !== "" ? error.message : fallback;
  toast.error({
    description: message,
    action: retry ? { label: "Retry", onClick: retry } : undefined,
  });
  return message;
}

const toastStyle: React.CSSProperties = {
  background: "var(--surface-2)",
  border: "1px solid var(--border-strong)",
  color: "var(--text-1)",
  borderRadius: "0.5rem",
  boxShadow: "0 12px 32px rgba(0, 0, 0, 0.28)",
  padding: "0.7rem 0.85rem",
  fontSize: "0.8125rem",
  lineHeight: "1.35rem",
  width: "min(23rem, calc(100vw - 1.5rem))",
};

const toastClassNames = {
  toast: "lintel-toast",
  title: "text-[13px] font-medium !text-mist",
  description: "!text-haze text-xs leading-snug",
  actionButton:
    "!bg-ink-750 !text-mist !border !border-line-strong !rounded-md !px-2 !py-1 !text-xs",
  cancelButton: "!bg-transparent !text-haze !text-xs",
  closeButton: "!bg-ink-850 !border-line-strong !text-haze hover:!text-mist",
  icon: "!m-0",
};

export function Toaster(): ReactNode {
  return (
    <SonnerToaster
      position="top-right"
      closeButton
      gap={8}
      visibleToasts={3}
      offset={{ top: 12, right: 12, bottom: 12, left: 12 }}
      mobileOffset={{ top: 10, left: 10, right: 10, bottom: 10 }}
      containerAriaLabel="Notifications"
      icons={{
        success: <CheckCircle2 className="icon-success h-4 w-4 text-moss-500" aria-hidden="true" />,
        error: <XCircle className="h-4 w-4 text-rose-500" aria-hidden="true" />,
        warning: <TriangleAlert className="h-4 w-4 text-amber-500" aria-hidden="true" />,
        info: <Info className="h-4 w-4 text-info" aria-hidden="true" />,
        loading: <Loader2 className="h-4 w-4 animate-spin text-accent" aria-hidden="true" />,
      }}
      toastOptions={{
        closeButtonAriaLabel: "Dismiss notification",
        style: toastStyle,
        classNames: toastClassNames,
      }}
    />
  );
}
