import { useState } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle, ArrowRight, Boxes, CheckCircle2, Hammer, LifeBuoy, Loader2, Sparkles } from "lucide-react";
import { useApi, type InstanceDto, type JobDto } from "../lib/api";
import { useAuth } from "../lib/auth";
import { Badge, Card, Spinner, StatusPill, timeAgo } from "../components/ui";
import { DiscordInvite } from "../components/DiscordInvite";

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

  const [checklist, setChecklist] = useState<Record<string, boolean>>(() => {
    try {
      return JSON.parse(localStorage.getItem("lintel-checklist") || "{}");
    } catch {
      return {};
    }
  });
  const toggleStep = (key: string) => {
    const next = { ...checklist, [key]: !checklist[key] };
    setChecklist(next);
    try {
      localStorage.setItem("lintel-checklist", JSON.stringify(next));
    } catch {
      /* ignore */
    }
  };
  const steps = [
    { key: "create", label: "Create a tournament" },
    { key: "setup", label: "Add participants and settings" },
    { key: "rounds", label: "Create rounds and draws" },
    { key: "results", label: "Enter and publish results" },
    { key: "tabbycat", label: "Sign in to Tabbycat with credentials" },
  ];

  const list = instances.data?.instances ?? [];
  const running = list.filter((i) => i.status === "running");
  const needsAttention = list.filter(
    (i) =>
      i.status === "failed" ||
      i.status === "error" ||
      (i.status === "running" && i.healthStatus !== "healthy" && i.healthStatus !== "unknown"),
  );
  const processing = list.filter((i) => i.status === "deploying" || i.status === "deleting");
  const instanceName = (id: string | null) =>
    list.find((i) => i.id === id)?.name ?? (id ? "a deleted tournament" : "Lintel");

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight text-mist">
            {user?.name ? `Hello, ${user.name.split(" ")[0]}` : "Your tournaments"}
          </h1>
          <p className="mt-1 break-words text-sm text-haze">
            {user?.role === "admin" ? "Administrator" : "Organiser"}
          </p>
        </div>
        <Link
          to="/hosting"
          className="inline-flex items-center gap-2 rounded-md border border-primary bg-primary px-3.5 py-2 text-sm font-medium text-on-primary hover:bg-primary-hover"
        >
          <Boxes className="h-4 w-4" />
          Your tournaments
        </Link>
      </div>

      {hosting.data && !hosting.data.hostingAvailable && (
        <div className="rounded-md border border-amber-500/30 bg-amber-500/5 p-4">
          <div className="flex items-start gap-3">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
            <div className="min-w-0">
              <div className="text-sm font-medium text-mist">Database unavailable. Tournament creation is paused.</div>
              <p className="mt-1 break-words text-sm text-haze">
                Your account and existing tournaments are safe. Creation resumes when the database is reachable.
              </p>
            </div>
          </div>
        </div>
      )}

      <Card title="Getting started">
        <ul className="space-y-2">
          {steps.map((s) => (
            <li key={s.key} className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={!!checklist[s.key]}
                onChange={() => toggleStep(s.key)}
                className="h-4 w-4"
              />
              <span className={checklist[s.key] ? "text-haze line-through" : "text-mist"}>{s.label}</span>
            </li>
          ))}
        </ul>
      </Card>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Tournaments" value={list.length} />
        <Stat label="Running" value={running.length} tone="success" />
        <Stat label="Need attention" value={needsAttention.length} tone={needsAttention.length > 0 ? "danger" : "neutral"} />
        <Stat label="Working on it" value={processing.length} tone={processing.length > 0 ? "info" : "neutral"} />
      </div>

      {needsAttention.length > 0 && (
        <Card title="Needs attention">
          <div className="space-y-2">
            {needsAttention.map((instance) => (
              <Link
                key={instance.id}
                to={`/hosting/${instance.id}`}
                className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border border-rose-500/25 bg-rose-500/5 px-3 py-2.5 hover:border-rose-500/50"
              >
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium text-mist">{instance.name}</div>
                  <div className="break-words text-xs text-haze">
                    {instance.lastError ?? instance.healthMessage ?? "This tournament is not working as expected."}
                  </div>
                </div>
                <StatusPill status={instance.status === "running" ? instance.healthStatus : instance.status} />
              </Link>
            ))}
          </div>
        </Card>
      )}

      {list.length === 0 && !instances.loading ? (
        <Card>
          <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center">
            <div className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-signal/15">
              <Boxes className="h-5 w-5 text-accent" />
            </div>
            <div className="min-w-0 flex-1">
              <h2 className="text-sm font-semibold text-mist">Create your first tournament</h2>
              <p className="mt-1 text-sm text-haze">A real Tabbycat site with its own address. It starts empty.</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Link
                to="/assistant"
                className="inline-flex items-center gap-1.5 rounded-md border border-primary bg-primary px-3 py-2 text-sm font-medium text-on-primary hover:bg-primary-hover"
              >
                <Sparkles className="h-4 w-4" />
                Ask the assistant
              </Link>
              <Link
                to="/hosting"
                className="inline-flex items-center gap-1.5 rounded-md border border-line-strong bg-ink-850 px-3 py-2 text-sm text-mist hover:bg-ink-800"
              >
                Do it myself
              </Link>
            </div>
          </div>
        </Card>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Your tournaments" actions={<Link className="text-xs text-accent hover:text-accent-hover" to="/hosting">See all</Link>}>
          {instances.loading && <Spinner label="Loading tournaments…" />}
          <div className="space-y-2">
            {list.slice(0, 5).map((instance) => (
              <Link
                key={instance.id}
                to={`/hosting/${instance.id}`}
                className="flex min-w-0 items-center justify-between gap-3 rounded-md border border-line bg-ink-900/60 px-3 py-2.5 hover:border-line-strong"
              >
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium text-mist">{instance.name}</div>
                  <div className="truncate text-xs text-haze">
                    /t/{instance.slug}/ · {instance.rounds} rounds
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <StatusPill status={instance.status} />
                  <ArrowRight className="h-3.5 w-3.5 text-haze" />
                </div>
              </Link>
            ))}
            {!instances.loading && list.length === 0 && (
              <div className="text-sm text-haze">No tournaments yet.</div>
            )}
          </div>
        </Card>

        <Card title="Recent activity">
          {activity.loading && <Spinner label="Loading activity…" />}
          <div className="space-y-1.5">
            {(activity.data?.jobs ?? []).slice(0, 6).map((job) => (
              <div key={job.id} className="flex min-w-0 items-center justify-between gap-2 text-sm">
                <span className="min-w-0 truncate">
                  <span className="text-mist">{job.type.replace(/[._]/g, " · ")}</span>
                  {job.instanceId ? <span className="text-haze"> · {instanceName(job.instanceId)}</span> : null}
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  <StatusPill status={job.status} />
                  <span className="text-xs text-faint">{timeAgo(job.createdAt)}</span>
                </span>
              </div>
            ))}
            {activity.data && activity.data.jobs.length === 0 && (
              <div className="text-sm text-haze">
                Nothing yet. Actions appear here as they run.
              </div>
            )}
          </div>
        </Card>

        <Card title="Quick actions">
          <div className="grid gap-2">
            <QuickAction to="/assistant" icon={Sparkles} title="Ask the assistant" body="Say what you want in your own words." />
            <QuickAction to="/hosting" icon={Boxes} title="Create a tournament" body="A real Tabbycat tournament, ready to set up." />
            <QuickAction to="/setup" icon={Hammer} title="Set up a tournament" body="Add people from a file, or change settings." />
            <QuickAction to="/maintenance" icon={LifeBuoy} title="Check and back up" body="Find out what is wrong, or keep a safe copy." />
          </div>
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Setup requests" actions={<Link className="text-xs text-accent hover:text-accent-hover" to="/setup">Open setup</Link>}>
          <div className="space-y-1.5">
            {(activity.data?.setupRequests ?? []).slice(0, 5).map((req) => (
              <Link
                key={req.id}
                to={`/setup?instance=${req.instanceId}`}
                className="flex min-w-0 items-center justify-between gap-2 rounded px-1 py-1 text-sm hover:bg-ink-800/40"
              >
                <span className="min-w-0 truncate">
                  <span>{req.kind === "configure" ? "Settings change" : "Data import"}</span>
                  <span className="text-haze"> · {instanceName(req.instanceId)}</span>
                </span>
                <StatusPill status={req.status} />
              </Link>
            ))}
            {activity.data && activity.data.setupRequests.length === 0 && (
              <div className="text-sm text-haze">No setup jobs yet.</div>
            )}
          </div>
        </Card>

        <Card title="Next automatic checks" actions={<Link className="text-xs text-accent hover:text-accent-hover" to="/maintenance">Open maintenance</Link>}>
          <div className="space-y-1.5">
            {(activity.data?.upcomingMaintenance ?? []).slice(0, 5).map((sched) => (
              <div key={sched.id} className="flex min-w-0 items-center justify-between gap-2 text-sm">
                <span className="min-w-0 truncate">
                  {sched.kind === "health_check" ? "Health check" : "Backup"}
                  <span className="text-haze"> · {instanceName(sched.instanceId)}</span>
                </span>
                <span className="shrink-0 text-xs text-faint">
                  in {Math.max(1, Math.round((sched.nextRunAt - Date.now()) / 60000))} min
                </span>
              </div>
            ))}
            {activity.data && activity.data.upcomingMaintenance.length === 0 && (
              <div className="text-sm text-haze">Automatic checks are set up per tournament once it is created.</div>
            )}
          </div>
          {(activity.data?.maintenanceTasks ?? []).length > 0 && (
            <div className="mt-4 border-t border-line pt-3">
              <div className="label-caps mb-2 text-haze">Recent checks</div>
              <div className="space-y-1.5">
                {activity.data!.maintenanceTasks.slice(0, 4).map((task) => (
                  <div key={task.id} className="flex min-w-0 items-center justify-between gap-2 text-sm">
                    <span className="min-w-0 truncate text-mist">{task.summary || task.kind}</span>
                    <StatusPill status={task.status} />
                  </div>
                ))}
              </div>
            </div>
          )}
        </Card>
      </div>

      <DiscordInvite />

      {instances.error && <Badge tone="danger">{instances.error}</Badge>}
    </div>
  );
}

