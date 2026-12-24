import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { LogoHorizontal } from "../components/Logo";
import { Button, ErrorBanner, Field, Input, PasswordInput } from "../components/ui";
import { api, ApiError } from "../lib/api";
import { notifyAuth } from "../lib/authNotify";

function PublicShell({ title, subtitle, children }: { title: string; subtitle: string; children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center px-4 py-10">
      <div className="w-full max-w-md">
        <Link to="/" className="mb-6 inline-flex items-center" aria-label="Lintel home">
          <LogoHorizontal className="text-2xl" />
        </Link>
        <div className="panel p-6">
          <h1 className="text-xl font-semibold text-mist">{title}</h1>
          <p className="mt-1 text-sm text-haze">{subtitle}</p>
          <div className="mt-5">{children}</div>
        </div>
        <p className="mt-4 text-center text-xs text-haze">
          <Link to="/auth" className="text-accent hover:underline">Back to sign in</Link>
          {" · "}
          <Link to="/privacy" className="hover:text-mist">Privacy</Link>
          {" · "}
          <Link to="/terms" className="hover:text-mist">Terms</Link>
        </p>
      </div>
    </div>
  );
}

export function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const res = await api.post<{ message?: string }>("/api/auth/forgot-password", { email });
      notifyAuth(
        "forgot-password",
        "success",
        res.message ?? "If an account exists for that address, a password reset link has been sent.",
      );
    } catch (err) {
      notifyAuth(
        "forgot-password-error",
        "error",
        err instanceof ApiError ? err.message : "Could not reach Lintel. Check your connection and try again.",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <PublicShell
      title="Reset your password"
      subtitle="Enter the email address on your account. We will send a single-use link that expires in 30 minutes."
    >
      <form onSubmit={submit} className="space-y-4">
        <Field label="Email">
          <Input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
            autoComplete="email"
            maxLength={254}
          />
        </Field>
        <Button type="submit" disabled={busy} className="w-full">
          {busy ? "Sending…" : "Send reset link"}
        </Button>
      </form>
    </PublicShell>
  );
}

export function ResetPasswordPage() {
  const [params] = useSearchParams();
  const token = params.get("token") ?? "";
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (password !== confirm) {
      notifyAuth("reset-mismatch", "error", "The two passwords do not match.");
      return;
    }
    setBusy(true);
    try {
      await api.post("/api/auth/reset-password", { token, password });
      setDone(true);
      notifyAuth("reset-complete", "success", "Password updated successfully. Sign in with your new password.");
    } catch (err) {
      notifyAuth(
        "reset-error",
        "error",
        err instanceof ApiError ? err.message : "Could not reach Lintel. Check your connection and try again.",
      );
    } finally {
      setBusy(false);
    }
  };

  if (!token) {
    return (
      <PublicShell title="Reset link missing" subtitle="This link does not contain a reset token.">
        <ErrorBanner message="Open the full link from your reset email, or request a new one." />
        <Link to="/forgot-password" className="mt-4 inline-block text-sm text-accent hover:underline">
          Request a new reset link
        </Link>
      </PublicShell>
    );
  }

  if (done) {
    return (
      <PublicShell title="Password updated" subtitle="Your old sessions were signed out on every device. You can now sign in with your new password.">
        <Link
          to="/auth"
          className="mt-4 inline-flex w-full items-center justify-center rounded-md border border-primary bg-primary px-4 py-2.5 text-sm font-medium text-on-primary hover:bg-primary-hover"
        >
          Sign in
        </Link>
      </PublicShell>
    );
  }

  return (
    <PublicShell title="Choose a new password" subtitle="Use at least 8 characters. This link works once.">
      <form onSubmit={submit} className="space-y-4">
        <Field label="New password" hint="At least 8 characters.">
          <PasswordInput
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            autoComplete="new-password"
            minLength={8}
            maxLength={200}
          />
        </Field>
        <Field label="Confirm new password">
          <PasswordInput
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            required
            autoComplete="new-password"
            minLength={8}
            maxLength={200}
          />
        </Field>
        <Button type="submit" disabled={busy} className="w-full">
          {busy ? "Updating…" : "Update password"}
        </Button>
      </form>
    </PublicShell>
  );
}

export function VerifyEmailPage() {
  const [params] = useSearchParams();
  const token = params.get("token") ?? "";
  const [state, setState] = useState<"checking" | "done" | "error">("checking");
  const [message, setMessage] = useState("Checking your verification link…");
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (!token) {
      setState("error");
      setMessage("This link does not contain a verification token.");
      return;
    }
    void (async () => {
      try {
        await api.post("/api/auth/verify-email", { token });
        setState("done");
        setMessage("Your email address is verified.");
        notifyAuth("verify-email", "success", "Email verified successfully.");
      } catch (err) {
        setState("error");
        const text =
          err instanceof ApiError
            ? err.message
            : "Could not verify this link. Check your connection and try again.";
        setMessage(text);
        notifyAuth("verify-email-error", "error", text);
      }
    })();
  }, [token]);

  return (
    <PublicShell
      title={state === "done" ? "Email verified" : state === "error" ? "Verification failed" : "Verifying email"}
      subtitle={
        state === "done"
          ? "Your account now shows a verified email address."
          : "Verification links work once and expire after 24 hours."
      }
    >
      <p
        role={state === "error" ? "alert" : "status"}
        className={state === "error" ? "rounded-md border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-sm text-rose-400" : "text-sm text-haze"}
      >
        {message}
      </p>
      <div className="mt-4 flex flex-wrap gap-3 text-sm">
        <Link to="/auth?returnTo=%2Fbilling%3Fonboarding%3D1" className="text-accent hover:underline">Continue to plan selection</Link>
        {state === "error" && (
          <Link to="/forgot-password" className="text-haze hover:text-mist">Need help?</Link>
        )}
      </div>
    </PublicShell>
  );
}
