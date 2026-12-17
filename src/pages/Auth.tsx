import { useState, type FormEvent } from "react";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { api, ApiError } from "../lib/api";
import { useAuth } from "../lib/auth";
import { Button, ErrorBanner, Field, Input } from "../components/ui";
import { LogoHorizontal } from "../components/Logo";
import { safeReturnPath } from "../shared/preferences";
import type { UserDto } from "../shared/types";
import { LINTEL_PLANS } from "../shared/plans";

export function AuthPage() {
  const { user, loading, setUser } = useAuth();
  const [params] = useSearchParams();
  // Only same-site paths are followed, so a crafted ?returnTo= link cannot send
  // a freshly signed-in person to another website.
  const returnTo = safeReturnPath(params.get("returnTo"));
  const inviteToken = params.get("invite") ?? "";
  const [mode, setMode] = useState<"login" | "register">("login");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [plan, setPlan] = useState<"free" | "weekly" | "monthly">("free");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [registered] = useState(false);

  if (!loading && user && !registered) return <Navigate to={returnTo} replace />;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res =
        mode === "login"
          ? await api.post<{ user: UserDto }>("/api/auth/login", { email, password })
          : await api.post<{ user: UserDto }>("/api/auth/register", { email, name, password, plan });
      setUser(res.user);
      if (mode === "register") {
        if (plan === "free") {
          // The default return path is Home; show the new-account guidance
          // there instead of dropping the person on a plain dashboard.
          window.location.assign(returnTo && returnTo !== "/" ? returnTo : "/?welcome=1");
        } else {
          window.location.assign(`/billing?plan=${plan}`);
        }
        return;
      }
      // A full navigation (rather than a client-side route change) makes sure
      // the new session cookie is in place for the page being opened.
      window.location.assign(returnTo);
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : "Could not reach Lintel. Check your connection and try again.",
      );
    } finally {
      setBusy(false);
    }
  };

  if (inviteToken) {
    const accept = async (e: FormEvent) => {
      e.preventDefault();
      if (busy) return;
      setBusy(true);
      setError(null);
      try {
        const res = await api.post<{ user: UserDto; complimentaryDays?: number }>(
          "/api/auth/accept-invitation",
          { token: inviteToken, name, password },
        );
        setUser(res.user);
        window.location.assign(returnTo);
      } catch (err) {
        setError(
          err instanceof ApiError
            ? err.message
            : "Could not reach Lintel. Check your connection and try again.",
        );
      } finally {
        setBusy(false);
      }
    };
    return (
      <div className="mx-auto max-w-md px-4 py-10">
        <h1 className="text-2xl font-semibold">Accept your invitation</h1>
        <p className="mt-2 text-sm text-haze">
          Set your name and a password to create your account. This invitation can only be used once.
        </p>
        <form onSubmit={accept} className="panel mt-6 space-y-4 p-6">
          <ErrorBanner message={error} />
          <Field label="Your name">
            <Input value={name} onChange={(e) => setName(e.target.value)} required autoComplete="name" maxLength={120} />
          </Field>
          <Field label="Password" hint="Make it at least 8 characters long.">
            <Input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              autoComplete="new-password"
            />
          </Field>
          <Button type="submit" disabled={busy} className="w-full">
            {busy ? "Please wait…" : "Create account"}
          </Button>
        </form>
      </div>
    );
  }

  if (registered) {
    return (
      <div className="mx-auto max-w-4xl px-4 py-10">
        <h1 className="text-2xl font-semibold">Choose your plan</h1>
        <p className="mt-2 text-sm text-haze">You can change this later in billing.</p>
        <div className="mt-6 grid gap-4 md:grid-cols-3">
          {LINTEL_PLANS.map((plan) => (
            <div key={plan.id} className={`panel p-6 ${plan.recommended ? "ring-2 ring-signal" : ""}`}>
              <h2 className="text-lg font-semibold">{plan.name}</h2>
              <div className="mt-2 text-xl font-bold">{plan.priceLabel}</div>
              <ul className="mt-3 space-y-1 text-sm text-haze">
                {plan.features.map((f) => (
                  <li key={f}>{f}</li>
                ))}
              </ul>
              <button
                className="mt-4 w-full rounded bg-signal px-3 py-2 text-sm font-semibold text-ink"
                onClick={() => {
                  if (plan.id === "free") window.location.assign(returnTo);
                  else window.location.assign(`/billing?plan=${plan.id}`);
                }}
              >
                {plan.id === "free" ? "Continue with Free" : "Choose and pay"}
              </button>
            </div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <>
      <DiscordUpdatesBar className="fixed right-5 top-5 z-30 hidden lg:inline-flex" />
      <div className="grid min-h-screen lg:grid-cols-2">
      <div className="hidden flex-col justify-between p-10 lg:flex">
        <div className="flex items-center gap-3">
          <LogoHorizontal className="h-7 w-auto text-mist" />
        </div>
        <div className="max-w-md">
          <h1 className="text-3xl font-semibold leading-tight tracking-tight">
            Run your Tabbycat
            <br />
            tournaments from one place.
          </h1>
          <p className="mt-4 text-sm leading-relaxed text-haze">
            Create a tournament, add your teams and speakers, and open Tabbycat when you need it. Lintel keeps an eye on
            health and backups, and its assistant can do routine jobs from a sentence.
          </p>
          <div className="mt-8 grid gap-3 text-sm text-haze">
            <div className="flex items-start gap-3"><span className="mt-2 h-1 w-4 shrink-0 bg-signal" />A real Tabbycat site for every tournament.</div>
            <div className="flex items-start gap-3"><span className="mt-2 h-1 w-4 shrink-0 bg-signal" />Add data from a CSV, checked before anything changes.</div>
            <div className="flex items-start gap-3"><span className="mt-2 h-1 w-4 shrink-0 bg-signal" />Tested backups, clear health checks and safe updates.</div>
          </div>
        </div>
        <div className="text-xs text-faint">Start free. Upgrade to Weekly or Monthly when you need more.</div>
      </div>
      <div className="flex flex-col items-center justify-center p-6">
        <DiscordUpdatesBar className="mb-4 lg:hidden" />
        <form onSubmit={submit} className="panel w-full max-w-sm space-y-4 p-6">
          <div className="beam -mx-6 -mt-6 mb-2 rounded-t-lg" />
          <div>
            <h2 className="text-lg font-semibold text-mist">{mode === "login" ? "Sign in" : "Create your account"}</h2>
            <p className="mt-1 text-sm text-haze">
              {mode === "login" ? "Welcome back." : "The first account on a new Lintel installation becomes the administrator."}
            </p>
          </div>
          <ErrorBanner message={error} />
          <Field label="Email">
            <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" />
          </Field>
          {mode === "register" && (
            <Field label="Your name">
              <Input value={name} onChange={(e) => setName(e.target.value)} required autoComplete="name" maxLength={120} />
            </Field>
          )}
          <Field label="Password" hint={mode === "register" ? "Make it at least 8 characters long." : undefined}>
            <Input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              autoComplete={mode === "login" ? "current-password" : "new-password"}
            />
          </Field>
          {mode === "register" && (
            <div className="space-y-2">
              <div className="text-xs font-medium text-haze">Choose your account plan</div>
              <div className="grid gap-2">
                {LINTEL_PLANS.map((p) => (
                  <label
                    key={p.id}
                    className={`flex cursor-pointer items-center justify-between rounded border px-3 py-2 text-sm ${
                      plan === p.id ? "border-signal bg-signal/10" : "border-line"
                    }`}
                  >
                    <span className="flex items-center gap-2">
                      <input
                        type="radio"
                        name="plan"
                        value={p.id}
                        checked={plan === p.id}
                        onChange={() => setPlan(p.id as "free" | "weekly" | "monthly")}
                      />
                      <span className="font-medium text-mist">{p.name}</span>
                      <span className="text-haze">{p.priceLabel}</span>
                    </span>
                    {p.recommended && <span className="text-xs text-signal">Recommended</span>}
                  </label>
                ))}
              </div>
            </div>
          )}
          <Button type="submit" disabled={busy} className="w-full">
            {busy ? "Please wait…" : mode === "login" ? "Sign in" : "Create account"}
          </Button>
          {mode === "login" && (
            <div className="text-center">
              <Link to="/forgot-password" className="text-xs text-haze hover:text-mist">
                Forgot your password?
              </Link>
            </div>
          )}
          <button
            type="button"
            className="w-full text-center text-xs text-haze hover:text-mist"
            onClick={() => {
              setMode(mode === "login" ? "register" : "login");
              setError(null);
            }}
          >
            {mode === "login" ? "New here? Create an account" : "Already have an account? Sign in"}
          </button>
          <p className="border-t border-line pt-3 text-center text-[11px] leading-relaxed text-faint">
            By continuing you agree to the{" "}
            <Link to="/terms" className="text-haze hover:text-mist">Terms of service</Link> and{" "}
            <Link to="/privacy" className="text-haze hover:text-mist">Privacy policy</Link>. See{" "}
            <Link to="/billing-policy" className="text-haze hover:text-mist">Billing and refunds</Link>.
          </p>
        </form>
      </div>
      </div>
    </>
  );
}

/**
 * Small floating rectangular community bar. It lives outside the form: fixed
 * near the top edge on desktop and in normal flow above the form on phones, so
 * it never covers an input or obstructs the screen.
 */
function DiscordUpdatesBar({ className = "" }: { className?: string }) {
  return (
    <a
      href="https://discord.gg/wCGzg6dBP"
      target="_blank"
      rel="noopener noreferrer"
      className={`inline-flex items-center gap-2 rounded-xl border border-line-strong/70 bg-ink-850/85 px-3 py-2 text-xs font-medium text-mist shadow-lg backdrop-blur-md transition-colors hover:border-signal/50 hover:text-mist ${className}`}
      aria-label="Follow Discord for updates (opens in a new tab)"
    >
      <svg viewBox="0 0 24 24" className="h-4 w-4 shrink-0 text-[#5865F2]" fill="currentColor" aria-hidden="true">
        <path d="M20.317 4.37a19.79 19.79 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.865-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.6 12.6 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.28 13.58.12 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994a.076.076 0 0 0-.041-.106 13.1 13.1 0 0 1-1.872-.892.077.077 0 0 1-.008-.128c.126-.094.252-.192.372-.291a.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.196.373.292a.077.077 0 0 1-.006.127 12.3 12.3 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.84 19.84 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.028ZM8.02 15.33c-1.182 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418Zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418Z" />
      </svg>
      Follow Discord for updates
    </a>
  );
}
