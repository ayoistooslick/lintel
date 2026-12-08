import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Activity, CheckCircle2, Download, HardDriveDownload, HelpCircle, RefreshCw, ShieldCheck, TriangleAlert, XCircle } from "lucide-react";
import { api, ApiError, useApi } from "../lib/api";
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  ErrorBanner,
  formatBytes,
  Select,
  Spinner,
  StatusPill,
  SuccessBanner,
  timeAgo,
} from "../components/ui";
import { JobProgress } from "../components/JobProgress";
import type { BackupDto, HealthCheckItem, HealthReport, InstanceDto, JobDto, MaintenanceTaskDto, ScheduleDto } from "../shared/types";

/** Plain-English names for background operations, so the log is readable. */
const JOB_TITLES: Record<string, string> = {
  "maintenance.health_check": "Health check",
  "maintenance.backup": "Making a backup",
  "maintenance.verify_backup": "Testing a backup",
  "maintenance.update": "Updating Tabbycat",
  "maintenance.restore": "Restoring from a backup",
};

function jobTitle(type: string): string {
  return JOB_TITLES[type] ?? type.replace(/[._]/g, " ");
}

function CheckRow({ check }: { check: HealthCheckItem }) {
  const icon =
    check.status === "ok" ? (
      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-moss-500" aria-hidden="true" />
    ) : check.status === "attention" ? (
      <TriangleAlert className="h-3.5 w-3.5 shrink-0 text-amber-500" aria-hidden="true" />
    ) : check.status === "failing" ? (
      <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-500" aria-hidden="true" />
    ) : (
      <HelpCircle className="h-3.5 w-3.5 shrink-0 text-haze" aria-hidden="true" />
    );
  const label =
    check.status === "ok"
      ? "Working"
      : check.status === "attention"
        ? "Needs attention"
        : check.status === "failing"
          ? "Not working"
          : "Could not check";
  return (
    <div className="min-w-0 text-xs">
      <div className="flex min-w-0 items-start gap-1.5">
        {icon}
        <div className="min-w-0">
          <span className="text-mist">{check.label}</span>
          <span className="text-haze"> · {label}</span>
          <div className="break-words leading-relaxed text-haze">{check.detail}</div>
          {check.nextStep && <div className="mt-0.5 break-words text-accent">Next: {check.nextStep}</div>}
        </div>
      </div>
    </div>
  );
}

