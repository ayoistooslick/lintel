import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Activity, Download, HardDriveDownload, RefreshCw, ShieldCheck } from "lucide-react";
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
  timeAgo,
} from "../components/ui";
import { JobProgress } from "../components/JobProgress";
import type { BackupDto, InstanceDto, JobDto, MaintenanceTaskDto, ScheduleDto } from "../shared/types";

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
  const [restoreTarget, setRestoreTarget] = useState<BackupDto | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<BackupDto | null>(null);
  const [busy, setBusy] = useState(false);

  const runJob = (path: string, body?: unknown) => {
    setError(null);
    setBusy(true);
    api
      .post<{ job: JobDto }>(path, body)
      .then((res) => setActiveJob(res.job))
      .catch((err) => setError(err instanceof ApiError ? err.message : "Operation failed"))
      .finally(() => {
        setBusy(false);
        setTimeout(() => {
          backups.refresh();
          tasks.refresh();
          instances.refresh();
        }, 1000);
      });
  };

  if (instances.loading) return <Spinner label="Loading instances…" />;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-white">Look after your tournaments</h1>
          <p className="mt-1 text-sm text-haze">Health checks, backups you can trust, restores that work, and updates that roll back if something goes wrong.</p>
        </div>
        {list.length > 0 && (
          <div className="w-64">
            <Select value={selectedId ?? ""} onChange={(e) => setParams({ instance: e.target.value })} aria-label="Select instance">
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
          title="Nothing here yet"
          body="Host a tournament first. Health checks and daily backups happen automatically for every tournament you create."
        />
      )}

      {instance && (
        <>
          <ErrorBanner message={error} />
          {activeJob && (
            <JobProgress
              jobId={activeJob.id}
              title={activeJob.type.replace("maintenance.", "")}
              onDone={() => {
                backups.refresh();
                tasks.refresh();
                instances.refresh();
              }}
            />
          )}

          <div className="grid gap-4 lg:grid-cols-3">              <Card
              title="Health"
              actions={
                <Button size="sm" variant="secondary" onClick={() => runJob(`/api/instances/${instance.id}/health-check`)} disabled={busy}>
                  <Activity className="h-3.5 w-3.5" />
                  Check now
                </Button>
              }
            >
              <div className="space-y-2 text-sm">
                <div className="flex items-center justify-between">
                  <span className="text-haze">Server status</span>
                  <StatusPill status={instance.healthStatus} label={instance.healthStatus} />
                </div>
                <div className="text-xs text-haze">{instance.healthMessage || "No details yet."}</div>
                <div className="flex items-center justify-between text-xs text-haze">
                  <span>Last checked</span>
                  <span>{instance.healthCheckedAt ? timeAgo(instance.healthCheckedAt) : "never"}</span>
                </div>
                <div className="border-t border-line pt-2 text-xs text-haze">
                  Automatic checks run {" "}
                  {schedules.data?.schedules.find((s) => s.kind === "health_check")?.enabled === false ? (
                    <Badge tone="warning">paused</Badge>
                  ) : (
                    <span>every {schedules.data?.schedules.find((s) => s.kind === "health_check")?.intervalMinutes ?? 5} minutes</span>
                  )}
                </div>
              </div>
            </Card>              <Card
              title="Backups"
              actions={
                <Button size="sm" onClick={() => runJob(`/api/instances/${instance.id}/backups`)} disabled={busy}>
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
                    <div className="mt-1 flex items-center justify-between text-xs text-haze">
                      <span>
                        {formatBytes(backup.sizeBytes)} {backup.tabbycatVersion ? `, ${backup.tabbycatVersion}` : ""}
                      </span>
                      <span className="flex gap-2">
                        <a
                          className="inline-flex items-center gap-1 text-keystone-300 hover:text-keystone-500"
                          href={`/api/backups/${backup.id}/download`}
                        >
                          <Download className="h-3 w-3" />
                          Download
                        </a>
                        <button
                          className="text-keystone-300 hover:text-keystone-500"
                          onClick={() => {
                            setError(null);
                            api
                              .post(`/api/backups/${backup.id}/verify`)
                              .then(() => backups.refresh())
                              .catch((err) => setError(err instanceof ApiError ? err.message : "Verification failed"));
                          }}
                        >
                          Test it
                        </button>
                        <button className="text-keystone-300 hover:text-keystone-500" onClick={() => setRestoreTarget(backup)}>
                          Restore from this
                        </button>
                        <button className="text-rose-500 hover:text-rose-400" onClick={() => setDeleteTarget(backup)}>
                          Delete
                        </button>
                      </span>
                    </div>
                    {backup.verificationReport && (
                      <div className="mono mt-1 text-[10px] text-faint">
                        checked: {backup.verificationReport.integrityCheck} · {" "}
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

            <Card title="Updates">
              <div className="space-y-3 text-sm">
                <div className="flex items-center justify-between">
                  <span className="text-haze">You are running</span>
                  <span className="mono text-xs">{updates.data?.currentVersion ?? instance.tabbycatVersion}</span>
                </div>
                <div className="space-y-1.5">
                  {(updates.data?.versions ?? []).map((v) => (
                    <div key={v.tag} className="flex items-center justify-between rounded-md border border-line bg-ink-900/50 px-3 py-1.5 text-xs">
                      <span className="mono">{v.tag}</span>
                      {v.tag === instance.tabbycatVersion ? (
                        <Badge tone="success">current</Badge>
                      ) : (
                        <span className="text-haze">{v.cached ? "ready to use" : "will be prepared when you update"}</span>
                      )}
                    </div>
                  ))}
                </div>
                <p className="text-xs text-haze">
                  We back up your tournament first, then update it. If anything goes wrong the system rolls back automatically.
                </p>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    const target = updates.data?.versions.find((v) => v.tag !== instance.tabbycatVersion);
                    if (target) runJob(`/api/instances/${instance.id}/update`, { targetVersion: target.tag, confirm: instance.slug });
                    else setError("No other Tabbycat version is set up yet");
                  }}
                  disabled={busy || instance.status !== "running"}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  Update to {updates.data?.versions.find((v) => v.tag !== instance.tabbycatVersion)?.tag ?? "latest"}
                </Button>
              </div>
            </Card>
          </div>

          <Card title="Automatic tasks">
            <div className="space-y-2">
              {(schedules.data?.schedules ?? []).map((schedule) => (
                <div key={schedule.id} className="flex items-center justify-between rounded-md border border-line bg-ink-900/50 px-3 py-2 text-sm">
                  <span>
                    {schedule.kind === "health_check" ? "Health checks" : "Backups"}{" "}
                    <span className="text-haze">run every {schedule.intervalMinutes >= 1440 ? `${Math.round(schedule.intervalMinutes / 1440)} day(s)` : `${schedule.intervalMinutes} minutes`}</span>
                  </span>
                  <span className="flex items-center gap-3 text-xs text-haze">
                    <span>next in {timeAgo(schedule.nextRunAt)}</span>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        api.patch(`/api/schedules/${schedule.id}`, { enabled: !schedule.enabled }).then(() => schedules.refresh());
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
              phrase={instance.slug}
              phraseLabel={`Type "${instance.slug}" to confirm`}
              confirmLabel="Restore now"
              body={
                <>
                  We will stop the tournament, replace everything with the backup, then start it again. A safety copy is kept just
                  in case, and put back automatically if something goes wrong.
                </>
              }
              onCancel={() => setRestoreTarget(null)}
              onConfirm={() => {
                setBusy(true);
                api
                  .post<{ job: JobDto }>(`/api/backups/${restoreTarget.id}/restore`, { confirm: instance.slug })
                  .then((res) => setActiveJob(res.job))
                  .catch((err) => setError(err instanceof ApiError ? err.message : "Restore failed to start"))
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
              confirmLabel="Delete it"
              body="This backup is gone for good. Keep at least one backup you have tested before making big changes."
              onCancel={() => setDeleteTarget(null)}
              onConfirm={() => {
                setBusy(true);
                api
                  .del(`/api/backups/${deleteTarget.id}`)
                  .then(() => backups.refresh())
                  .catch((err) => setError(err instanceof ApiError ? err.message : "Delete failed"))
                  .finally(() => {
                    setBusy(false);
                    setDeleteTarget(null);
                  });
              }}
            />
          )}
        </>
      )}
    </div>
  );
}
