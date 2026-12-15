import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { HelpCircle, Lightbulb, Play, X } from "lucide-react";
import { useTour, type TourContext, type TourId } from "../lib/tour";

interface PageHelpContent {
  title: string;
  summary: string;
  tips: string[];
  search: string;
  tourId?: TourId;
}

/** Short, page-specific explanations used by the contextual help blocks. */
export const PAGE_HELP: Record<string, PageHelpContent> = {
  home: {
    title: "How Home works",
    summary: "Home is your overview. It shows what needs attention before you open a tournament.",
    tips: [
      "The checklist tracks your first tournament from creation to sign-in.",
      "Numbers at the top count your living tournaments and anything that needs attention.",
      "Billing, your account and sign-out are in the account menu.",
    ],
    search: "overview",
    tourId: "getting-started",
  },
  hosting: {
    title: "How tournaments work",
    summary: "A tournament is a real Tabbycat site with its own address and login.",
    tips: [
      "New tournament creates the site. Preparation takes a few minutes.",
      "The Free plan allows one living tournament at a time. It is deleted 48 hours after creation.",
      "Open a tournament to run it, read its Tabbycat credentials, or change its address visibility.",
    ],
    search: "create",
    tourId: "getting-started",
  },
  setup: {
    title: "How Setup works",
    summary: "Setup changes the selected tournament. Choose the tournament first, then pick a tab.",
    tips: [
      "Settings changes are checked by Tabbycat before they are saved.",
      "CSV imports are checked first. Nothing changes until you press Add to the tournament.",
      "You can also add people by hand on the tournament page in Tabbycat.",
    ],
    search: "participants",
  },
  tournament: {
    title: "How this tournament page works",
    summary: "This page controls one Tabbycat site and shows the credentials to sign in to it.",
    tips: [
      "Run tournament opens rounds, motions, draws and results.",
      "Tabbycat credentials are for Tabbycat, not Lintel. The username is always the slug.",
      "Health checks and backups are on the Health & backups page.",
    ],
    search: "tabbycat",
    tourId: "tournament-day",
  },
  manage: {
    title: "How Run tournament works",
    summary: "Use these tabs to run the event. Every change is checked by Tabbycat before it is saved.",
    tips: [
      "Add teams, adjudicators and rooms in Setup before making a draw.",
      "Motions belong to rounds. Create a round before you add its motions.",
      "Publish draw and results when you are ready for the public pages to show them.",
    ],
    search: "draws",
  },
  maintenance: {
    title: "How Health & backups works",
    summary: "Check that the tournament works, keep tested backups and update Tabbycat safely.",
    tips: [
      "Health checks and backups run automatically for each tournament.",
      "A backup is tested before you rely on it. Download a copy to keep it off Lintel.",
      "Making backups, restoring and updating need a Weekly or Monthly plan.",
    ],
    search: "expiry",
  },
  billing: {
    title: "How billing works",
    summary: "Choose Free, Weekly or Monthly. Card payments are in Nigerian naira (NGN) through Paystack.",
    tips: [
      "Free allows one living tournament at a time for 48 hours.",
      "Weekly costs ₦5,000 for 7 days. Monthly costs ₦15,000 for a month and costs less per day.",
      "Access starts only after Paystack confirms the payment. Cancelling keeps access until the paid period ends.",
    ],
    search: "billing",
  },
  account: {
    title: "How account settings work",
    summary: "Change your name, timezone and password here.",
    tips: [
      "Your timezone controls when the daily assistant message count resets.",
      "Changing your password signs out your other sessions.",
      "Sign out everywhere ends every session, including this one.",
    ],
    search: "account",
  },
};

/**
 * Inline help for one section. It opens on click, closes on Escape, and links
 * to the searchable Help page for the longer explanation.
 */
export function HelpTip({
  title,
  children,
  search,
  className = "",
}: {
  title: string;
  children: ReactNode;
  search?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const wrapRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    const onPointerDown = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node | null;
      if (wrapRef.current && target && !wrapRef.current.contains(target)) setOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("touchstart", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("touchstart", onPointerDown);
    };
  }, [open]);

  return (
    <span ref={wrapRef} className={`relative inline-flex ${className}`}>
      <button
        type="button"
        aria-label={`Help: ${title}`}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex h-5 w-5 items-center justify-center rounded-full text-haze hover:bg-ink-800 hover:text-mist"
      >
        <HelpCircle className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
      {open && (
        <span
          id={id}
          role="dialog"
          aria-label={title}
          className="absolute right-0 top-6 z-30 block w-72 max-w-[calc(100vw-2rem)] rounded-lg border border-line-strong bg-ink-850 p-3 text-left text-xs font-normal leading-relaxed text-haze shadow-2xl"
        >
          <span className="mb-1 flex items-center justify-between gap-2">
            <span className="font-semibold text-mist">{title}</span>
            <button
              type="button"
              aria-label="Close help"
              onClick={() => setOpen(false)}
              className="rounded p-0.5 text-haze hover:text-mist"
            >
              <X className="h-3 w-3" aria-hidden="true" />
            </button>
          </span>
          <span className="block">{children}</span>
          {search && (
            <Link
              to={`/help?q=${encodeURIComponent(search)}`}
              className="mt-2 inline-block font-medium text-accent hover:text-accent-hover"
              onClick={() => setOpen(false)}
            >
              Read more in Help
            </Link>
          )}
        </span>
      )}
    </span>
  );
}

/**
 * The short help block under a page heading. It is collapsed by default so it
 * explains without pushing the page's real work down.
 */
export function PageHelp({
  topic,
  tourContext,
}: {
  topic: keyof typeof PAGE_HELP | string;
  tourContext?: TourContext;
}) {
  const content = PAGE_HELP[topic] ?? PAGE_HELP.home!;
  const [open, setOpen] = useState(false);
  const { start, state, activeTour } = useTour();
  const saved = content.tourId ? state[content.tourId] : undefined;

  return (
    <div className="rounded-lg border border-line bg-ink-900/50">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          className="inline-flex min-w-0 items-center gap-2 text-left text-xs text-haze hover:text-mist"
        >
          <Lightbulb className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
          <span className="truncate font-medium text-mist">{content.title}</span>
          <span className="hidden truncate sm:inline">· {content.summary}</span>
        </button>
        <div className="flex shrink-0 items-center gap-2">
          {content.tourId && activeTour !== content.tourId && (
            <button
              type="button"
              onClick={() => start(content.tourId!, tourContext)}
              className="inline-flex items-center gap-1 rounded-md border border-line-strong bg-ink-850 px-2 py-1 text-[11px] font-medium text-mist hover:bg-ink-800"
            >
              <Play className="h-3 w-3" aria-hidden="true" />
              {saved?.status === "paused" ? "Resume tour" : "Take the tour"}
            </button>
          )}
          <Link
            to={`/help?q=${encodeURIComponent(content.search)}`}
            className="text-[11px] font-medium text-accent hover:text-accent-hover"
          >
            Help
          </Link>
        </div>
      </div>
      {open && (
        <div className="border-t border-line px-3 py-3 text-xs leading-relaxed text-haze">
          <p>{content.summary}</p>
          <ul className="mt-2 space-y-1">
            {content.tips.map((tip) => (
              <li key={tip} className="flex items-start gap-2">
                <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-accent" aria-hidden="true" />
                <span>{tip}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
