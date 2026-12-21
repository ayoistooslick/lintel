import { useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Play, RotateCcw, Search, SkipForward } from "../components/icons";
import { Card } from "../components/ui";
import { TOUR_LIST, useTour } from "../lib/tour";

interface HelpArticle {
  slug: string;
  title: string;
  tags: string[];
  body: string;
}

export const HELP_ARTICLES: HelpArticle[] = [
  {
    slug: "overview",
    title: "What is Lintel?",
    tags: ["overview", "getting started", "home"],
    body: "Lintel hosts real Tabbycat tournaments. Home is your overview. You create a tournament in Lintel, then manage teams, rounds, draws and results either in Lintel or in Tabbycat itself.",
  },
  {
    slug: "create-tournament",
    title: "Create your first tournament",
    tags: ["tournament", "create", "hosting", "free"],
    body: "Go to Tournaments, choose New tournament, give it a name and a web address, then create it. The slug becomes the tournament's address and its Tabbycat username. Preparation takes a few minutes.",
  },
  {
    slug: "free-plan",
    title: "What the Free plan includes",
    tags: ["free", "plan", "limit", "48 hours", "expiry"],
    body: "Free allows one living tournament at a time. You get every tournament tool while it lives. Each Free tournament is deleted 48 hours after creation, including its data. After it is deleted, you can create another. Expired tournaments do not count as living.",
  },
  {
    slug: "participants",
    title: "Add participants and teams",
    tags: ["participants", "setup", "teams", "import", "csv"],
    body: "Use Setup to change settings and import CSV files, use the Setup tab on the tournament page to type people in, or add records directly in Tabbycat. A CSV is checked before anything changes. The assistant can also import pasted data.",
  },
  {
    slug: "draws",
    title: "Create draws and rounds",
    tags: ["draws", "rounds", "motions", "manage"],
    body: "Open Run tournament to create rounds, motions and draws. Before a draw you need at least two teams, an adjudicator and a room. Every change is checked by Tabbycat before it is saved.",
  },
  {
    slug: "results",
    title: "Enter and publish results",
    tags: ["results", "publish", "ballots"],
    body: "Enter ballots in the Results tab of Run tournament, then publish the draw and results so the public Tabbycat pages show them.",
  },
  {
    slug: "tabbycat",
    title: "Use Tabbycat through Lintel",
    tags: ["tabbycat", "credentials", "login"],
    body: "Each tournament has its own Tabbycat username (the slug) and unique password. Open the tournament page, copy them, and type them at the Tabbycat login URL yourself. Lintel does not sign you in automatically. They are separate from your Lintel login. The password is never shown in the tournament list.",
  },
  {
    slug: "billing",
    title: "Billing, plans and subscriptions",
    tags: ["billing", "plans", "weekly", "monthly", "paystack", "ngn"],
    body: "Manage your plan on Billing. Weekly costs ₦5,000 for 7 days. Monthly costs ₦15,000 for a month and is better value. Card payments are in Nigerian naira (NGN) through Paystack. Access starts only after Paystack confirms the payment. Cancelling keeps access until the paid period ends.",
  },
  {
    slug: "account",
    title: "Account settings",
    tags: ["account", "timezone", "password"],
    body: "Update your name, timezone and password on Account. Your timezone controls daily assistant message resets. Changing your password signs out your other sessions.",
  },
  {
    slug: "tours",
    title: "Guided tours and progress",
    tags: ["tour", "walkthrough", "help", "checklist"],
    body: "The getting started tour moves across Home, Tournaments, Setup, Health & backups and Help. The tournament day tour follows one tournament through Setup, rounds and maintenance. Every tour shows Skip straight away. Close a tour to pause, resume where you stopped, restart it later or dismiss the whole getting-started experience. Your choice is saved to your account and follows you to other devices. You can restore or restart tours here at any time.",
  },
];

