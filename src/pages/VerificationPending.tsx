import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { MailCheck, ShieldAlert } from "../components/icons";
import { LogoHorizontal } from "../components/Logo";
import { Button, ErrorBanner, SuccessBanner } from "../components/ui";
import { api, ApiError } from "../lib/api";
import { useAuth } from "../lib/auth";
import { queueAuthNotice } from "../lib/authNotify";
import { safeReturnPath } from "../shared/preferences";

export const VERIFICATION_STATUS_KEY = "lintel-verification-status";

export interface VerificationStatus {
  email: string;
  sent: boolean;
  emailConfigured: boolean;
  reason?: string;
}

export function storeVerificationStatus(status: VerificationStatus): void {
  try {
    sessionStorage.setItem(VERIFICATION_STATUS_KEY, JSON.stringify(status));
  } catch {
    /* storage may be unavailable */
  }
}

function readVerificationStatus(email: string): VerificationStatus | null {
  try {
    const raw = sessionStorage.getItem(VERIFICATION_STATUS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as VerificationStatus;
    if (parsed && parsed.email?.toLowerCase() === email.toLowerCase()) return parsed;
    return null;
  } catch {
    return null;
  }
}

export function VerificationPendingPage() {
  const { user, loading, refresh, setUser } = useAuth();
  const [params] = useSearchParams();
  const returnTo = safeReturnPath(params.get("returnTo"));
  const [status, setStatus] = useState<VerificationStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (user) setStatus(readVerificationStatus(user.email));
  }, [user?.email]);

  useEffect(() => {
    if (!loading && user && (user.emailVerified || user.emailVerified === undefined)) {
      window.location.assign(returnTo);
    }
  }, [loading, user, returnTo]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onFocus = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [refresh]);

  const resend = useCallback(
    async (e?: FormEvent) => {
      e?.preventDefault();
      if (!user || busy) return;
      setBusy(true);
      setError(null);
      setMessage(null);
      try {
        const res = await api.post<{ message?: string }>("/api/auth/resend-verification", { email: user.email });
        const next: VerificationStatus = { email: user.email, sent: true, emailConfigured: true };
        storeVerificationStatus(next);
        setStatus(next);
        setMessage(
          res.message ??
            "If your account still needs verification, a new verification link has been sent. Older links no longer work.",
        );
      } catch (err) {
        if (err instanceof ApiError && err.code === "service_unavailable") {
          setStatus({ email: user.email, sent: false, emailConfigured: false, reason: "not_configured" });
        }
        setError(
          err instanceof ApiError
            ? err.message
            : "Could not reach the server. Check your connection and try again.",
        );
      } finally {
        setBusy(false);
      }
    },
    [busy, user],
  );

  const logout = async () => {
    try {
      await api.post("/api/auth/logout");
    } catch {
      // The local account is still cleared; the server session expires on its own.
    }
    setUser(null);
    queueAuthNotice("logout", "success", "Signed out successfully.");
    window.location.assign("/auth");
  };

  if (loading) {
    return <div className="grid min-h-screen place-items-center text-sm text-haze">Loading…</div>;
  }

  if (!user) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center px-4 py-10">
        <div className="w-full max-w-md">
          <Link to="/" className="mb-6 inline-flex items-center" aria-label="Lintel home">
            <LogoHorizontal className="text-2xl" />
          </Link>
          <div className="panel p-6">
            <h1 className="text-xl font-semibold text-mist">Verify your email</h1>
            <p className="mt-2 text-sm text-haze">
              Sign in to your account to see verification status and resend the verification link.
            </p>
            <Link
              to="/auth"
              className="mt-5 inline-flex w-full items-center justify-center rounded-md border border-primary bg-primary px-4 py-2.5 text-sm font-medium text-on-primary hover:bg-primary-hover"
            >
              Go to sign in
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const configured = status?.emailConfigured ?? true;

  return (
    <div className="flex min-h-screen flex-col items-center justify-center px-4 py-10">
      <div className="w-full max-w-md">
        <Link to="/" className="mb-6 inline-flex items-center" aria-label="Lintel home">
          <LogoHorizontal className="text-2xl" />
        </Link>
        <div className="panel p-6">
          <div className="flex items-center gap-2 text-accent">
            {configured ? (
              <MailCheck className="h-5 w-5" aria-hidden="true" />
            ) : (
              <ShieldAlert className="h-5 w-5" aria-hidden="true" />
            )}
            <span className="text-xs font-semibold uppercase tracking-[0.14em]">Email verification</span>
          </div>
          <h1 className="mt-3 text-xl font-semibold text-mist">Verify your email address</h1>
          <p className="mt-1 break-words text-sm text-haze">
            Confirm that <strong className="font-medium text-mist">{user.email}</strong> belongs to your account
            before using Lintel.
          </p>

          {configured ? (
            <p className="mt-4 text-sm leading-relaxed text-haze" role="status">
              {status?.sent === true
                ? "We sent a single-use verification link to your inbox. It expires in 24 hours. Opening the link verifies this account."
                : "Open the verification link we emailed to you. It expires in 24 hours and works once."}
            </p>
          ) : (
            <div
              role="alert"
              className="mt-4 rounded-md border border-amber-400/40 bg-amber-400/10 px-3 py-2.5 text-sm leading-relaxed text-amber-500"
            >
              Email delivery is not configured on this server, so no verification email was sent. Ask the operator to
              configure the email provider, then use “Resend verification email” once it is ready. This account cannot
              enter the app until the email address is verified.
            </div>
          )}

          <div className="mt-4 space-y-3">
            <SuccessBanner message={message} />
            <ErrorBanner message={error} />
          </div>

          <form onSubmit={(e) => void resend(e)} className="mt-4 space-y-3">
            <Button type="submit" disabled={busy} className="w-full">
              {busy ? "Sending…" : "Resend verification email"}
            </Button>
          </form>
          <p className="mt-2 text-center text-xs text-haze">
            A new link replaces any older verification link for this account.
          </p>

          <div className="mt-5 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-4 text-xs">
            <button type="button" onClick={() => void refresh()} className="text-accent hover:underline">
              I have verified — refresh status
            </button>
            <button type="button" onClick={() => void logout()} className="text-haze hover:text-mist">
              Sign out
            </button>
          </div>
        </div>
        <p className="mt-4 text-center text-xs text-haze">
          <Link to="/privacy" className="hover:text-mist">
            Privacy
          </Link>
          {" · "}
          <Link to="/terms" className="hover:text-mist">
            Terms
          </Link>
        </p>
      </div>
    </div>
  );
}
