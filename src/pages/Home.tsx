import { Link } from "react-router-dom";
import { ArrowRight, Boxes, Hammer, LifeBuoy } from "lucide-react";
import { useApi, type InstanceDto, type JobDto } from "../lib/api";
import { useAuth } from "../lib/auth";
import { Badge, Card, Spinner, StatusPill, timeAgo } from "../components/ui";

interface ActivityPayload {
  jobs: (JobDto & { instance_id: string | null })[];
  setupRequests: { id: string; instanceId: string; kind: string; status: string; error: string | null; createdAt: number }[];
  maintenanceTasks: { id: string; instanceId: string; kind: string; status: string; summary: string; createdAt: number }[];
  upcomingMaintenance: { id: string; instanceId: string; kind: string; intervalMinutes: number; nextRunAt: number; lastRunAt: number | null }[];
}

export function HomePage() {
  const { user } = useAuth();
  const instances = useApi<{ instances: InstanceDto[] }>("/api/instances", { pollMs: 5000 });
  const activity = useApi<ActivityPayload>("/api/activity", { pollMs: 5000 });

  const list = instances.data?.instances ?? [];
  const active = list.filter((i) => i.status === "running");
  const instanceName = (id: string | null) => list.find((i) => i.id === id)?.name ?? (id ? "deleted instance" : "platform");

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">
          Welcome back, {user?.name?.split(" ")[0] ?? "organizer"}
        </h1>
        <p className="mt-1 text-sm text-haze">
          {user?.email} · {user?.role === "admin" ? "platform administrator" : "organizer"}
        </p>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Active tournaments" actions={<Link className="text-xs text-keystone-300 hover:text-keystone-500" to="/hosting">Manage hosting</Link>}>
          {instances.loading && <Spinner label="Loading instances…" />}
          {!instances.loading && list.length === 0 && (
            <div className="text-sm text-haze">
              No instances yet.{" "}
              <Link className="text-keystone-300 hover:underline" to="/hosting">
                Deploy your first Tabbycat tournament
              </Link>
              .
            </div>
          )}
          <div className="space-y-2">
            {active.slice(0, 5).map((instance) => (
              <Link
                key={instance.id}
                to={`/hosting/${instance.id}`}
                className="flex items-center justify-between gap-3 rounded-md border border-line bg-ink-900/60 px-3 py-2.5 hover:border-line-strong"
              >
                <div>
                  <div className="text-sm font-medium">{instance.name}</div>
                  <div className="mono text-xs text-haze">/t/{instance.slug}/</div>
                </div>
                <div className="flex items-center gap-2">
                  <StatusPill status={instance.healthStatus} label={instance.healthStatus} />
                  <ArrowRight className="h-3.5 w-3.5 text-haze" />
                </div>
              </Link>
            ))}
            {list.length > 0 && active.length === 0 && (
              <div className="text-sm text-haze">No running instances right now.</div>
            )}
          </div>
        </Card>

        <Card title="Recent activity">
          {activity.loading && <Spinner label="Loading activity…" />}
          <div className="space-y-1.5">
            {(activity.data?.jobs ?? []).slice(0, 6).map((job) => (
              <div key={job.id} className="flex items-center justify-between gap-2 text-sm">
                <span className="truncate text-mist">
                  <span className="text-haze">{job.type.replace(/\./g, " · ")}</span>
                  {job.instanceId ? <span className="text-haze"> - {instanceName(job.instanceId)}</span> : null}
                </span>
                <span className="flex items-center gap-2">
                  <StatusPill status={job.status} />
                  <span className="text-xs text-faint">{timeAgo(job.createdAt)}</span>
                </span>
              </div>
            ))}
            {activity.data && activity.data.jobs.length === 0 && (
              <div className="text-sm text-haze">No recent operations. Your deployments, setup jobs and backups appear here.</div>
            )}
          </div>
        </Card>

        <Card title="Setup requests">
          {activity.loading && <Spinner label="Loading setup requests…" />}
          <div className="space-y-1.5">
            {(activity.data?.setupRequests ?? []).slice(0, 5).map((req) => (
              <Link key={req.id} to={`/setup?instance=${req.instanceId}`} className="flex items-center justify-between gap-2 text-sm hover:bg-ink-800/40 rounded px-1 py-1">
                <span className="truncate">
                  <span className="capitalize">{req.kind}</span>
                  <span className="text-haze"> - {instanceName(req.instanceId)}</span>
                </span>
                <StatusPill status={req.status} />
              </Link>
            ))}
            {activity.data && activity.data.setupRequests.length === 0 && (
              <div className="text-sm text-haze">No setup requests yet. Configure tournaments or import CSV data from the Setup page.</div>
            )}
          </div>
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Maintenance status">
          <div className="space-y-3">
            {list.slice(0, 4).map((instance) => (
              <div key={instance.id} className="flex items-center justify-between gap-3 text-sm">
                <span className="truncate">{instance.name}</span>
                <span className="flex items-center gap-2">
                  <StatusPill status={instance.healthStatus} label={instance.healthStatus} />
                  <span className="text-xs text-faint">{instance.healthCheckedAt ? timeAgo(instance.healthCheckedAt) : "never checked"}</span>
                </span>
              </div>
            ))}
            {list.length === 0 && <div className="text-sm text-haze">Health checks appear once you host an instance.</div>}
          </div>
        </Card>

        <Card title="Upcoming maintenance" actions={<Link className="text-xs text-keystone-300 hover:text-keystone-500" to="/maintenance">Open maintenance</Link>}>
          <div className="space-y-1.5">
            {(activity.data?.upcomingMaintenance ?? []).slice(0, 5).map((sched) => (
              <div key={sched.id} className="flex items-center justify-between gap-2 text-sm">
                <span>
                  {sched.kind === "health_check" ? "Health check" : "Scheduled backup"}{" "}
                  <span className="text-haze">- {instanceName(sched.instanceId)}</span>
                </span>
                <span className="text-xs text-faint">in {Math.max(1, Math.round((sched.nextRunAt - Date.now()) / 60000))} min</span>
              </div>
            ))}
            {activity.data && activity.data.upcomingMaintenance.length === 0 && (
              <div className="text-sm text-haze">No scheduled maintenance yet.</div>
            )}
          </div>
          {(activity.data?.maintenanceTasks ?? []).length > 0 && (
            <div className="mt-4 border-t border-line pt-3">
              <div className="label-caps mb-2">Recent maintenance</div>
              <div className="space-y-1.5">
                {activity.data!.maintenanceTasks.slice(0, 4).map((task) => (
                  <div key={task.id} className="flex items-center justify-between gap-2 text-sm">
                    <span className="truncate">{task.summary || task.kind}</span>
                    <StatusPill status={task.status} />
                  </div>
                ))}
              </div>
            </div>
          )}
        </Card>

        <Card title="Quick actions">
          <div className="grid gap-2">
            <QuickAction to="/hosting" icon={Boxes} title="Deploy a tournament" body="Create a new hosted Tabbycat instance." />
            <QuickAction to="/setup" icon={Hammer} title="Run a setup job" body="Configure settings or import CSV data." />
            <QuickAction to="/maintenance" icon={LifeBuoy} title="Back up & check health" body="Create verified backups, run checks, apply updates." />
          </div>
        </Card>
      </div>

      {instances.error && <Badge tone="danger">{instances.error}</Badge>}
    </div>
  );
}

function QuickAction({ to, icon: Icon, title, body }: { to: string; icon: typeof Boxes; title: string; body: string }) {
  return (
    <Link to={to} className="group flex items-start gap-3 rounded-md border border-line bg-ink-900/60 px-3 py-2.5 hover:border-keystone-500/40">
      <Icon className="mt-0.5 h-4 w-4 text-keystone-500" />
      <div>
        <div className="text-sm font-medium group-hover:text-keystone-300">{title}</div>
        <div className="text-xs text-haze">{body}</div>
      </div>
    </Link>
  );
}
