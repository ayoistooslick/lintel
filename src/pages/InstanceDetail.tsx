import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ArrowLeft, ExternalLink, Eye, EyeOff, KeyRound, Power, RotateCw, Trash2 } from "lucide-react";
import { api, ApiError, useApi } from "../lib/api";
import { Button, Card, ConfirmDialog, ErrorBanner, KeyValue, Spinner, StatusPill, timeAgo } from "../components/ui";
import { JobProgress } from "../components/JobProgress";
import type { InstanceDto, JobDto } from "../shared/types";

export function InstanceDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { data, loading, error, refresh } = useApi<{ instance: InstanceDto; recentJobs: JobDto[] }>(
    id ? `/api/instances/${id}` : null,
    { pollMs: 3000 },
  );
  const jobs = useApi<{ jobs: JobDto[] }>(id ? `/api/instances/${id}/jobs` : null, { pollMs: 4000 });
  const logs = useApi<{ lines: string[]; truncated: boolean }>(id ? `/api/instances/${id}/logs` : null, { pollMs: 5000 });

  const [actionError, setActionError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [showDelete, setShowDelete] = useState(false);
  const [showUpdate, setShowUpdate] = useState(false);
  const [updateVersion, setUpdateVersion] = useState("");
  const [credentials, setCredentials] = useState<{ username: string; password: string; loginPath: string } | null>(null);
  const [credError, setCredError] = useState<string | null>(null);

  const instance = data?.instance;
  const versions = useApi<{ versions: string[]; default: string }>("/api/versions");

  const runAction = async (action: "start" | "stop" | "restart" | "redeploy") => {
    if (!id) return;
    setActionError(null);
    setBusyAction(action);
    try {
      const res = await api.post<{ job: JobDto }>(`/api/instances/${id}/actions`, { action });
      setActiveJobId(res.job.id);
      refresh();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "Action failed");
    } finally {
      setBusyAction(null);
    }
  };

  const togglePublic = async () => {
    if (!instance) return;
    try {
      await api.patch(`/api/instances/${instance.id}`, { isPublic: !instance.isPublic });
      refresh();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "Could not update visibility");
    }
  };

  const revealCredentials = async () => {
    if (!id) return;
    setCredError(null);
    try {
      const res = await api.get<{ username: string; password: string; loginPath: string }>(`/api/instances/${id}/admin-credentials`);
      setCredentials(res);
    } catch (err) {
      setCredError(err instanceof ApiError ? err.message : "Could not read credentials");
    }
  };

  const resetAdminPassword = async () => {
    if (!id) return;
    setCredError(null);
    try {
      const res = await api.post<{ username: string; password: string }>(`/api/instances/${id}/reset-admin-password`);
      setCredentials({ ...res, loginPath: instance ? `/t/${instance.slug}/accounts/login/` : "" });
    } catch (err) {
      setCredError(err instanceof ApiError ? err.message : "Password reset failed");
    }
  };

  if (loading && !instance) return <Spinner label="Loading instance…" />;
  if (error) return <ErrorBanner message={error} />;
  if (!instance) return <ErrorBanner message="Instance not found" />;

  const latestJob = activeJobId ? null : (jobs.data?.jobs ?? []).find((j) => j.status === "running" || j.status === "queued");

  return (
    <div className="space-y-5">
      <Link to="/hosting" className="inline-flex items-center gap-1.5 text-xs text-haze hover:text-mist">
        <ArrowLeft className="h-3.5 w-3.5" />
        Back to hosting
      </Link>

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-3">
            <h1 className="text-xl font-semibold tracking-tight">{instance.name}</h1>
            <StatusPill status={instance.status} />
            {instance.status === "running" && <StatusPill status={instance.healthStatus} label={instance.healthStatus} />}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 text-xs text-haze">
            <span className="mono">/t/{instance.slug}/</span>
            <span>{instance.tabbycatVersion}</span>
            <span>port {instance.port}</span>
            {instance.pid ? <span>pid {instance.pid}</span> : null}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {instance.status === "running" && (
            <>
              <a
                href={instance.urlPath}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 rounded-md border border-keystone-600/40 bg-keystone-500 px-3 py-2 text-sm font-medium text-ink-950 hover:bg-keystone-300"
              >
                <ExternalLink className="h-4 w-4" />
                Open tournament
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
                Update version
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
                Redeploy
              </Button>
            </>
          )}
          <Button variant="danger" onClick={() => setShowDelete(true)} disabled={busyAction !== null}>
            <Trash2 className="h-4 w-4" />
            Delete
          </Button>
        </div>
      </div>

      <ErrorBanner message={actionError} />
      {instance.lastError && instance.status !== "running" && <ErrorBanner message={instance.lastError} />}

      <JobProgress
        jobId={activeJobId ?? instance.deployJobId ?? latestJob?.id ?? null}
        title={activeJobId ? "Operation" : latestJob ? latestJob.type : "Deployment"}
        onDone={() => {
          refresh();
          jobs.refresh();
        }}
      />

      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Access">
          <div className="space-y-3">
            <div>
              <div className="label-caps mb-1">Tournament URL</div>
              <div className="mono flex items-center justify-between gap-2 rounded-md border border-line bg-ink-900 px-3 py-2 text-xs">
                <span className="truncate">{instance.url}</span>
                <button className="text-haze hover:text-mist" onClick={() => void navigator.clipboard?.writeText(instance.url)} title="Copy URL">
                  Copy
                </button>
              </div>
            </div>
            <div className="flex items-center justify-between gap-2 rounded-md border border-line bg-ink-900 px-3 py-2 text-xs">
              <span>
                {instance.isPublic ? (
                  <span className="inline-flex items-center gap-1.5 text-moss-500">
                    <Eye className="h-3.5 w-3.5" /> Public - anyone with the link can view
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1.5 text-haze">
                    <EyeOff className="h-3.5 w-3.5" /> Private - Lintel sign-in required
                  </span>
                )}
              </span>
              <button className="text-keystone-300 hover:text-keystone-500" onClick={() => void togglePublic()}>
                {instance.isPublic ? "Make private" : "Make public"}
              </button>
            </div>
            <p className="text-xs text-haze">
              Scoring and administration happen inside Tabbycat itself; this link serves your instance through Lintel's authenticated proxy.
            </p>
          </div>
        </Card>

        <Card title="Tabbycat administrator">
          <div className="space-y-3">
            {credError && <ErrorBanner message={credError} />}
            {credentials ? (
              <div className="mono space-y-1 rounded-md border border-line bg-ink-900 px-3 py-2 text-xs">
                <div>user: {credentials.username}</div>
                <div className="break-all">pass: {credentials.password}</div>
                <div className="pt-1 text-haze">Use these on the Tabbycat login page, not on the Lintel sign-in page.</div>
              </div>
            ) : (
              <p className="text-xs text-haze">
                These credentials are for the Tabbycat admin area inside this tournament. Open the tournament, go to its login page, and use them there.
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <a
                href={credentials?.loginPath ?? `/t/${instance.slug}/accounts/login/`}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center rounded-md border border-line-strong bg-ink-750 px-2.5 py-1.5 text-xs text-mist hover:bg-ink-700"
              >
                Open Tabbycat login
              </a>
              <Button variant="secondary" size="sm" onClick={() => void revealCredentials()}>
                <Eye className="h-3.5 w-3.5" />
                Reveal credentials
              </Button>
              <Button variant="secondary" size="sm" onClick={() => void resetAdminPassword()}>
                <KeyRound className="h-3.5 w-3.5" />
                Reset password
              </Button>
              <Link
                to={`/setup?instance=${instance.id}`}
                className="inline-flex items-center rounded-md border border-line-strong bg-ink-750 px-2.5 py-1.5 text-xs text-mist hover:bg-ink-700"
              >
                Open setup
              </Link>
            </div>
          </div>
        </Card>

        <Card title="Details">
          <div className="divide-y divide-line/60">
            <KeyValue k="Identifier" v={instance.slug} mono />
            <KeyValue k="Version" v={instance.tabbycatVersion} mono />
            <KeyValue k="Rounds" v={instance.rounds} />
            <KeyValue k="Created" v={timeAgo(instance.createdAt)} />
            <KeyValue k="Health checked" v={instance.healthCheckedAt ? timeAgo(instance.healthCheckedAt) : "never"} />
            <KeyValue k="Status message" v={instance.healthMessage || "-"} />
          </div>
        </Card>
      </div>

      <Card title="Operations" actions={<Link className="text-xs text-keystone-300 hover:text-keystone-500" to="/maintenance">Maintenance console</Link>}>
        <div className="space-y-1">
          {(jobs.data?.jobs ?? []).slice(0, 8).map((job) => (
            <div key={job.id} className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm odd:bg-ink-900/40">
              <span className="mono text-xs text-haze">{job.type}</span>
              <span className="flex items-center gap-2">
                {job.error && <span className="max-w-[280px] truncate text-xs text-rose-500">{job.error}</span>}
                <StatusPill status={job.status} />
                <span className="text-xs text-faint">{timeAgo(job.createdAt)}</span>
              </span>
            </div>
          ))}
          {jobs.data && jobs.data.jobs.length === 0 && <div className="text-sm text-haze">No operations yet.</div>}
        </div>
      </Card>

      <Card title="Application log" actions={<Button size="sm" variant="ghost" onClick={() => logs.refresh()}>Refresh</Button>}>
        <div className="mono max-h-80 overflow-y-auto rounded-md border border-line bg-ink-950/80 p-3 text-xs leading-relaxed text-haze">
          {(logs.data?.lines ?? []).length === 0 && <div className="text-faint">No log output yet.</div>}
          {(logs.data?.lines ?? []).map((line, idx) => (
            <div key={idx} className="whitespace-pre-wrap break-all">
              {line}
            </div>
          ))}
          {logs.data?.truncated && <div className="mt-2 text-faint">(showing the most recent portion of the log)</div>}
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
              This stops the instance, deletes its database, media and code, and removes its backups. This cannot be undone.
            </>
          }
          onCancel={() => setShowDelete(false)}
          onConfirm={async () => {
            setBusyAction("delete");
            try {
              const res = await api.del<{ job: JobDto }>(`/api/instances/${instance.id}`, { confirm: instance.slug });
              setActiveJobId(res.job.id);
              setShowDelete(false);
              setTimeout(() => navigate("/hosting"), 1500);
            } catch (err) {
              setActionError(err instanceof ApiError ? err.message : "Delete failed");
            } finally {
              setBusyAction(null);
            }
          }}
        />
      )}

      {showUpdate && (
        <ConfirmDialog
          title="Update Tabbycat version"
          busy={busyAction === "update"}
          phrase={instance.slug}
          phraseLabel={`Type "${instance.slug}" to confirm`}
          confirmLabel="Update"
          body={
            <div className="space-y-3">
              <p>
                A pre-update backup is created first. The instance is migrated to the new version; if it does not become healthy, the
                previous version is restored automatically.
              </p>
              <select
                className="w-full rounded-md border border-line-strong bg-ink-900 px-3 py-2 text-sm"
                value={updateVersion}
                onChange={(e) => setUpdateVersion(e.target.value)}
              >
                <option value="">Select a version…</option>
                {(versions.data?.versions ?? [])
                  .filter((v) => v !== instance.tabbycatVersion)
                  .map((v) => (
                    <option key={v} value={v}>
                      {v}
                    </option>
                  ))}
              </select>
            </div>
          }
          onCancel={() => setShowUpdate(false)}
          onConfirm={async () => {
            if (!updateVersion) {
              setActionError("Choose a target version");
              return;
            }
            setBusyAction("update");
            try {
              const res = await api.post<{ job: JobDto }>(`/api/instances/${instance.id}/update`, {
                targetVersion: updateVersion,
                confirm: instance.slug,
              });
              setActiveJobId(res.job.id);
              setShowUpdate(false);
            } catch (err) {
              setActionError(err instanceof ApiError ? err.message : "Update failed to start");
            } finally {
              setBusyAction(null);
            }
          }}
        />
      )}
    </div>
  );
}
