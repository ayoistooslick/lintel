import { useState } from "react";
import { Link } from "react-router-dom";
import { api, useApi, type AuditEventDto, type InstanceDto, type JobDto, type SystemStatusDto } from "../lib/api";
import { Badge, Card, ErrorBanner, Spinner, StatusPill, timeAgo } from "../components/ui";

interface Overview {
  counts: { users: number; instances: number; instancesByStatus: Record<string, number>; jobsByStatus: Record<string, number> };
  failedJobs: JobDto[];
  unhealthyInstances: { id: string; slug: string; health_status: string; health_message: string }[];
  recentAudit: AuditEventDto[];
}

interface AdminUser {
  id: string;
  email: string;
  name: string;
  role: "user" | "admin";
  disabled: boolean;
  createdAt: number;
}

const TABS = ["Overview", "Instances", "Users", "Audit", "System"] as const;

export function AdminPage() {
  const [tab, setTab] = useState<(typeof TABS)[number]>("Overview");
  const overview = useApi<Overview>("/api/admin/overview", { pollMs: 6000 });
  const instances = useApi<{ instances: InstanceDto[] }>("/api/admin/instances", { pollMs: 8000 });
  const users = useApi<{ users: AdminUser[] }>("/api/admin/users");
  const audit = useApi<{ events: AuditEventDto[] }>("/api/admin/audit?limit=100", { pollMs: 10000 });
  const system = useApi<SystemStatusDto>("/api/admin/system");

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Admin console</h1>
        <p className="mt-1 text-sm text-haze">Platform operations, deployments, failures and audit trail.</p>
      </div>

      <div className="flex flex-wrap gap-1 rounded-lg border border-line bg-ink-900/60 p-1">
        {TABS.map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={`rounded-md px-3 py-1.5 text-sm ${tab === t ? "bg-ink-750 text-mist" : "text-haze hover:text-mist"}`}
          >
            {t}
          </button>
        ))}
      </div>

      {tab === "Overview" && (
        <div className="space-y-4">
          {overview.error && <ErrorBanner message={overview.error} />}
          {overview.loading && <Spinner label="Loading overview…" />}
          {overview.data && (
            <>
              <div className="grid gap-3 sm:grid-cols-4">
                <Stat label="Users" value={overview.data.counts.users} />
                <Stat label="Instances" value={overview.data.counts.instances} />
                <Stat label="Running" value={overview.data.counts.instancesByStatus["running"] ?? 0} tone="success" />
                <Stat label="Failed jobs" value={overview.data.counts.jobsByStatus["failed"] ?? 0} tone={(overview.data.counts.jobsByStatus["failed"] ?? 0) > 0 ? "danger" : "neutral"} />
              </div>

              <Card title="Unhealthy instances">
                {overview.data.unhealthyInstances.length === 0 ? (
                  <p className="text-sm text-haze">All running instances are healthy.</p>
                ) : (
                  <div className="space-y-1">
                    {overview.data.unhealthyInstances.map((i) => (
                      <Link key={i.id} to={`/hosting/${i.id}`} className="flex items-center justify-between rounded-md px-2 py-1.5 text-sm odd:bg-ink-900/40 hover:bg-ink-800">
                        <span className="mono text-xs">/t/{i.slug}/</span>
                        <span className="text-xs text-rose-500">{i.health_message}</span>
                      </Link>
                    ))}
                  </div>
                )}
              </Card>

              <Card title="Recent failed jobs">
                {overview.data.failedJobs.length === 0 ? (
                  <p className="text-sm text-haze">No failed jobs.</p>
                ) : (
                  <div className="space-y-1">
                    {overview.data.failedJobs.map((job) => (
                      <div key={job.id} className="rounded-md px-2 py-1.5 text-sm odd:bg-ink-900/40">
                        <div className="flex items-center justify-between gap-2">
                          <span className="mono text-xs">{job.type}</span>
                          <span className="text-xs text-faint">{timeAgo(job.finishedAt ?? job.createdAt)}</span>
                        </div>
                        {job.error && <div className="mt-0.5 truncate text-xs text-rose-500">{job.error}</div>}
                      </div>
                    ))}
                  </div>
                )}
              </Card>

              <Card title="Recent audit events">
                <AuditTable events={overview.data.recentAudit} />
              </Card>
            </>
          )}
        </div>
      )}

      {tab === "Instances" && (
        <Card title={`All tournaments (${instances.data?.instances.length ?? 0})`}>
          {instances.loading && <Spinner />}
          <div className="space-y-2 md:hidden">
            {(instances.data?.instances ?? []).map((i) => (
              <div key={i.id} className="min-w-0 rounded-md border border-line bg-ink-900/50 p-3 text-sm">
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                  <Link to={`/hosting/${i.id}`} className="min-w-0 truncate font-medium text-accent hover:underline">
                    {i.name}
                  </Link>
                  <StatusPill status={i.status} />
                </div>
                <div className="mt-1 break-words text-xs text-haze">
                  <span className="mono">/t/{i.slug}/</span> · {i.userEmail}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-haze">
                  <span>Health: {i.healthStatus}</span>
                  <span>Tabbycat {i.tabbycatVersion}</span>
                  <span>Created {timeAgo(i.createdAt)}</span>
                </div>
              </div>
            ))}
            {instances.data && instances.data.instances.length === 0 && (
              <p className="text-sm text-haze">No tournaments yet.</p>
            )}
          </div>
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-line text-left text-xs text-haze">
                  <th className="py-2 pr-3">Tournament</th>
                  <th className="py-2 pr-3">Owner</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2 pr-3">Health</th>
                  <th className="py-2 pr-3">Version</th>
                  <th className="py-2 pr-3">Port</th>
                  <th className="py-2 pr-3">Created</th>
                </tr>
              </thead>
              <tbody>
                {(instances.data?.instances ?? []).map((i) => (
                  <tr key={i.id} className="border-b border-line/50">
                    <td className="py-2 pr-3">
                      <Link to={`/hosting/${i.id}`} className="mono text-xs text-accent hover:underline">
                        /t/{i.slug}/
                      </Link>
                      <div className="text-xs text-haze">{i.name}</div>
                    </td>
                    <td className="py-2 pr-3 text-xs">{i.userEmail}</td>
                    <td className="py-2 pr-3">
                      <StatusPill status={i.status} />
                    </td>
                    <td className="py-2 pr-3">
                      <StatusPill status={i.healthStatus} label={i.healthStatus} />
                    </td>
                    <td className="py-2 pr-3 mono text-xs">{i.tabbycatVersion}</td>
                    <td className="py-2 pr-3 mono text-xs">{i.port}</td>
                    <td className="py-2 pr-3 text-xs text-haze">{timeAgo(i.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {tab === "Users" && <UsersPanel users={users.data?.users ?? []} loading={users.loading} onChanged={() => users.refresh()} />}

      {tab === "Audit" && (
        <Card title="Audit trail">
          {audit.loading && <Spinner />}
          <AuditTable events={audit.data?.events ?? []} />
        </Card>
      )}

      {tab === "System" && (
        <div className="grid gap-4 lg:grid-cols-2">
          <Card title="Hosting prerequisites">
            {system.loading && <Spinner />}
            <div className="space-y-1.5">
              {(system.data?.prerequisites ?? []).map((p) => (
                <div key={p.name} className="flex items-center justify-between gap-2 text-sm">
                  <span className="mono text-xs">{p.name}</span>
                  <span className="flex items-center gap-2">
                    <span className="min-w-0 break-words text-xs text-haze">{p.detail}</span>
                    <Badge tone={p.ok ? "success" : "danger"}>{p.ok ? "ok" : "missing"}</Badge>
                  </span>
                </div>
              ))}
            </div>
          </Card>
          <Card title="Runtime">
            <div className="space-y-1.5 text-sm">
              <div className="flex justify-between">
                <span className="text-haze">Data directory</span>
                <span className="mono text-xs">{system.data?.dataDir}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-haze">Free disk</span>
                <span className="mono text-xs">
                  {system.data?.diskFreeBytes != null ? `${(system.data.diskFreeBytes / 1024 ** 3).toFixed(1)} GB` : "unknown"}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-haze">Configured versions</span>
                <span className="mono text-xs">
                  {(system.data?.versions ?? []).map((v) => `${v.tag}${v.cached ? " (cached)" : ""}`).join(", ")}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-haze">Total jobs</span>
                <span className="mono text-xs">{system.data?.counts.jobs ?? "-"}</span>
              </div>
            </div>
          </Card>
        </div>
      )}
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: "success" | "danger" | "neutral" }) {
  const color = tone === "success" ? "text-moss-500" : tone === "danger" ? "text-rose-500" : "text-mist";
  return (
    <div className="panel p-4">
      <div className="label-caps">{label}</div>
      <div className={`mt-1 text-2xl font-semibold ${color}`}>{value}</div>
    </div>
  );
}

function AuditTable({ events }: { events: AuditEventDto[] }) {
  if (events.length === 0) return <p className="text-sm text-haze">No audit events.</p>;
  return (
    <>
      <div className="space-y-1.5 md:hidden">
        {events.map((e) => (
          <div key={e.id} className="min-w-0 rounded-md border border-line bg-ink-900/50 p-2.5 text-xs">
            <div className="flex min-w-0 items-center justify-between gap-2">
              <span className="mono break-words text-mist">{e.action}</span>
              <span className="shrink-0 text-haze">{timeAgo(e.ts)}</span>
            </div>
            <div className="mt-1 break-words text-haze">
              {e.actorEmail || "system"} · {e.targetType} {e.targetId}
            </div>
          </div>
        ))}
      </div>
      <div className="hidden overflow-x-auto md:block">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-line text-left text-xs text-haze">
            <th className="py-2 pr-3">When</th>
            <th className="py-2 pr-3">Actor</th>
            <th className="py-2 pr-3">Action</th>
            <th className="py-2 pr-3">Target</th>
          </tr>
        </thead>
        <tbody>
          {events.map((e) => (
            <tr key={e.id} className="border-b border-line/50">
              <td className="py-2 pr-3 text-xs text-haze">{timeAgo(e.ts)}</td>
              <td className="py-2 pr-3 text-xs">{e.actorEmail || "system"}</td>
              <td className="py-2 pr-3 mono text-xs">{e.action}</td>
              <td className="py-2 pr-3 text-xs text-haze">
                {e.targetType} {e.targetId}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
    </>
  );
}

function UsersPanel({ users, loading, onChanged }: { users: AdminUser[]; loading: boolean; onChanged: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const { data: meta } = useMe();
  const me = meta?.user ?? null;

  const update = async (u: AdminUser, patch: { role?: "user" | "admin"; disabled?: boolean }) => {
    setError(null);
    try {
      await api.patch(`/api/admin/users/${u.id}`, patch);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "That change could not be saved.");
    }
  };

  return (
    <Card title="Users">
      {loading && <Spinner />}
      <ErrorBanner message={error} />
      <div className="space-y-2 md:hidden">
        {users.map((u) => (
          <div key={u.id} className="min-w-0 rounded-md border border-line bg-ink-900/50 p-3 text-sm">
            <div className="break-words font-medium text-mist">{u.email}</div>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-haze">
              <span>{u.name || "No name"}</span>
              <Badge tone={u.role === "admin" ? "warning" : "neutral"}>{u.role}</Badge>
              <Badge tone={u.disabled ? "danger" : "success"}>{u.disabled ? "disabled" : "active"}</Badge>
            </div>
            {u.id !== me?.id && (
              <div className="mt-2 flex flex-wrap gap-3 text-xs">
                <button
                  className="text-accent hover:text-accent-hover"
                  onClick={() => void update(u, { role: u.role === "admin" ? "user" : "admin" })}
                >
                  {u.role === "admin" ? "Make organiser" : "Make administrator"}
                </button>
                <button
                  className={u.disabled ? "text-moss-500 hover:text-moss-400" : "text-rose-500 hover:text-rose-400"}
                  onClick={() => void update(u, { disabled: !u.disabled })}
                >
                  {u.disabled ? "Enable account" : "Disable account"}
                </button>
              </div>
            )}
          </div>
        ))}
      </div>
      <div className="hidden overflow-x-auto md:block">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-line text-left text-xs text-haze">
              <th className="py-2 pr-3">Email</th>
              <th className="py-2 pr-3">Name</th>
              <th className="py-2 pr-3">Role</th>
              <th className="py-2 pr-3">State</th>
              <th className="py-2 pr-3">Actions</th>
            </tr>
          </thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id} className="border-b border-line/50">
                <td className="py-2 pr-3 text-xs">{u.email}</td>
                <td className="py-2 pr-3 text-xs">{u.name}</td>
                <td className="py-2 pr-3">
                  <Badge tone={u.role === "admin" ? "warning" : "neutral"}>{u.role}</Badge>
                </td>
                <td className="py-2 pr-3">
                  <Badge tone={u.disabled ? "danger" : "success"}>{u.disabled ? "disabled" : "active"}</Badge>
                </td>
                <td className="py-2 pr-3 text-xs">
                  <span className="flex gap-2">
                    {u.id !== me?.id && (
                      <>
                        <button
                          className="text-accent hover:text-accent-hover"
                          onClick={() => void update(u, { role: u.role === "admin" ? "user" : "admin" })}
                        >
                          {u.role === "admin" ? "Make organiser" : "Make administrator"}
                        </button>
                        <button
                          className={u.disabled ? "text-moss-500 hover:text-moss-400" : "text-rose-500 hover:text-rose-400"}
                          onClick={() => void update(u, { disabled: !u.disabled })}
                        >
                          {u.disabled ? "Enable account" : "Disable account"}
                        </button>
                      </>
                    )}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function useMe() {
  return useApi<{ user: { id: string } | null }>("/api/meta");
}
