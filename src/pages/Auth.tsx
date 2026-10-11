import { useState, type FormEvent } from "react";
import { Navigate, useSearchParams } from "react-router-dom";
import { api, ApiError } from "../lib/api";
import { useAuth } from "../lib/auth";
import { Button, ErrorBanner, Field, Input } from "../components/ui";
import type { UserDto } from "../shared/types";

export function AuthPage() {
  const { user, loading, setUser } = useAuth();
  const [params] = useSearchParams();
  const returnTo = params.get("returnTo") || "/";
  const [mode, setMode] = useState<"login" | "register">("login");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!loading && user) return <Navigate to={returnTo} replace />;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res =
        mode === "login"
          ? await api.post<{ user: UserDto }>("/api/auth/login", { email, password })
          : await api.post<{ user: UserDto }>("/api/auth/register", { email, name, password });
      setUser(res.user);
      window.location.assign(returnTo);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Something went wrong");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid min-h-screen lg:grid-cols-2">
      <div className="hidden flex-col justify-between p-10 lg:flex">
        <div className="flex items-center gap-3">
          <span className="inline-block h-6 w-6 rounded-[3px] border-2 border-purple-400 border-b-0 relative">
            <span className="absolute -top-2 left-1/2 h-2 w-1.5 -translate-x-1/2 bg-purple-400" />
          </span>
          <span className="text-lg font-semibold tracking-tight text-white">Lintel</span>
        </div>
        <div className="max-w-md">
          <h1 className="text-3xl font-semibold leading-tight tracking-tight">
            Host, set up, and keep your
            <br />
            Tabbycat tournaments alive.
          </h1>
          <p className="mt-4 text-sm leading-relaxed text-haze">
            One account, one place for everything. Deploy tournaments, import teams and motions, check how things are running,
            back things up, and update Tabbycat without losing your data.
          </p>
          <div className="mt-8 grid gap-3 text-sm text-haze">
            <div className="flex items-start gap-3">
              <span className="mt-2 h-1 w-4 shrink-0 bg-purple-400" />
              Real Tabbycat servers, one per tournament, locked to their own process and database.
            </div>
            <div className="flex items-start gap-3">
              <span className="mt-2 h-1 w-4 shrink-0 bg-purple-400" />
              Upload a CSV, get it checked first, then let Tabbycat import it for real.
            </div>
            <div className="flex items-start gap-3">
              <span className="mt-2 h-1 w-4 shrink-0 bg-purple-400" />
              Backups that are actually test-restored, and updates that roll back if something breaks.
            </div>
          </div>
        </div>
        <div className="text-xs text-faint">Free for now, while Lintel is still in its first version.</div>
      </div>
      <div className="flex items-center justify-center p-6">
        <form onSubmit={submit} className="panel w-full max-w-sm space-y-4 p-6">
          <div className="beam -mx-6 -mt-6 mb-2 rounded-t-lg" />
          <div>
            <h2 className="text-lg font-semibold text-white">{mode === "login" ? "Sign in" : "Make yourself an account"}</h2>
            <p className="mt-1 text-sm text-haze">
              {mode === "login" ? "Welcome back." : "The first person to sign up becomes the boss."}
            </p>
          </div>
          <ErrorBanner message={error} />
          <Field label="Email">
            <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" />
          </Field>
          {mode === "register" && (
            <Field label="Your name">
              <Input value={name} onChange={(e) => setName(e.target.value)} required autoComplete="name" />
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
          <Button type="submit" disabled={busy} className="w-full">
            {busy ? "Doing it…" : mode === "login" ? "Sign me in" : "Make the account"}
          </Button>
          <button
            type="button"
            className="w-full text-center text-xs text-haze hover:text-mist"
            onClick={() => {
              setMode(mode === "login" ? "register" : "login");
              setError(null);
            }}
          >
            {mode === "login" ? "Do not have an account? Make one" : "Already here? Sign in"}
          </button>
        </form>
      </div>
    </div>
  );
}
