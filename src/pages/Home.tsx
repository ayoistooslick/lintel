import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
  AlertTriangle,
  ArrowRight,
  BookOpen,
  Boxes,
  CheckCircle2,
  Hammer,
  LifeBuoy,
  Loader2,
  Play,
  RotateCcw,
  Sparkles,
} from "../components/icons";
import { api, useApi, type InstanceDto, type JobDto } from "../lib/api";
import { useAuth } from "../lib/auth";
import { useSubscription } from "../lib/subscription";
import { useTour } from "../lib/tour";
import { Badge, Card, Spinner, StatusPill, timeAgo } from "../components/ui";
import { DiscordInvite } from "../components/DiscordInvite";
import { PageHelp } from "../components/Help";

interface ActivityPayload {
  jobs: (JobDto & { instance_id: string | null })[];
  setupRequests: { id: string; instanceId: string; kind: string; status: string; error: string | null; createdAt: number }[];
  maintenanceTasks: { id: string; instanceId: string; kind: string; status: string; summary: string; createdAt: number }[];
  upcomingMaintenance: { id: string; instanceId: string; kind: string; intervalMinutes: number; nextRunAt: number; lastRunAt: number | null }[];
}

const CHECKLIST_KEY = "lintel-checklist";

function loadLocalChecklist(): Record<string, boolean> {
  try {
    return JSON.parse(localStorage.getItem(CHECKLIST_KEY) || "{}") as Record<string, boolean>;
  } catch {
    return {};
  }
}