export function HelpPage() {
  const [params] = useSearchParams();
  const [q, setQ] = useState(() => params.get("q") ?? "");
  const { state, activeTour, start, resume, skip, dismissedAt, restoreOnboarding, skipAll, defaultInstanceId } = useTour();

  const results = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return HELP_ARTICLES;
    return HELP_ARTICLES.filter(
      (a) =>
        a.title.toLowerCase().includes(needle) ||
        a.body.toLowerCase().includes(needle) ||
        a.tags.some((t) => t.includes(needle)),
    );
  }, [q]);

  const firstInstance = defaultInstanceId ?? undefined;

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Help</h1>
        <p className="mt-1 text-sm text-haze">Search short guides, or follow a guided tour on the real pages.</p>
      </div>

      {dismissedAt !== null && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-ink-900/60 px-4 py-3 text-sm">
          <span className="text-haze">Getting started is hidden on Home. You can bring it back or start any tour below.</span>
          <button
            type="button"
            onClick={restoreOnboarding}
            className="rounded-md border border-line-strong bg-ink-850 px-2.5 py-1.5 text-xs text-mist hover:bg-ink-800"
          >
            Show getting started again
          </button>
        </div>
      )}

      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-haze" />
        <input
          data-tour="help-search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search help, for example: free plan, draw, credentials…"
          aria-label="Search help"
          className="w-full rounded-md border border-line-strong bg-ink-900 py-2 pl-9 pr-3 text-sm text-mist"
        />
      </div>

      <Card
        title="Guided tours"
        actions={
          <button
            type="button"
            onClick={skipAll}
            className="rounded-md border border-line-strong bg-ink-850 px-2.5 py-1.5 text-xs font-medium text-mist hover:bg-ink-800"
          >
            Skip all onboarding
          </button>
        }
      >
        <p className="text-sm text-haze">
          Each tour opens on the page it describes and moves across pages by itself. Close it at any time to pause. Your
          place is saved.
        </p>
        <div className="mt-3 grid gap-3 md:grid-cols-2">
          {TOUR_LIST.map((tour) => {
            const saved = state[tour.id];
            const isActive = activeTour === tour.id;
            const canStart = tour.id !== "tournament-day" || Boolean(firstInstance);
            return (
              <div key={tour.id} className="rounded-lg border border-line bg-ink-900/50 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-mist">{tour.name}</h3>
                  <span className="text-[11px] text-haze">{tour.steps.length} steps</span>
                </div>
                <p className="mt-1 text-xs leading-relaxed text-haze">{tour.summary}</p>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  {isActive ? (
                    <button
                      type="button"
                      onClick={skip}
                      className="inline-flex items-center gap-1 rounded-md border border-line-strong bg-ink-850 px-2.5 py-1.5 text-xs text-mist hover:bg-ink-800"
                    >
                      <SkipForward className="h-3 w-3" /> Skip tour
                    </button>
                  ) : saved?.status === "paused" ? (
                    <>
                      <button
                        type="button"
                        onClick={() => resume(tour.id)}
                        className="inline-flex items-center gap-1 rounded-md border border-primary bg-primary px-2.5 py-1.5 text-xs font-medium text-on-primary hover:bg-primary-hover"
                      >
                        <Play className="h-3 w-3" /> Resume tour
                      </button>
                      <button
                        type="button"
                        onClick={() => start(tour.id, { instanceId: firstInstance })}
                        disabled={!canStart}
                        className="inline-flex items-center gap-1 rounded-md border border-line-strong bg-ink-850 px-2.5 py-1.5 text-xs text-mist hover:bg-ink-800 disabled:opacity-50"
                      >
                        <RotateCcw className="h-3 w-3" /> Restart
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      onClick={() => start(tour.id, { instanceId: firstInstance })}
                      disabled={!canStart}
                      className="inline-flex items-center gap-1 rounded-md border border-primary bg-primary px-2.5 py-1.5 text-xs font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50"
                    >
                      <Play className="h-3 w-3" />
                      {saved?.status === "completed"
                        ? "Take it again"
                        : saved?.status === "skipped"
                          ? "Restart tour"
                          : "Start tour"}
                    </button>
                  )}
                  {!canStart && (
                    <span className="text-[11px] text-haze">Create a tournament first to use this tour.</span>
                  )}
                  {saved?.status === "completed" && <span className="text-[11px] text-moss-500">Completed</span>}
                  {saved?.status === "skipped" && <span className="text-[11px] text-haze">Skipped</span>}
                </div>
              </div>
            );
          })}
        </div>
      </Card>

      <div className="grid gap-3 md:grid-cols-2">
        {results.map((a) => (
          <Card key={a.slug} title={<span id={a.slug}>{a.title}</span>}>
            <p className="text-sm text-haze">{a.body}</p>
            <div className="mt-2 flex flex-wrap gap-1">
              {a.tags.map((t) => (
                <span key={t} className="rounded bg-ink-800 px-1.5 py-0.5 text-[10px] text-haze">
                  {t}
                </span>
              ))}
            </div>
          </Card>
        ))}
        {results.length === 0 && (
          <p className="text-sm text-haze">
            No guides match “{q}”. Try a different word, or ask the assistant.
          </p>
        )}
      </div>
      <p className="text-xs text-haze">
        Need more? Open the <Link to="/assistant" className="text-accent">assistant</Link> or visit{" "}
        <Link to="/support" className="text-accent">support</Link>.
      </p>
    </div>
  );
}