function Stat({
  label,
  value,
  tone = "neutral",
}: {
  label: string;
  value: number;
  tone?: "neutral" | "success" | "danger" | "info";
}) {
  const color =
    tone === "success"
      ? "text-moss-500"
      : tone === "danger"
        ? "text-rose-500"
        : tone === "info"
          ? "text-info"
          : "text-mist";
  return (
    <div className="panel min-w-0 p-4">
      <div className="label-caps truncate">{label}</div>
      <div className={`mt-1 flex items-baseline gap-2 text-2xl font-semibold ${color}`}>
        {value}
        {tone === "info" && value > 0 ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
        {tone === "success" && value > 0 ? <CheckCircle2 className="h-4 w-4" /> : null}
      </div>
    </div>
  );
}

function QuickAction({ to, icon: Icon, title, body }: { to: string; icon: typeof Boxes; title: string; body: string }) {
  return (
    <Link
      to={to}
      className="group flex min-w-0 items-start gap-3 rounded-md border border-line bg-ink-900/60 px-3 py-2.5 hover:border-accent/40"
    >
      <Icon className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
      <div className="min-w-0">
        <div className="text-sm font-medium group-hover:text-accent-hover">{title}</div>
        <div className="break-words text-xs text-haze">{body}</div>
      </div>
    </Link>
  );
}