export function HomePage() {
  const { user } = useAuth();
  const [params] = useSearchParams();
  const welcome = params.get("welcome") === "1";
  const subscription = useSubscription();
  const { state, activeTour, start, restart, resume, skip, dismissedAt, dismissOnboarding, skipAll } = useTour();
  const instances = useApi<{ instances: InstanceDto[] }>("/api/instances", { pollMs: 5000 });
  const activity = useApi<ActivityPayload>("/api/activity", { pollMs: 5000 });
  const hosting = useApi<{ hostingAvailable: boolean; note?: string }>("/api/hosting/status");

  const [checklist, setChecklist] = useState<Record<string, boolean>>(() => loadLocalChecklist());

  // The account copy is the source of truth across devices. Local storage
  // still answers immediately, and is used when the request fails.
  useEffect(() => {
    let alive = true;
    api
      .get<{ checklist?: Record<string, boolean> }>("/api/onboarding")
      .then((res) => {
        if (!alive || !res?.checklist) return;
        setChecklist((local) => ({ ...local, ...res.checklist }));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const toggleStep = (key: string) => {
    const next = { ...checklist, [key]: !checklist[key] };
    setChecklist(next);
    try {
      localStorage.setItem(CHECKLIST_KEY, JSON.stringify(next));
    } catch {
      /* storage may be unavailable */
    }
    void api.patch("/api/onboarding", { checklist: next }).catch(() => undefined);
  };

  const steps = [
    { key: "create", label: "Create a tournament", to: "/hosting" },
    { key: "setup", label: "Add participants and settings", to: "/setup" },
    { key: "rounds", label: "Create rounds and draws", to: "/hosting" },
    { key: "results", label: "Enter and publish results", to: "/hosting" },
    { key: "tabbycat", label: "Sign in to Tabbycat with credentials", to: "/hosting" },
  ];

  const list = instances.data?.instances ?? [];
  const firstInstance = list[0] ?? null;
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

  const doneCount = steps.filter((step) => checklist[step.key]).length;
  const entitlements = subscription.access?.entitlements;
  const planName = entitlements?.planName ?? (subscription.active ? "Paid" : "Free");
  const welcomeTour = state["getting-started"];
  const tournamentTour = state["tournament-day"];

  return (
    <div className="space-y-6">
      <div data-tour="home-welcome" className="space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-xl font-semibold tracking-tight text-mist">
              {user?.name ? `Hello, ${user.name.split(" ")[0]}` : "Your tournaments"}
            </h1>
            <p className="mt-1 break-words text-sm text-haze">
              {user?.role === "admin" ? "Administrator" : "Organiser"} · {planName} plan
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
        <PageHelp topic="home" />
      </div>

      {welcome && dismissedAt === null && (
        <div className="rounded-lg border border-moss-600/35 bg-moss-600/10 px-4 py-3 text-sm text-mist">
          <div className="font-medium">Your account is ready.</div>
          <p className="mt-1 break-words text-haze">
            Follow the checklist below, or take the short guided tour. The tour moves across pages by itself, and you
            can pause or skip it at any time.
          </p>
        </div>
      )}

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

      {dismissedAt === null && (
      <div className="grid gap-4 lg:grid-cols-3">
        <Card
          data-tour="getting-started"
          title="Getting started"
          actions={
            <span className="text-xs text-haze">
              {doneCount} of {steps.length} done
            </span>
          }
          className="lg:col-span-2"
        >
          <div className="mb-3 h-1.5 overflow-hidden rounded-full bg-ink-800" aria-hidden="true">
            <div
              className="h-full rounded-full bg-signal transition-all"
              style={{ width: `${Math.round((doneCount / steps.length) * 100)}%` }}
            />
          </div>
          <ul className="space-y-2">
            {steps.map((s) => (
              <li key={s.key} className="flex items-center gap-2 text-sm">
                <input
                  id={`checklist-${s.key}`}
                  type="checkbox"
                  checked={!!checklist[s.key]}
                  onChange={() => toggleStep(s.key)}
                  className="h-4 w-4 shrink-0"
                />
                <label
                  htmlFor={`checklist-${s.key}`}
                  className={`min-w-0 flex-1 break-words ${checklist[s.key] ? "text-haze line-through" : "text-mist"}`}
                >
                  {s.label}
                </label>
                <Link to={s.to} className="shrink-0 text-xs text-accent hover:text-accent-hover">
                  Open
                </Link>
              </li>
            ))}
          </ul>
        </Card>

        <Card title="Guided tours">
          <p className="text-sm leading-relaxed text-haze">
            Learn the real pages with Driver.js tours. Close a tour to pause; your step is saved to your account.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
            <button
              type="button"
              onClick={skipAll}
              className="text-xs font-semibold text-accent underline decoration-line-strong underline-offset-2 hover:text-accent-hover"
            >
              Skip all onboarding
            </button>
            <button
              type="button"
              onClick={dismissOnboarding}
              className="text-xs font-medium text-haze underline decoration-line-strong underline-offset-2 hover:text-mist"
            >
              Dismiss getting started
            </button>
          </div>
          <div className="mt-4 space-y-2">
            {activeTour ? (
              <button
                type="button"
                onClick={skip}
                className="flex w-full items-center justify-center gap-2 rounded-md border border-line-strong bg-ink-850 px-3 py-2 text-sm text-mist hover:bg-ink-800"
              >
                Skip the current tour
              </button>
            ) : welcomeTour?.status === "paused" ? (
              <>
                <button
                  type="button"
                  onClick={() => resume("getting-started")}
                  className="flex w-full items-center justify-center gap-2 rounded-md border border-primary bg-primary px-3 py-2 text-sm font-medium text-on-primary hover:bg-primary-hover"
                >
                  <Play className="h-4 w-4" /> Resume getting started
                </button>
                <button
                  type="button"
                  onClick={() => restart("getting-started")}
                  className="flex w-full items-center justify-center gap-2 rounded-md border border-line-strong bg-ink-850 px-3 py-2 text-sm text-mist hover:bg-ink-800"
                >
                  <RotateCcw className="h-4 w-4" /> Restart tour
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => start("getting-started")}
                className="flex w-full items-center justify-center gap-2 rounded-md border border-primary bg-primary px-3 py-2 text-sm font-medium text-on-primary hover:bg-primary-hover"
              >
                <Play className="h-4 w-4" /> Start getting started tour
              </button>
            )}
            {!activeTour &&
              (tournamentTour?.status === "paused" && firstInstance ? (
                <button
                  type="button"
                  onClick={() => resume("tournament-day")}
                  className="flex w-full items-center justify-center gap-2 rounded-md border border-line-strong bg-ink-850 px-3 py-2 text-sm text-mist hover:bg-ink-800"
                >
                  <Play className="h-4 w-4" /> Resume tournament walkthrough
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!firstInstance}
                  onClick={() => start("tournament-day", { instanceId: firstInstance?.id })}
                  className="flex w-full items-center justify-center gap-2 rounded-md border border-line-strong bg-ink-850 px-3 py-2 text-sm text-mist hover:bg-ink-800 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Play className="h-4 w-4" /> Tournament day walkthrough
                </button>
              ))}
            {!firstInstance && (
              <p className="text-xs text-haze">Create a tournament to unlock the tournament day walkthrough.</p>
            )}
          </div>
          <div className="mt-4 border-t border-line pt-3 text-xs text-haze">
            <Link to="/help" className="inline-flex items-center gap-1.5 text-accent hover:text-accent-hover">
              <BookOpen className="h-3.5 w-3.5" /> Search all help guides
            </Link>
          </div>
        </Card>
      </div>
      )}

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

      <div className="grid gap-4 lg:grid-cols-3">
        <Card
          className="lg:col-span-2"
          title="Your tournaments"
          actions={<Link className="text-xs text-accent hover:text-accent-hover" to="/hosting">See all</Link>}
        >
          {instances.loading && <Spinner label="Loading tournaments…" />}
          {list.length === 0 && !instances.loading ? (
            <div className="flex flex-col items-start gap-3 rounded-md border border-line bg-ink-900/60 p-4 sm:flex-row sm:items-center">
              <div className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-signal/15">
                <Boxes className="h-5 w-5 text-accent" />
              </div>
              <div className="min-w-0 flex-1">
                <h3 className="text-sm font-semibold text-mist">Create your first tournament</h3>
                <p className="mt-1 text-sm text-haze">
                  A real Tabbycat site with its own address. It starts empty. Free includes one living tournament for 48
                  hours.
                </p>
              </div>
              <Link
                to="/hosting"
                className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-primary bg-primary px-3 py-2 text-sm font-medium text-on-primary hover:bg-primary-hover"
              >
                Go to tournaments
              </Link>
            </div>
          ) : (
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
            </div>
          )}
        </Card>

        <Card data-tour="home-quick-actions" title="Quick actions">
          <div className="grid gap-2">
            <QuickAction to="/assistant" icon={Sparkles} title="Ask the assistant" body="Say what you want in your own words." />
            <QuickAction to="/hosting" icon={Boxes} title="Create a tournament" body="A real Tabbycat tournament, ready to set up." />
            <QuickAction to="/setup" icon={Hammer} title="Set up a tournament" body="Add people from a file, or change settings." />
            <QuickAction to="/maintenance" icon={LifeBuoy} title="Check and back up" body="Find out what is wrong, or keep a safe copy." />
          </div>
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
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
              <div className="text-sm text-haze">Nothing yet. Actions appear here as they run.</div>
            )}
          </div>
        </Card>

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
