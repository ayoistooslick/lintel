import { Link, Navigate, useNavigate } from "react-router-dom";
import { ArrowRight, Boxes, CheckCircle2, Play, RotateCcw, Sparkles, Users } from "../components/icons";
import { useAuth } from "../lib/auth";
import { useTour } from "../lib/tour";

const steps = [
  {
    icon: Boxes,
    title: "Create your first tournament",
    body: "Give it a name and a web address. Lintel prepares a real Tabbycat site for you.",
  },
  {
    icon: Users,
    title: "Add your people",
    body: "Add institutions, teams, speakers, adjudicators and rooms. You can ask the assistant or attach a CSV.",
  },
  {
    icon: Sparkles,
    title: "Let the assistant run the day",
    body: "Ask for the next round, motions, the draw or standings. It checks the real tournament state before acting.",
  },
];

export function OnboardingPage() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const { state, hydrated, dismissedAt, activeTour, start, resume, skipAll } = useTour();
  const tour = state["getting-started"];

  if (!hydrated) {
    return <div className="grid min-h-[40vh] place-items-center text-sm text-haze">Loading your setup…</div>;
  }

  // Returning users go straight to the dashboard instead of seeing onboarding
  // again. Only a paused tour can bring them back here to continue.
  const returning = dismissedAt !== null || tour?.status === "completed" || tour?.status === "skipped";
  if (returning) return <Navigate to="/dashboard" replace />;

  const paused = tour?.status === "paused" || tour?.status === "running";
  const begin = () => {
    if (paused) resume("getting-started");
    else start("getting-started");
  };
  const skip = () => {
    skipAll();
    navigate("/dashboard", { replace: true });
  };

  return (
    <div className="mx-auto max-w-2xl space-y-5">
      <div>
        <div className="inline-flex items-center gap-2 rounded-full border border-signal/25 bg-signal/10 px-3 py-1 text-[11px] font-medium text-accent">
          <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
          Welcome to Lintel
        </div>
        <h1 className="mt-3 text-2xl font-semibold tracking-tight text-mist">
          {user?.name ? `Welcome, ${user.name.split(" ")[0]}.` : "Welcome."} Let's set up your tournament.
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-haze">
          Take a short guided tour of the real pages, or go straight to your dashboard. You can restart the tour from
          Help at any time.
        </p>
      </div>

      <ol className="grid gap-3 sm:grid-cols-3">
        {steps.map(({ icon: Icon, title, body }, index) => (
          <li key={title} className="panel p-4">
            <div className="flex items-center gap-2">
              <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-signal/20 bg-signal/10">
                <Icon className="h-4 w-4 text-accent" aria-hidden="true" />
              </span>
              <span className="font-mono text-[11px] text-haze">0{index + 1}</span>
            </div>
            <h2 className="mt-3 text-sm font-semibold text-mist">{title}</h2>
            <p className="mt-1 text-xs leading-relaxed text-haze">{body}</p>
          </li>
        ))}
      </ol>

      <div className="panel flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-sm font-medium text-mist">
            <CheckCircle2 className="h-4 w-4 text-moss-500" aria-hidden="true" />
            {paused ? "Your tour is saved" : "Guided setup tour"}
          </div>
          <p className="mt-1 text-xs text-haze">
            {activeTour === "getting-started"
              ? "The tour is running. It moves across pages by itself."
              : paused
                ? "Continue from the step where you stopped, or start again."
                : "Seven short steps across Home, Tournaments, Setup, Health and Help."}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={begin}
            className="inline-flex items-center gap-2 rounded-md border border-primary bg-primary px-3.5 py-2 text-sm font-medium text-on-primary hover:bg-primary-hover"
          >
            {paused ? <RotateCcw className="h-4 w-4" /> : <Play className="h-4 w-4" />}
            {paused ? "Continue the tour" : "Start Tour"}
          </button>
          <button
            type="button"
            onClick={skip}
            className="inline-flex items-center gap-2 rounded-md border border-line-strong bg-ink-850 px-3.5 py-2 text-sm text-mist hover:bg-ink-800"
          >
            Go to dashboard
            <ArrowRight className="h-4 w-4" />
          </button>
        </div>
      </div>

      <p className="text-xs text-haze">
        Prefer to explore on your own?{" "}
        <Link to="/dashboard" className="text-accent hover:underline">
          Open your dashboard
        </Link>
        . Skipping onboarding hides the checklist and tour prompts; you can restore them from Help.
      </p>
    </div>
  );
}