export function MaintenancePage() {
  const [params, setParams] = useSearchParams();
  const instances = useApi<{ instances: InstanceDto[] }>("/api/instances", { pollMs: 6000 });
  const list = instances.data?.instances ?? [];
  const selectedId = params.get("instance") ?? list[0]?.id ?? null;
  const instance = list.find((i) => i.id === selectedId) ?? null;

  const backups = useApi<{ backups: BackupDto[] }>(selectedId ? `/api/instances/${selectedId}/backups` : null, { pollMs: 6000 });
  const tasks = useApi<{ tasks: MaintenanceTaskDto[] }>(selectedId ? `/api/instances/${selectedId}/tasks` : null, { pollMs: 6000 });
  const schedules = useApi<{ schedules: ScheduleDto[] }>(selectedId ? `/api/instances/${selectedId}/schedules` : null, { pollMs: 15000 });
  const updates = useApi<{ currentVersion: string; versions: { tag: string; cached: boolean }[] }>(
    selectedId ? `/api/instances/${selectedId}/updates` : null,
  );

  const [activeJob, setActiveJob] = useState<JobDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<BackupDto | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<BackupDto | null>(null);
  const [updateOpen, setUpdateOpen] = useState(false);
  const [updateVersion, setUpdateVersion] = useState("");
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<HealthReport | null>(null);
  const [checking, setChecking] = useState(false);
  // Message to show once the running job genuinely finishes.
  const pendingSuccess = useRef<string | null>(null);

  useEffect(() => {
    setReport(null);
    if (!selectedId) return;
    let alive = true;
    api
      .get<{ report: HealthReport }>(`/api/instances/${selectedId}/diagnostics`)
      .then((res) => {
        if (alive) setReport(res.report);
      })
      .catch(() => {
        /* the card explains that the check could not run */
      });
    return () => {
      alive = false;
    };
  }, [selectedId]);

  const runDiagnostics = async () => {
    if (!selectedId || checking) return;
    setChecking(true);
    setError(null);
    try {
      const res = await api.post<{ report: HealthReport }>(`/api/instances/${selectedId}/diagnostics`);
      setReport(res.report);
      setNotice(`Health check finished: ${res.report.summary}`);
      instances.refresh();
      tasks.refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "The health check could not run. Try again.");
    } finally {
      setChecking(false);
    }
  };

  const currentVersion = updates.data?.currentVersion ?? instance?.tabbycatVersion ?? "";
  const updateTargets = (updates.data?.versions ?? []).filter((v) => v.tag !== currentVersion);

  const refreshAll = () => {
    backups.refresh();
    tasks.refresh();
    instances.refresh();
    updates.refresh();
  };

  /**
   * Start a background operation. `success` is only shown after the job itself
   * reports success, so the page never claims something worked before it did.
   */
  const runJob = (path: string, body: unknown, success: string) => {
    setError(null);
    setNotice(null);
    setBusy(true);
    pendingSuccess.current = success;
    api
      .post<{ job: JobDto }>(path, body)
      .then((res) => setActiveJob(res.job))
      .catch((err) => {
        pendingSuccess.current = null;
        setError(
          err instanceof ApiError
            ? err.message
            : "That action could not be started. Check your connection, then try again.",
        );
      })
      .finally(() => {
        setBusy(false);
        setTimeout(refreshAll, 1000);
      });
  };

  if (instances.loading) return <Spinner label="Loading instances…" />;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-mist">Maintenance</h1>
          <p className="mt-1 text-sm text-haze">
            Find out what is working, keep tested backups, restore safely, and update Tabbycat with an automatic rollback.
          </p>
        </div>
        {list.length > 0 && (
          <div className="w-full sm:w-64">
            <Select value={selectedId ?? ""} onChange={(e) => setParams({ instance: e.target.value })} aria-label="Select tournament">
              {list.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.name} ({i.status})
                </option>
              ))}
            </Select>
          </div>
        )}
      </div>

      {list.length === 0 && (
        <EmptyState
          title="No tournaments yet"
          body="Create a tournament first. Health checks and daily backups then run automatically for it."
        />
      )}

      {instance && (
        <>
          <ErrorBanner message={error} />
          <SuccessBanner message={notice} />
          {activeJob && (
            <JobProgress
              jobId={activeJob.id}
              title={jobTitle(activeJob.type)}
              onDone={(job) => {
                if (job.status === "succeeded") {
                  setNotice(pendingSuccess.current ?? "Done.");
                } else {
                  setError(
                    job.error ??
                      "That operation did not finish successfully. Read the log above, then try again — if it keeps failing, make a backup and redeploy the tournament.",
                  );
                }
                pendingSuccess.current = null;
                refreshAll();
              }}
            />
          )}

          <div className="grid gap-4 lg:grid-cols-3">
            <Card
              title="Health"
              actions={
                <Button size="sm" variant="secondary" onClick={() => void runDiagnostics()} disabled={checking}>
                  <Activity className={`h-3.5 w-3.5 ${checking ? "animate-spin" : ""}`} />
                  {checking ? "Checking…" : "Check now"}
                </Button>
              }
            >
              <div className="space-y-2 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-haze">Overall</span>
                  <StatusPill
                    status={report?.status === "ok" ? "healthy" : report?.status === "attention" ? "degraded" : report?.status === "failing" ? "unhealthy" : instance.healthStatus}
                    label={report?.status === "ok" ? "working" : report?.status === "attention" ? "needs attention" : report?.status === "failing" ? "not working" : "could not check"}
                  />
                </div>
                <div className="break-words text-xs leading-relaxed text-haze">
                  {report?.summary ?? instance.healthMessage ?? "Run a check to see what is working."}
                </div>
                {report ? (
                  <div className="space-y-1.5 border-t border-line pt-2">
                    {report.checks.map((check) => (
                      <CheckRow key={check.id} check={check} />
                    ))}
                  </div>
                ) : (
                  <div className="text-xs text-haze">No detailed report yet.</div>
                )}
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2 text-xs text-haze">
                  <span>Last checked {report ? timeAgo(report.checkedAt) : instance.healthCheckedAt ? timeAgo(instance.healthCheckedAt) : "never"}</span>
                  <span>
                    Automatic checks:{" "}
                    {schedules.data?.schedules.find((s) => s.kind === "health_check")?.enabled === false ? (
                      <Badge tone="warning">paused</Badge>
                    ) : (
                      <>every {schedules.data?.schedules.find((s) => s.kind === "health_check")?.intervalMinutes ?? 5} min</>
                    )}
                  </span>
                </div>
              </div>
            </Card>
            <Card
              title="Backups"
              actions={
                <Button
                  size="sm"
                  onClick={() =>
                    runJob(
                      `/api/instances/${instance.id}/backups`,
                      undefined,
                      "Your backup is ready. Test it before you rely on it.",
                    )
                  }
                  disabled={busy || instance.status === "deleting"}
                >
                  <HardDriveDownload className="h-3.5 w-3.5" />
                  Make backup
                </Button>
              }
            >
              <div className="space-y-2">
                {(backups.data?.backups ?? []).slice(0, 5).map((backup) => (
                  <div key={backup.id} className="rounded-md border border-line bg-ink-900/50 px-3 py-2">
                    <div className="flex items-center justify-between gap-2 text-sm">
                      <span className="flex items-center gap-2">
                        <StatusPill status={backup.status} />
                        {backup.verified && (
                          <span className="inline-flex items-center gap-1 text-xs text-moss-500">
                            <ShieldCheck className="h-3.5 w-3.5" /> tested and working
                          </span>
                        )}
                        <Badge tone="neutral">{backup.kind}</Badge>
                      </span>
                      <span className="text-xs text-faint">{timeAgo(backup.createdAt)}</span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-xs text-haze">
                      <span>
                        {formatBytes(backup.sizeBytes)} {backup.tabbycatVersion ? `, ${backup.tabbycatVersion}` : ""}
                      </span>
                      <span className="flex flex-wrap gap-x-2 gap-y-1">
                        <a
                          className="inline-flex items-center gap-1 text-accent hover:text-accent-hover"
                          href={`/api/backups/${backup.id}/download`}
                        >
                          <Download className="h-3 w-3" />
                          Download
                        </a>
                        <button
                          className="text-accent hover:text-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
                          disabled={busy || backup.status !== "available"}
                          onClick={() => {
                            setError(null);
                            setNotice(null);
                            api
                              .post(`/api/backups/${backup.id}/verify`)
                              .then(() => {
                                setNotice("Backup tested — it opened cleanly and the expected data is in it.");
                                backups.refresh();
                              })
                              .catch((err) =>
                                setError(
                                  err instanceof ApiError
                                    ? err.message
                                    : "That backup could not be tested. Try again, and make a fresh backup if it keeps failing.",
                                ),
                              );
                          }}
                        >
                          Test it
                        </button>
                        <button
                          className="text-accent hover:text-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
                          disabled={busy || backup.status !== "available"}
                          onClick={() => setRestoreTarget(backup)}
                        >
                          Restore from this
                        </button>
                        <button
                          className="text-rose-500 hover:text-rose-400 disabled:cursor-not-allowed disabled:opacity-50"
                          disabled={busy}
                          onClick={() => setDeleteTarget(backup)}
                        >
                          Delete
                        </button>
                      </span>
                    </div>
                    {backup.verificationReport && (
                      <div className="mono mt-1 break-words text-[10px] text-faint">
                        checked: {backup.verificationReport.integrityCheck} ·{" "}
                        {Object.entries(backup.verificationReport.tables)
                          .map(([t, c]) => `${t}: ${c}`)
                          .join(", ")}
                      </div>
                    )}
                  </div>
                ))}
                {backups.data && backups.data.backups.length === 0 && (
                  <p className="text-sm text-haze">No backups yet. One is created automatically each day.</p>
                )}
              </div>
            </Card>

            <Card title="Tabbycat version">
              <div className="space-y-3 text-sm">
                <div className="flex items-center justify-between">
                  <span className="text-haze">You are running</span>
                  <span className="mono text-xs">{currentVersion || "unknown"}</span>
                </div>
                <div className="space-y-1.5">
                  {(updates.data?.versions ?? []).map((v) => (
                    <div key={v.tag} className="flex items-center justify-between rounded-md border border-line bg-ink-900/50 px-3 py-1.5 text-xs">
                      <span className="mono">{v.tag}</span>
                      {v.tag === currentVersion ? (
                        <Badge tone="success">current</Badge>
                      ) : (
                        <span className="text-haze">{v.cached ? "ready to use" : "prepared during the update"}</span>
                      )}
                    </div>
                  ))}
                </div>
                {updates.data && updateTargets.length === 0 ? (
                  <p className="text-xs text-haze">
                    No other Tabbycat version is set up yet, so there is nothing to update to.
                  </p>
                ) : (
                  <>
                    <label className="block space-y-1.5">
                      <span className="label-caps">Update to</span>
                      <Select
                        value={updateVersion || updateTargets[0]?.tag || ""}
                        onChange={(e) => setUpdateVersion(e.target.value)}
                        aria-label="Version to update to"
                      >
                        {updateTargets.map((v) => (
                          <option key={v.tag} value={v.tag}>
                            {v.tag}
                          </option>
                        ))}
                      </Select>
                    </label>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => setUpdateOpen(true)}
                      disabled={busy || instance.status !== "running"}
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      Update Tabbycat
                    </Button>
                    {instance.status !== "running" && (
                      <p className="text-xs text-haze">Start the tournament before updating it.</p>
                    )}
                  </>
                )}
              </div>
            </Card>
          </div>

          <Card title="Automatic tasks">
            <div className="space-y-2">
              {(schedules.data?.schedules ?? []).map((schedule) => (
                <div key={schedule.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-ink-900/50 px-3 py-2 text-sm">
                  <span className="min-w-0 break-words">
                    {schedule.kind === "health_check" ? "Health checks" : "Backups"}{" "}
                    <span className="text-haze">run every {schedule.intervalMinutes >= 1440 ? `${Math.round(schedule.intervalMinutes / 1440)} day(s)` : `${schedule.intervalMinutes} minutes`}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-3 text-xs text-haze">
                    <span>{schedule.enabled ? `next ${timeAgo(schedule.nextRunAt)}` : "paused"}</span>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => {
                        setError(null);
                        setNotice(null);
                        const label = schedule.kind === "health_check" ? "Health checks" : "Daily backups";
                        api
                          .patch(`/api/schedules/${schedule.id}`, { enabled: !schedule.enabled })
                          .then(() => {
                            setNotice(`${label} ${schedule.enabled ? "turned off" : "turned on"} for this tournament.`);
                            schedules.refresh();
                          })
                          .catch((err) =>
                            setError(
                              err instanceof ApiError
                                ? err.message
                                : "That automatic task could not be changed. Try again.",
                            ),
                          );
                      }}
                    >
                      {schedule.enabled ? "Turn off" : "Turn on"}
                    </Button>
                  </span>
                </div>
              ))}
              {schedules.data && schedules.data.schedules.length === 0 && (
                <p className="text-sm text-haze">No automatic tasks set up for this tournament.</p>
              )}
            </div>
          </Card>

          <Card title="What happened lately">
            <div className="space-y-1">
              {(tasks.data?.tasks ?? []).slice(0, 20).map((task) => (
                <div key={task.id} className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm odd:bg-ink-900/40">
                  <span className="truncate">
                    {task.summary || task.kind}
                    <span className="text-haze"> · {task.kind.replace("_", " ")}</span>
                  </span>
                  <span className="flex items-center gap-2">
                    <StatusPill status={task.status} />
                    <span className="text-xs text-faint">{timeAgo(task.createdAt)}</span>
                  </span>
                </div>
              ))}
              {tasks.data && tasks.data.tasks.length === 0 && (
                <p className="text-sm text-haze">Nothing has happened yet. Things you do show up here.</p>
              )}
            </div>
          </Card>

          {restoreTarget && (
            <ConfirmDialog
              title="Restore from this backup?"
              danger
              busy={busy}
              error={error}
              phrase={instance.slug}
              phraseLabel={`Type "${instance.slug}" to confirm`}
              confirmLabel="Restore now"
              body={
                <>
                  <p>
                    We stop the tournament, replace its database, files and media with the backup, then start it again.
                    Anything added since that backup is lost.
                  </p>
                  <p className="mt-2">
                    A safety copy of the current state is kept first and put back automatically if the restore fails.
                  </p>
                  <p className="mt-2">
                    Backup taken {timeAgo(restoreTarget.createdAt)}
                    {restoreTarget.tabbycatVersion ? ` on Tabbycat ${restoreTarget.tabbycatVersion}` : ""}
                    {restoreTarget.verified ? " and already tested." : " (not tested yet — test it first if you can)."}
                  </p>
                </>
              }
              onCancel={() => setRestoreTarget(null)}
              onConfirm={() => {
                const target = restoreTarget;
                const taken = target.label
                  ? `${target.label} (${timeAgo(target.createdAt)})`
                  : timeAgo(target.createdAt);
                setBusy(true);
                setError(null);
                pendingSuccess.current = `Restored the backup from ${taken}. Your tournament is running on it now.`;
                api
                  .post<{ job: JobDto }>(`/api/backups/${target.id}/restore`, { confirm: instance.slug })
                  .then((res) => setActiveJob(res.job))
                  .catch((err) => {
                    pendingSuccess.current = null;
                    setError(
                      err instanceof ApiError
                        ? err.message
                        : "The restore could not be started. Your tournament is unchanged — try again.",
                    );
                  })
                  .finally(() => {
                    setBusy(false);
                    setRestoreTarget(null);
                  });
              }}
            />
          )}

          {deleteTarget && (
            <ConfirmDialog
              title="Delete this backup?"
              danger
              busy={busy}
              error={error}
              confirmLabel="Delete it"
              body="This backup is gone for good. Keep at least one backup you have tested before making big changes."
              onCancel={() => setDeleteTarget(null)}
              onConfirm={() => {
                const target = deleteTarget;
                setBusy(true);
                setError(null);
                api
                  .del(`/api/backups/${target.id}`)
                  .then(() => {
                    setNotice("Backup deleted.");
                    backups.refresh();
                  })
                  .catch((err) =>
                    setError(
                      err instanceof ApiError
                        ? err.message
                        : "That backup could not be deleted. Reload the page and try again.",
                    ),
                  )
                  .finally(() => {
                    setBusy(false);
                    setDeleteTarget(null);
                  });
              }}
            />
          )}

          {updateOpen && (
            <ConfirmDialog
              title={`Update to ${updateVersion || updateTargets[0]?.tag || "the new version"}?`}
              busy={busy}
              error={error}
              phrase={instance.slug}
              phraseLabel={`Type "${instance.slug}" to confirm`}
              confirmLabel="Update tournament"
              body={
                <>
                  <p>
                    Your tournament is moved from {currentVersion || "its current version"} to{" "}
                    {updateVersion || updateTargets[0]?.tag}. Lintel backs it up first, then updates it and checks that it
                    comes back healthy.
                  </p>
                  <p className="mt-2">
                    If anything goes wrong the previous version is put back automatically, so you can keep using the
                    tournament {currentVersion ? `on ${currentVersion}` : "as it was"}.
                  </p>
                  <p className="mt-2">The tournament is briefly unavailable while this runs.</p>
                </>
              }
              onCancel={() => setUpdateOpen(false)}
              onConfirm={() => {
                const target = updateVersion || updateTargets[0]?.tag;
                if (!target) {
                  setError("Choose the version you want to update to.");
                  return;
                }
                setUpdateOpen(false);
                runJob(
                  `/api/instances/${instance.id}/update`,
                  { targetVersion: target, confirm: instance.slug },
                  `The tournament is now running Tabbycat ${target}.`,
                );
              }}
            />
          )}
        </>
      )}
    </div>
  );
}
