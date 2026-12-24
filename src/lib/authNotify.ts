import { useEffect } from "react";
import { toast } from "./toast";

export type AuthNoticeVariant = "success" | "error" | "info";

interface StoredNotice {
  key: string;
  variant: AuthNoticeVariant;
  message: string;
  at: number;
}

const NOTICE_KEY = "lintel-auth-notice";
const recent = new Map<string, number>();

/**
 * Show one authentication notification per real event.
 *
 * Repeated calls for the same event within a short window (for example two
 * failing requests that both report an expired session) collapse into one
 * notification. Messages never contain passwords, tokens or cookie values.
 */
export function notifyAuth(
  key: string,
  variant: AuthNoticeVariant,
  message: string,
  opts: { dedupeMs?: number } = {},
): void {
  const now = Date.now();
  const dedupeMs = opts.dedupeMs ?? 2500;
  const last = recent.get(key) ?? 0;
  if (now - last < dedupeMs) return;
  recent.set(key, now);
  const options = {
    id: `auth-${key}`,
    description: message,
    duration: variant === "error" ? 7000 : 4000,
  };
  if (variant === "success") toast.success(options);
  else if (variant === "error") toast.error(options);
  else toast.info(options);
}

/**
 * Keep a notice across a full page navigation (sign-in and registration use a
 * real navigation so the new session cookie is ready for the next page).
 */
export function queueAuthNotice(key: string, variant: AuthNoticeVariant, message: string): void {
  try {
    const notice: StoredNotice = { key, variant, message, at: Date.now() };
    sessionStorage.setItem(NOTICE_KEY, JSON.stringify(notice));
  } catch {
    /* storage may be unavailable */
  }
}

export function consumeAuthNotice(): void {
  try {
    const raw = sessionStorage.getItem(NOTICE_KEY);
    if (!raw) return;
    sessionStorage.removeItem(NOTICE_KEY);
    const notice = JSON.parse(raw) as StoredNotice;
    if (!notice || typeof notice.message !== "string" || typeof notice.key !== "string") return;
    if (Date.now() - (notice.at ?? 0) > 20_000) return;
    const variant: AuthNoticeVariant =
      notice.variant === "success" || notice.variant === "error" || notice.variant === "info"
        ? notice.variant
        : "info";
    notifyAuth(notice.key, variant, notice.message, { dedupeMs: 0 });
  } catch {
    /* storage may be unavailable */
  }
}

/** Mounted once in the app tree: shows a notice queued before a page reload. */
export function AuthNotices() {
  useEffect(() => {
    consumeAuthNotice();
  }, []);
  return null;
}

/** For tests: clear the dedupe window between cases. */
export function resetAuthNoticeDedupe(): void {
  recent.clear();
}
