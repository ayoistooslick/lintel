import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { AlertTriangle, ArrowLeft, CheckCircle2, Copy, Eye, EyeOff, KeyRound, LayoutDashboard, LogIn, Power, RotateCw, Settings2, ShieldCheck, Trash2 } from "../components/icons";
import { api, useApi } from "../lib/api";
import { Button, Card, ConfirmDialog, ErrorBanner, KeyValue, Spinner, StatusPill, timeAgo } from "../components/ui";
import { JobProgress } from "../components/JobProgress";
import { toast, reportActionError } from "../components/Toast";
import { useSubscriptionGate } from "../components/SubscriptionGate";
import { PageHelp } from "../components/Help";
import { FreeCountdown } from "../components/FreeCountdown";
import type { InstanceDto, JobDto } from "../shared/types";

function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <li className="flex min-w-0 items-start gap-3">
      <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-signal/20 text-xs font-semibold text-accent">
        {n}
      </span>
      <div className="min-w-0">
        <div className="font-medium text-mist">{title}</div>
        <div className="mt-0.5 break-words text-sm leading-relaxed text-haze">{children}</div>
      </div>
    </li>
  );
}

export function InstanceDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { data, loading, error, refresh } = useApi<{ instance: InstanceDto; recentJobs: JobDto[] }>(
    id ? `/api/instances/${id}` : null,
    { pollMs: 3000 },
  );
  const jobs = useApi<{ jobs: JobDto[] }>(id ? `/api/instances/${id}/jobs` : null, { pollMs: 4000 });
  const logs = useApi<{ lines: string[]; truncated: boolean }>(id ? `/api/instances/${id}/logs` : null, {
    pollMs: 5000,
  });
  const creds = useApi<{ username: string; password: string; loginUrl: string; tournamentUrl?: string }>(
    id ? `/api/instances/${id}/tabbycat-credentials` : null,
  );
  const versions = useApi<{ versions: string[]; default: string }>("/api/versions");

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [showDelete, setShowDelete] = useState(false);
  const [showUpdate, setShowUpdate] = useState(false);
  const [showReset, setShowReset] = useState(false);
  const [showPassword, setShowPassword] = useState(true);
  const [verifyResult, setVerifyResult] = useState<{
    ok: boolean;
    message: string;
    checks?: string[];
  } | null>(null);
  const [updateVersion, setUpdateVersion] = useState("");
  const [deleting, setDeleting] = useState(false);

  const instance = data?.instance;
  const { gate } = useSubscriptionGate();

  const runAction = async (action: "start" | "stop" | "restart" | "redeploy") => {
    if (!id) return;
    await gate("tournament.operate", async () => {
      setBusyAction(action);
      try {
        const res = await api.post<{ job: JobDto }>(`/api/instances/${id}/actions`, { action });
        setActiveJobId(res.job.id);
        refresh();
      } catch (err) {
        reportActionError(err, "That action could not be started.");
      } finally {
        setBusyAction(null);
      }
    });
  };

  const togglePublic = async () => {
    if (!instance || busyAction !== null) return;
    await gate("tournament.settings", async () => {
      setBusyAction("visibility");
      try {
        await api.patch(`/api/instances/${instance.id}`, { isPublic: !instance.isPublic });
        refresh();
      } catch (err) {
        reportActionError(err, "Could not change who can view this tournament.");
      } finally {
        setBusyAction(null);
      }
    });
  };

  const loginUrl = creds.data?.loginUrl ?? (instance ? `${instance.url.replace(/\/$/, "")}/accounts/login/` : "");

  const copyText = async (label: string, value: string) => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard is unavailable");
      await navigator.clipboard.writeText(value);
      toast.success(`${label} copied.`);
    } catch {
      toast.error(`Could not copy the ${label.toLowerCase()}. Select it and copy it by hand.`);
    }
  };

  const resetAdminPassword = async () => {
    if (!id) return;
    setBusyAction("reset");
    try {
      const res = await api.post<{ username: string; password: string; loginUrl: string; message: string }>(
        `/api/instances/${id}/tabbycat-credentials/rotate`,
      );
      toast.success(res.message);
      setShowReset(false);
      setVerifyResult(null);
      creds.refresh();
    } catch (err) {
      reportActionError(err, "Could not reset the Tabbycat password. Nothing was changed.");
    } finally {
      setBusyAction(null);
    }
  };

  const verifyCredentials = async () => {
    if (!id) return;
    setBusyAction("verify");
    setVerifyResult(null);
    try {
      const res = await api.post<{
        ok: boolean;
        account: {
          ok: boolean;
          accountExists: boolean;
          passwordMatches: boolean;
          isActive: boolean;
          isAdmin?: boolean;
          isStaff: boolean;
          isSuperuser: boolean;
          canManageDatabase: boolean;
          error?: string;
        };
        manualLogin: { ok: boolean; error?: string } | null;
        areas: Record<string, { status: string; detail: string }> | null;
        publicPage: { status: string; detail: string } | null;
      }>(`/api/instances/${id}/tabbycat-credentials/verify`);
      const checks = [
        `Account exists: ${res.account.accountExists ? "yes" : "no"}`,
        `Password matches: ${res.account.passwordMatches ? "yes" : "no"}`,
        `Administrator: ${res.account.isStaff && res.account.isSuperuser && res.account.isActive ? "yes" : "no"}`,
        `Database management: ${res.account.canManageDatabase ? "yes" : "no"}`,
        ...(res.manualLogin
          ? [`Manual login: ${res.manualLogin.ok ? "yes" : res.manualLogin.error ?? "no"}`]
          : []),
        ...(res.areas
          ? Object.entries(res.areas).map(
              ([name, layer]) => `${name} page: ${layer.status === "ok" ? "yes" : layer.detail}`,
            )
          : []),
        ...(res.publicPage
          ? [`Public page: ${res.publicPage.status === "ok" ? "yes" : res.publicPage.detail}`]
          : []),
      ];
      setVerifyResult({
        ok: res.ok,
        message: res.ok
          ? "The stored credentials work in Tabbycat and have administrator and database-management permissions."
          : res.account.error ?? res.manualLogin?.error ?? "The credentials did not pass every check.",
        checks,
      });
    } catch (err) {
      setVerifyResult({ ok: false, message: "Lintel could not check the Tabbycat credentials." });
      reportActionError(err, "Could not check the Tabbycat credentials.");
    } finally {
      setBusyAction(null);
    }
  };

  const confirmDelete = async () => {
    if (!instance) return;
    await gate("tournament.delete", async () => {
      setBusyAction("delete");
      try {
        const res = await api.del<{ job: JobDto }>(`/api/instances/${instance.id}`, {
          confirm: instance.slug,
        });
        setActiveJobId(res.job.id);
        setShowDelete(false);
        setDeleting(true);
      } catch (err) {
        setShowDelete(false);
        reportActionError(err, "The tournament could not be deleted.");
      } finally {
        setBusyAction(null);
      }
    });
  };

  if (loading && !instance) return <Spinner label="Loading tournament…" />;
  if (error) return <ErrorBanner message={error} />;
  if (!instance) {
    return (
      <div className="space-y-4">
        <ErrorBanner message="This tournament could not be found. It may have been deleted." />
        <Link to="/hosting" className="text-sm text-accent hover:text-accent-hover">
          Back to hosting
        </Link>
      </div>
    );
  }

  const pendingJob =
    activeJobId !== null
      ? null
      : (jobs.data?.jobs ?? []).find((job) => job.status === "running" || job.status === "queued");
  const sweepJob = activeJobId ?? (instance.status === "deploying" ? instance.deployJobId : null) ?? pendingJob?.id ?? null;

  return (
    <div className="space-y-5">
      <Link to="/hosting" className="inline-flex items-center gap-1.5 text-xs text-haze hover:text-mist">
        <ArrowLeft className="h-3.5 w-3.5" />
        Back to hosting
      </Link>

      <div data-tour="tournament-header" className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-64">
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            <h1 className="min-w-0 break-words text-xl font-semibold tracking-tight">{instance.name}</h1>
            <StatusPill status={instance.status} />
            {instance.status === "running" && (
              <StatusPill status={instance.healthStatus} label={instance.healthStatus} />
            )}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-haze">
            <span className="mono">/t/{instance.slug}/</span>
            <span>{instance.rounds} rounds</span>
            <span>Tabbycat {instance.tabbycatVersion}</span>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {(instance.status === "running" || instance.status === "stopped") && (
            <Link
              to={`/hosting/${instance.id}/manage`}
              className="inline-flex items-center gap-1.5 rounded-md border border-primary bg-primary px-3.5 py-2 text-sm font-medium text-on-primary hover:bg-primary-hover"
            >
              <LayoutDashboard className="h-4 w-4" />
              Run tournament
            </Link>
          )}
          {instance.status === "running" && (
            <>
              <a
                href={loginUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 rounded-md border border-line-strong bg-ink-750 px-3.5 py-2 text-sm font-medium text-mist hover:bg-ink-700"
              >
                <LogIn className="h-4 w-4" />
                Open Tabbycat
              </a>
              <Button variant="secondary" onClick={() => void runAction("restart")} disabled={busyAction !== null}>
                <RotateCw className="h-4 w-4" />
                Restart
              </Button>
              <Button variant="secondary" onClick={() => void runAction("stop")} disabled={busyAction !== null}>
                <Power className="h-4 w-4" />
                Stop
              </Button>
              <Button variant="secondary" onClick={() => setShowUpdate(true)} disabled={busyAction !== null}>
                Change version
              </Button>
            </>
          )}
          {(instance.status === "stopped" || instance.status === "failed" || instance.status === "error") && (
            <>
              <Button onClick={() => void runAction("start")} disabled={busyAction !== null}>
                <Power className="h-4 w-4" />
                Start
              </Button>
              <Button variant="secondary" onClick={() => void runAction("redeploy")} disabled={busyAction !== null}>
                <RotateCw className="h-4 w-4" />
                Rebuild{instance.canRebuild.preservesData ? " (keeps data)" : ""}
              </Button>
            </>
          )}
          <Button variant="danger" onClick={() => setShowDelete(true)} disabled={busyAction !== null}>
            <Trash2 className="h-4 w-4" />
            Delete
          </Button>
        </div>
      </div>

      {instance.expiresAt !== null && !instance.expired && (
        <FreeCountdown instanceId={instance.id} expiresAt={instance.expiresAt} />
      )}

      <PageHelp topic="tournament" tourContext={{ instanceId: instance.id }} />

      {instance.lastError && instance.status !== "running" && (
        <div className="space-y-2">
          <ErrorBanner message={instance.lastError} />
          {instance.deployStage.stage && (
            <p className="text-sm text-haze">
              Stopped at: <strong className="text-mist">{instance.deployStage.label}</strong>
              {" — "}
              {instance.deployStage.history
                .filter((entry) => entry.ok && entry.stage !== instance.deployStage.stage)
                .map((entry) => entry.label)
                .join(", ") || "no earlier step finished"}
              .
            </p>
          )}
          {instance.canRebuild.safe && (
            <p className="text-sm text-haze">Rebuilding is safe. {instance.canRebuild.reason}</p>
          )}
        </div>
      )}
      {instance.status === "deploying" && instance.deployStage.label && (
        <p className="text-sm text-haze">
          Working on: <strong className="text-mist">{instance.deployStage.label}</strong>
        </p>
      )}

      {instance.status === "running" && (
        <Card data-tour="getting-started" title="Getting started" className="border-signal/30">
          <p className="text-sm text-haze">
            Ready to run. It starts empty — add people, then rounds and motions. Nothing is broken.
          </p>
          <ol className="mt-4 space-y-3 text-sm">
            <Step n={1} title="Add teams, speakers and adjudicators">
              Import a file in <Link className="text-accent hover:text-accent-hover" to={`/setup?instance=${instance.id}`}>Setup</Link>, add them
              by hand in Tabbycat, or ask the <Link className="text-accent hover:text-accent-hover" to="/assistant">assistant</Link>.
            </Step>
            <Step n={2} title="Set the tournament options">
              Choose scoring, rounds and public pages in{" "}
              <Link className="text-accent hover:text-accent-hover" to={`/setup?instance=${instance.id}`}>Setup</Link>. Each change is
              checked by Tabbycat before it is saved.
            </Step>
            <Step n={3} title="Run rounds here or in Tabbycat">
              Use <Link className="text-accent hover:text-accent-hover" to={`/hosting/${instance.id}/manage`}>Run tournament</Link> for rounds,
              motions, draws and results. Open Tabbycat for everything else.
            </Step>
          </ol>
          <div className="mt-4 flex flex-wrap gap-2">
            <Link
              to={`/hosting/${instance.id}/manage`}
              className="inline-flex items-center gap-1.5 rounded-md border border-primary bg-primary px-3.5 py-2 text-sm font-medium text-on-primary hover:bg-primary-hover"
            >
              <LayoutDashboard className="h-4 w-4" />
              Run tournament
            </Link>
            <a
              href={loginUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 rounded-md border border-line-strong bg-ink-750 px-3 py-2 text-sm text-mist hover:bg-ink-700"
            >
              <LogIn className="h-4 w-4" />
              Open Tabbycat
            </a>
            <Link
              to={`/setup?instance=${instance.id}`}
              className="inline-flex items-center gap-1.5 rounded-md border border-line-strong bg-ink-750 px-3 py-2 text-sm text-mist hover:bg-ink-700"
            >
              <Settings2 className="h-4 w-4" /> Add data or change settings
            </Link>
            <Link
              to={`/maintenance?instance=${instance.id}`}
              className="inline-flex items-center gap-1.5 rounded-md border border-line-strong bg-ink-750 px-3 py-2 text-sm text-mist hover:bg-ink-700"
            >
              <RotateCw className="h-4 w-4" /> Check health or back up
            </Link>
          </div>
        </Card>
      )}

      <JobProgress
        jobId={sweepJob}
        title={deleting ? "Deleting tournament" : activeJobId ? "Operation" : pendingJob ? pendingJob.type : "Deployment"}
        onDone={(job) => {
          if (deleting) {
            setDeleting(false);
            if (job.status === "succeeded") {
              navigate("/hosting");
              return;
            }
            toast.error(
              job.error ??
                "The tournament could not be fully deleted. It is still listed here; try deleting it again.",
            );
          }
          refresh();
          jobs.refresh();
        }}
      />

      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Sharing">
          <div className="space-y-3">
            <div>
              <div className="label-caps mb-1">Tournament address</div>
              <div className="mono flex min-w-0 items-center justify-between gap-2 rounded-md border border-line bg-ink-900 px-3 py-2 text-xs">
                <span className="min-w-0 truncate">{instance.domainUrl ?? instance.url}</span>
                <button
                  type="button"
                  className="shrink-0 text-haze hover:text-mist"
                  onClick={() => void navigator.clipboard?.writeText(instance.domainUrl ?? instance.url)}
                >
                  Copy
                </button>
              </div>
              {instance.domainUrl && (
                <p className="mt-1 break-words text-[11px] text-haze">
                  Old links to <span className="mono">{instance.urlPath}</span> redirect here.
                </p>
              )}
            </div>
            <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-3">
              {[
                { label: "Public", suffix: "", hint: "Welcome and results" },
                { label: "Assistant", suffix: "assistant/", hint: "Check-ins and ballots" },
                { label: "Admin", suffix: "admin/", hint: "Full management" },
              ].map((area) => (
                <a
                  key={area.label}
                  href={`${instance.url.replace(/\/$/, "/")}${area.suffix}`}
                  target="_blank"
                  rel="noreferrer"
                  className="rounded-md border border-line bg-ink-900 px-3 py-2 text-mist hover:border-accent/50"
                >
                  <span className="block font-medium">{area.label}</span>
                  <span className="block text-[11px] text-haze">{area.hint}</span>
                </a>
              ))}
            </div>
            <p className="text-xs text-haze">
              These are Tabbycat's own pages. Admin and Assistant need the Tabbycat username and password from the
              credentials card.
            </p>
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-ink-900 px-3 py-2 text-xs">
              <span>
                {instance.isPublic ? (
                  <span className="inline-flex items-center gap-1.5 text-moss-500">
                    <Eye className="h-3.5 w-3.5" /> Public — anyone with the link can view
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1.5 text-haze">
                    <EyeOff className="h-3.5 w-3.5" /> Private — Lintel sign-in required
                  </span>
                )}
              </span>
              <button
                type="button"
                className="text-accent hover:text-accent-hover disabled:opacity-50"
                onClick={() => void togglePublic()}
                disabled={busyAction !== null}
              >
                {instance.isPublic ? "Make private" : "Make public"}
              </button>
            </div>
            <p className="text-xs text-haze">
              <strong className="text-mist">Public</strong>: anyone with the link can look.{" "}
              <strong className="text-mist">Private</strong>: a Lintel sign-in is required. Public never means editable.
            </p>
          </div>
        </Card>

        <Card data-tour="tabbycat-credentials" title="Tabbycat credentials">
          <div className="space-y-3">
            <p className="text-xs leading-relaxed text-haze">
              These are separate from your Lintel login. The username is always the tournament slug. The password is
              unique to this tournament. Type both at the Tabbycat login page yourself.
            </p>
            {creds.loading && !creds.data && <Spinner label="Loading Tabbycat credentials…" />}
            {creds.error && (
              <div className="space-y-2">
                <ErrorBanner message={creds.error} />
                <p className="text-xs text-haze">
                  Use <strong>Repair credentials</strong> to create a missing account or replace a password that cannot
                  be read. Lintel saves the new password only after Tabbycat accepts it.
                </p>
              </div>
            )}
            {creds.data && (
              <div className="space-y-2">
                <div>
                  <div className="label-caps mb-1">Tabbycat login URL</div>
                  <div className="mono flex items-center justify-between gap-2 rounded-md border border-line bg-ink-900 px-3 py-2 text-xs">
                    <span className="min-w-0 break-all">{creds.data.loginUrl}</span>
                    <button
                      type="button"
                      aria-label="Copy login URL"
                      title="Copy login URL"
                      className="shrink-0 text-haze hover:text-mist"
                      onClick={() => void copyText("Login URL", creds.data!.loginUrl)}
                    >
                      <Copy className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
                <div>
                  <div className="label-caps mb-1">Username</div>
                  <div className="mono flex items-center justify-between gap-2 rounded-md border border-line bg-ink-900 px-3 py-2 text-xs">
                    <span className="min-w-0 break-all">{creds.data.username}</span>
                    <button
                      type="button"
                      aria-label="Copy username"
                      title="Copy username"
                      className="shrink-0 text-haze hover:text-mist"
                      onClick={() => void copyText("Username", creds.data!.username)}
                    >
                      <Copy className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
                <div>
                  <div className="label-caps mb-1">Password</div>
                  <div className="mono flex items-center justify-between gap-2 rounded-md border border-line bg-ink-900 px-3 py-2 text-xs">
                    <span className="min-w-0 break-all">{showPassword ? creds.data.password : "•".repeat(24)}</span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        aria-label={showPassword ? "Hide password" : "Show password"}
                        title={showPassword ? "Hide password" : "Show password"}
                        className="text-haze hover:text-mist"
                        onClick={() => setShowPassword((visible) => !visible)}
                      >
                        {showPassword ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                      </button>
                      <button
                        type="button"
                        aria-label="Copy password"
                        title="Copy password"
                        className="text-haze hover:text-mist"
                        onClick={() => void copyText("Password", creds.data!.password)}
                      >
                        <Copy className="h-3.5 w-3.5" />
                      </button>
                    </span>
                  </div>
                </div>
              </div>
            )}
            {verifyResult && (
              <div
                role="status"
                className={`rounded-md border px-3 py-2 text-xs ${
                  verifyResult.ok
                    ? "border-moss-600/40 bg-moss-600/10 text-mist"
                    : "border-rose-500/40 bg-rose-500/10 text-mist"
                }`}
              >
                <div className="flex items-start gap-2">
                  {verifyResult.ok ? (
                    <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-moss-500" />
                  ) : (
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
                  )}
                  <div className="min-w-0">
                    <p className="break-words">{verifyResult.message}</p>
                    {verifyResult.checks && verifyResult.checks.length > 0 && (
                      <ul className="mt-1 list-inside list-disc space-y-0.5 text-haze">
                        {verifyResult.checks.map((check) => (
                          <li key={check}>{check}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              <a
                href={loginUrl}
                target="_blank"
                rel="noreferrer"
                className={`inline-flex items-center gap-1.5 rounded-md border border-line-strong bg-ink-750 px-3 py-2 text-sm text-mist hover:bg-ink-700 ${
                  instance.status !== "running" ? "pointer-events-none opacity-50" : ""
                }`}
                aria-disabled={instance.status !== "running"}
              >
                <LogIn className="h-3.5 w-3.5" /> Open Tabbycat
              </a>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void verifyCredentials()}
                disabled={busyAction !== null || !creds.data}
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                {busyAction === "verify" ? "Checking…" : "Verify credentials"}
              </Button>
              <Button
                size="sm"
                variant="danger"
                onClick={() => setShowReset(true)}
                disabled={
                  busyAction !== null ||
                  instance.status === "pending" ||
                  instance.status === "deploying" ||
                  instance.status === "deleting"
                }
              >
                <KeyRound className="h-3.5 w-3.5" />
                {creds.error ? "Repair credentials" : "Reset password"}
              </Button>
            </div>
            {showReset && (
              <ConfirmDialog
                title={creds.error ? "Repair Tabbycat credentials?" : "Reset the Tabbycat password?"}
                busy={busyAction === "reset"}
                confirmLabel={creds.error ? "Repair credentials" : "Reset password"}
                body={
                  <>
                    <p>
                      Lintel will create the administrator account with username <strong>{instance.slug}</strong> if it
                      is missing, make sure it has administrator permissions, and set a new unique password. Anyone
                      signed in to Tabbycat will be signed out.
                    </p>
                    <p className="mt-2">
                      The new password is saved only after Tabbycat accepts it. You can copy it from this card.
                    </p>
                  </>
                }
                onCancel={() => setShowReset(false)}
                onConfirm={() => void resetAdminPassword()}
              />
            )}
          </div>
        </Card>

        <Card title="Details">
          <div className="divide-y divide-line/60">
            <KeyValue k="Identifier" v={instance.slug} mono />
            <KeyValue k="Version" v={instance.tabbycatVersion} mono />
            <KeyValue k="Rounds" v={instance.rounds} />
            <KeyValue k="Created" v={timeAgo(instance.createdAt)} />
            <KeyValue k="Health checked" v={instance.healthCheckedAt ? timeAgo(instance.healthCheckedAt) : "never"} />
            <KeyValue k="Status message" v={instance.healthMessage || "not reported"} />
          </div>
        </Card>
      </div>

      <Card
        title="Recent activity"
        actions={
          <Link className="text-xs text-accent hover:text-accent-hover" to={`/maintenance?instance=${instance.id}`}>
            Open maintenance
          </Link>
        }
      >
        <div className="space-y-1">
          {(jobs.data?.jobs ?? []).slice(0, 8).map((job) => (
            <div
              key={job.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm odd:bg-ink-900/40"
            >
              <span className="mono text-xs text-haze">{job.type}</span>
              <span className="flex items-center gap-2">
                {job.error && (
                  <span className="min-w-0 break-words text-xs text-rose-500">
                    {job.error}
                  </span>
                )}
                <StatusPill status={job.status} />
                <span className="text-xs text-faint">{timeAgo(job.createdAt)}</span>
              </span>
            </div>
          ))}
          {jobs.data && jobs.data.jobs.length === 0 && <div className="text-sm text-haze">Nothing has run yet.</div>}
        </div>
      </Card>

      <Card
        title="Technical log"
        actions={
          <Button size="sm" variant="ghost" onClick={() => logs.refresh()}>
            Refresh
          </Button>
        }
      >
        <div className="mono max-h-80 overflow-y-auto rounded-md border border-line bg-ink-950/80 p-3 text-xs leading-relaxed text-haze">
          {(logs.data?.lines ?? []).length === 0 && <div className="text-faint">No output yet.</div>}
          {(logs.data?.lines ?? []).map((line, index) => (
            <div key={index} className="whitespace-pre-wrap break-all">
              {line}
            </div>
          ))}
          {logs.data?.truncated && (
            <div className="mt-2 text-faint">(showing the most recent part of the log)</div>
          )}
        </div>
      </Card>

      {showDelete && (
        <ConfirmDialog
          title={`Delete ${instance.name}?`}
          danger
          busy={busyAction === "delete"}
          phrase={instance.slug}
          phraseLabel={`Type "${instance.slug}" to confirm`}
          confirmLabel="Delete permanently"
          body={
            <>
              <p>
                This stops the tournament and deletes its database, its uploaded media, its files and all of its
                backups. <strong>This cannot be undone.</strong>
              </p>
              <p className="mt-2">
                If you only want to stop it for now, use <strong>Stop</strong> instead — that keeps everything and you
                can start it again later.
              </p>
            </>
          }
          onCancel={() => setShowDelete(false)}
          onConfirm={() => void confirmDelete()}
        />
      )}

      {showUpdate && (
        <ConfirmDialog
          title="Update Tabbycat version"
          busy={busyAction === "update"}
          phrase={instance.slug}
          phraseLabel={`Type "${instance.slug}" to confirm`}
          confirmLabel="Update"
          error={null}
          body={
            <div className="space-y-3">
              <p>
                A backup is taken first. The tournament is then moved to the new version, and if it does not come back
                healthy the previous version is restored automatically.
              </p>
              <label className="block space-y-1.5">
                <span className="label-caps">New version</span>
                <select
                  className="w-full rounded-md border border-line-strong bg-ink-900 px-3 py-2 text-sm"
                  value={updateVersion}
                  onChange={(event) => setUpdateVersion(event.target.value)}
                >
                  <option value="">Choose a version…</option>
                  {(versions.data?.versions ?? [])
                    .filter((version) => version !== instance.tabbycatVersion)
                    .map((version) => (
                      <option key={version} value={version}>
                        {version}
                      </option>
                    ))}
                </select>
              </label>
              {(versions.data?.versions ?? []).filter((version) => version !== instance.tabbycatVersion).length ===
                0 && (
                <p className="text-xs text-amber-500">
                  No other Tabbycat version is available to update to. An administrator can add versions to
                  LINTEL_TABBYCAT_VERSIONS.
                </p>
              )}
            </div>
          }
          onCancel={() => setShowUpdate(false)}
          onConfirm={() => {
            if (!updateVersion) {
              toast.error("Choose the version you want to update to.");
              return;
            }
                    setBusyAction("update");
            void api
              .post<{ job: JobDto }>(`/api/instances/${instance.id}/update`, {
                targetVersion: updateVersion,
                confirm: instance.slug,
              })
              .then((res) => {
                setActiveJobId(res.job.id);
                setShowUpdate(false);
              })
              .catch((err) =>
                reportActionError(err, "The update could not be started."),
              )
              .finally(() => setBusyAction(null));
          }}
        />
      )}
    </div>
  );
}
