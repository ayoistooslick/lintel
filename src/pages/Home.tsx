import { Link } from "react-router-dom";
import { AlertTriangle, ArrowRight, Boxes, Hammer, LifeBuoy } from "lucide-react";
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
  const hosting = useApi<{ hostingAvailable: boolean; note?: string }>("/api/hosting/status");
  const hostingUnavailable = hosting.data?.note ?? "PostgreSQL is not reachable. Start a PostgreSQL cluster Lintel can talk to, or set the hosting connection variables so Lintel can provision role and instance databases.";

  const list = instances.data?.instances ?? [];
  const active = list.filter((i) => i.status === "running");
  const instanceName = (id: string | null) => list.find((i) => i.id === id)?.name ?? (id ? "deleted instance" : "platform");

  if (!user) {
    return (
      <div className="space-y-6">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">
            Welcome back, friend
          </h1>
          <p className="mt-1 text-sm text-haze">
            If you are not signed in yet, no worries. The sign-in page is just ahead.
          </p>
        </div>

        <Card className="border-2 border-signal/20">
          <div className="text-left">
            <h2 className="text-lg font-semibold text-mist">Tabbycat happens. Lintel handles the messy bits.</h2>
            <p className="mt-4 text-sm leading-relaxed text-haze">
              Free tournament hosting for Tabbycat. Spin up a real Tabbycat server in a click, toss in your teams and motions from a
              CSV, keep an eye on how things are going, back stuff up safely, and update Tabbycat without having a heart attack. One
              account, one place for everything.
            </p>
            <div className="mt-6 flex flex-wrap gap-3">
              <Link
                to="/auth?returnTo=/hosting"
                className="inline-flex items-center gap-2 rounded-md border border-primary bg-primary px-4 py-2 text-sm font-medium text-on-primary hover:bg-primary-hover"
              >
                Get a tournament going
                <ArrowRight className="h-4 w-4" />
              </Link>
              <Link
                to="/setup"
                className="inline-flex items-center gap-2 rounded-md border border-line-strong bg-ink-850 px-4 py-2 text-sm text-haze hover:bg-ink-800 hover:text-mist"
              >
                See what setup looks like first
              </Link>
            </div>

            <div className="mt-8 grid gap-3 text-sm text-haze">
              <div className="flex items-start gap-3">
                <span className="mt-2 h-1 w-4 shrink-0 bg-signal" />
                Real Tabbycat servers, one per tournament, locked to their own process and database.
              </div>
              <div className="flex items-start gap-3">
                <span className="mt-2 h-1 w-4 shrink-0 bg-signal" />
                Upload a CSV, get it checked first, then let Tabbycat import it for real.
              </div>
              <div className="flex items-start gap-3">
                <span className="mt-2 h-1 w-4 shrink-0 bg-signal" />
                Backups that are actually test-restored, and updates that roll back if something breaks.
              </div>
            </div>
          </div>
        </Card>

        <div className="grid gap-4 lg:grid-cols-3">
          <Card>
            <h3 className="text-sm font-semibold text-mist">Poke at a CSV before it touches a tournament</h3>
            <p className="mt-1 text-xs leading-relaxed text-haze">
              Upload your Tabbycat CSV and Lintel tells you what is wrong with it before anything gets imported. No surprises in your
              tournament database.
            </p>
          </Card>
          <Card>
            <h3 className="text-sm font-semibold text-mist">Back up with a safety net, roll back with a plan B</h3>
            <p className="mt-1 text-xs leading-relaxed text-haze">
              Every backup gets checked by restoring it into a scratch database and comparing the row counts. Restores keep a copy of
              the current stuff, and if the restored tournament does not come back healthy, it puts things back on its own.
            </p>
          </Card>
          <Card>
            <h3 className="text-sm font-semibold text-mist">Update Tabbycat without losing your mind</h3>
            <p className="mt-1 text-xs leading-relaxed text-haze">
              Updates grab a tested backup first, then freshen up the Tabbycat code and static files, and check health before calling
              it done. If the tournament does not wake up healthy, the whole thing rolls back, code, database and static files.
            </p>
          </Card>
        </div>

        <div className="mt-8 rounded-2xl border border-line text-center text-sm text-haze">
          <div className="mx-auto h-6 w-6 text-faint" />
          <div className="mt-3 text-[11px] tracking-widest uppercase text-faint">Built for Tabbycat</div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-mist">
          Welcome back, {user?.name?.split(" ")[0] ?? "friend"}
        </h1>
        <p className="mt-1 text-sm text-haze">
          {user?.email} · {user?.role === "admin" ? "you are the boss" : "organizer"}
        </p>
      </div>

      {!hosting.data?.hostingAvailable && (
        <div className="rounded-md border border-amber-500/30 bg-amber-500/5 p-4">
          <div className="flex items-start gap-3">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
            <div>
              <div className="font-medium text-sm text-mist">Hosting is not available right now</div>
              <p className="mt-1 text-sm leading-relaxed text-haze">{hostingUnavailable}</p>
              <p className="mt-2 text-xs text-haze">Lintel itself is running and your account is fine. Only the part that creates and runs Tabbycat tournaments needs PostgreSQL.</p>
            </div>
          </div>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Active tournaments" actions={<Link className="text-xs text-accent hover:text-accent-hover" to="/hosting">Manage hosting</Link>}>
          {instances.loading && <Spinner label="Loading instances…" />}
          {!instances.loading && list.length === 0 && (
            <div className="text-sm text-haze">
              No tournaments yet. Create your first one to get started.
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
                  <div className="text-sm font-medium text-mist">{instance.name}</div>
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
                  {job.instanceId ? <span className="text-haze"> · {instanceName(job.instanceId)}</span> : null}
                </span>
                <span className="flex items-center gap-2">
                  <StatusPill status={job.status} />
                  <span className="text-xs text-faint">{timeAgo(job.createdAt)}</span>
                </span>
              </div>
            ))}
            {activity.data && activity.data.jobs.length === 0 && (
              <div className="text-sm text-haze">Nothing happening yet. Deployments, setup jobs and backups show up here.</div>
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
                  <span className="text-haze"> · {instanceName(req.instanceId)}</span>
                </span>
                <StatusPill status={req.status} />
              </Link>
            ))}
            {activity.data && activity.data.setupRequests.length === 0 && (
              <div className="text-sm text-haze">No setup jobs yet. Go to the Setup page to configure tournaments or import data.</div>
            )}
          </div>
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Maintenance status">
          <div className="space-y-3">
            {list.slice(0, 4).map((instance) => (
              <div key={instance.id} className="flex items-center justify-between gap-3 text-sm">
                <span className="truncate text-mist">{instance.name}</span>
                <span className="flex items-center gap-2">
                  <StatusPill status={instance.healthStatus} label={instance.healthStatus} />
                  <span className="text-xs text-faint">{instance.healthCheckedAt ? timeAgo(instance.healthCheckedAt) : "never checked"}</span>
                </span>
              </div>
            ))}
            {list.length === 0 && <div className="text-sm text-haze">Health checks show up once you host a tournament.</div>}
          </div>
        </Card>

        <Card title="Upcoming maintenance" actions={<Link className="text-xs text-accent hover:text-accent-hover" to="/maintenance">Open maintenance</Link>}>
          <div className="space-y-1.5">
            {(activity.data?.upcomingMaintenance ?? []).slice(0, 5).map((sched) => (
              <div key={sched.id} className="flex items-center justify-between gap-2 text-sm">
                <span>
                  {sched.kind === "health_check" ? "Health check" : "Scheduled backup"}{" "}
                  <span className="text-haze">· {instanceName(sched.instanceId)}</span>
                </span>
                <span className="text-xs text-faint">in {Math.max(1, Math.round((sched.nextRunAt - Date.now()) / 60000))} min</span>
              </div>
            ))}
            {activity.data && activity.data.upcomingMaintenance.length === 0 && (
              <div className="text-sm text-haze">No maintenance scheduled yet.</div>
            )}
          </div>
          {(activity.data?.maintenanceTasks ?? []).length > 0 && (
            <div className="mt-4 border-t border-line pt-3">
              <div className="label-caps mb-2 text-haze">Recent maintenance</div>
              <div className="space-y-1.5">
                {activity.data!.maintenanceTasks.slice(0, 4).map((task) => (
                  <div key={task.id} className="flex items-center justify-between gap-2 text-sm">
                    <span className="truncate text-mist">{task.summary || task.kind}</span>
                    <StatusPill status={task.status} />
                  </div>
                ))}
              </div>
            </div>
          )}
        </Card>

        <Card title="Quick actions">
          <div className="grid gap-2">
            <QuickAction to="/hosting" icon={Boxes} title="Create a tournament" body="Spin up a new hosted Tabbycat instance." />
            <QuickAction to="/setup" icon={Hammer} title="Do setup tasks" body="Change settings or import CSV data." />
            <QuickAction to="/maintenance" icon={LifeBuoy} title="Backups and health" body="Make backups, check health, apply updates." />
          </div>
        </Card>
      </div>

      {instances.error && <Badge tone="danger">{instances.error}</Badge>}
    </div>
  );
}

function QuickAction({ to, icon: Icon, title, body }: { to: string; icon: typeof Boxes; title: string; body: string }) {
  return (
    <Link to={to} className="group flex items-start gap-3 rounded-md border border-line bg-ink-900/60 px-3 py-2.5 hover:border-accent/40">
      <Icon className="mt-0.5 h-4 w-4 text-accent" />
      <div>
        <div className="text-sm font-medium group-hover:text-accent-hover">{title}</div>
        <div className="text-xs text-haze">{body}</div>
      </div>
    </Link>
  );
}
