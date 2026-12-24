import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { driver, type DriveStep, type Driver } from "driver.js";
import "driver.js/dist/driver.css";
import { api } from "./api";

export type TourId = "getting-started" | "tournament-day";

export interface TourContext {
  instanceId?: string;
}

interface TourStepDefinition {
  /** Route the step lives on. `:id` is replaced with the tournament id. */
  route: (ctx: TourContext) => string;
  /** CSS selector of the real element this step highlights. */
  target: string;
  title: string;
  description: string;
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
  /** A missing optional element is skipped instead of stopping the tour. */
  optional?: boolean;
}

export interface TourDefinition {
  id: TourId;
  name: string;
  summary: string;
  steps: TourStepDefinition[];
}

const instanceRoute = (suffix: string) => (ctx: TourContext) =>
  ctx.instanceId ? `/hosting/${ctx.instanceId}${suffix}` : "/hosting";

export const TOURS: Record<TourId, TourDefinition> = {
  "getting-started": {
    id: "getting-started",
    name: "Getting started",
    summary: "Create a tournament, find Setup, and learn where health checks and help live.",
    steps: [
      {
        route: () => "/dashboard",
        target: '[data-tour="home-welcome"]',
        title: "Welcome to Lintel",
        description: "This is your home page. It shows your account, your tournaments and what needs attention.",
        side: "bottom",
        align: "start",
      },
      {
        route: () => "/dashboard",
        target: '[data-tour="getting-started"]',
        title: "Follow the checklist",
        description: "Tick each step as you finish it. Your progress is saved to your account, so it follows you to another device.",
        side: "bottom",
        align: "start",
      },
      {
        route: () => "/hosting",
        target: '[data-tour="new-tournament"]',
        title: "Create a tournament",
        description: "Choose New tournament, give it a name and a web address, then wait while Tabbycat is prepared. The Free plan allows one living tournament for 48 hours.",
        side: "bottom",
        align: "end",
      },
      {
        route: () => "/hosting",
        target: '[data-tour="tournament-list"]',
        title: "Open a tournament",
        description: "Each card opens the tournament page. From there you run the tournament, read its Tabbycat login and change settings.",
        side: "top",
        align: "start",
        optional: true,
      },
      {
        route: () => "/setup",
        target: '[data-tour="setup-page"]',
        title: "Set up the people and options",
        description: "Setup is where you add teams, speakers, adjudicators and rooms. You can type them in, or import CSV files.",
        side: "bottom",
        align: "start",
      },
      {
        route: () => "/maintenance",
        target: '[data-tour="maintenance-page"]',
        title: "Check health and backups",
        description: "Health checks and tested backups live here. Free accounts can read this page; making backups, restoring and updating need a paid plan.",
        side: "bottom",
        align: "start",
      },
      {
        route: () => "/help",
        target: '[data-tour="help-search"]',
        title: "Find help in your own words",
        description: "Search short task guides here. You can restart this tour or open a tournament walkthrough at any time.",
        side: "bottom",
        align: "start",
      },
    ],
  },
  "tournament-day": {
    id: "tournament-day",
    name: "Tournament day walkthrough",
    summary: "Go from the tournament page to Setup, rounds and results, and maintenance.",
    steps: [
      {
        route: () => "/hosting",
        target: '[data-tour="tournament-list"]',
        title: "Your tournament",
        description: "Open the tournament you want to work on. This walkthrough follows the real pages for that tournament.",
        side: "top",
        align: "start",
        optional: true,
      },
      {
        route: instanceRoute(""),
        target: '[data-tour="tournament-header"]',
        title: "Tournament control room",
        description: "Start, stop or rebuild the site here. The Tabbycat sign-in and the tournament address are on this page too.",
        side: "bottom",
        align: "start",
      },
      {
        route: instanceRoute(""),
        target: '[data-tour="tabbycat-credentials"]',
        title: "Tabbycat credentials",
        description: "Use these details to sign in to Tabbycat itself. The username is always the tournament slug. Copy them instead of retyping.",
        side: "top",
        align: "start",
      },
      {
        route: instanceRoute(""),
        target: '[data-tour="getting-started"]',
        title: "Next steps",
        description: "The getting started card links to each part of the workflow: add data, set options, then run rounds.",
        side: "top",
        align: "start",
        optional: true,
      },
      {
        route: (ctx) => (ctx.instanceId ? `/setup?instance=${encodeURIComponent(ctx.instanceId)}` : "/setup"),
        target: '[data-tour="setup-tabs"]',
        title: "Settings and imports",
        description: "Change tournament settings or import a checked CSV file. Nothing changes until you confirm it.",
        side: "bottom",
        align: "start",
        optional: true,
      },
      {
        route: instanceRoute("/manage"),
        target: '[data-tour="manage-tabs"]',
        title: "Rounds, motions and results",
        description: "Run the tournament from these tabs. Create rounds and motions, make the draw, enter ballots and publish results.",
        side: "bottom",
        align: "center",
        optional: true,
      },
      {
        route: (ctx) => (ctx.instanceId ? `/maintenance?instance=${encodeURIComponent(ctx.instanceId)}` : "/maintenance"),
        target: '[data-tour="maintenance-page"]',
        title: "Keep it healthy",
        description: "After the event, check health and download a tested backup. Paid plans can make, restore and update backups here.",
        side: "bottom",
        align: "start",
      },
    ],
  },
};

export const TOUR_LIST: TourDefinition[] = [TOURS["getting-started"], TOURS["tournament-day"]];

export type TourStatus = "running" | "paused" | "completed" | "skipped";

interface StoredTourState {
  status: TourStatus;
  index: number;
  ctx: TourContext;
  updatedAt: number;
}

export type TourStateMap = Partial<Record<TourId, StoredTourState>>;

const STATE_KEY = "lintel-tour-state";
const DISMISSED_KEY = "lintel-onboarding-dismissed";

function loadDismissed(): number | null {
  try {
    const raw = localStorage.getItem(DISMISSED_KEY);
    const value = raw ? Number(raw) : NaN;
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

function saveDismissed(value: number | null): void {
  try {
    if (value === null) localStorage.removeItem(DISMISSED_KEY);
    else localStorage.setItem(DISMISSED_KEY, String(value));
  } catch {
    /* storage may be unavailable */
  }
}

function loadStoredState(): TourStateMap {
  try {
    const raw = localStorage.getItem(STATE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as TourStateMap;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveStoredState(state: TourStateMap): void {
  try {
    localStorage.setItem(STATE_KEY, JSON.stringify(state));
  } catch {
    /* storage may be unavailable */
  }
}

function sameRoute(current: string, target: string): boolean {
  return current === target;
}

interface TourContextValue {
  state: TourStateMap;
  /** Id of the tour that is open right now, or null. */
  activeTour: TourId | null;
  start: (tourId: TourId, ctx?: TourContext) => void;
  restart: (tourId: TourId, ctx?: TourContext) => void;
  resume: (tourId: TourId) => void;
  skip: () => void;
  /** Timestamp when the whole getting-started experience was dismissed. */
  dismissedAt: number | null;
  /** Hide the checklist and tour prompts until the person restores them. */
  dismissOnboarding: () => void;
  /** Skip every tour and checklist item on this account. */
  skipAll: () => void;
  /** Show the getting-started experience again. */
  restoreOnboarding: () => void;
  /** Where to start the walkthrough: an existing tournament, or none. */
  defaultInstanceId: string | null;
  setDefaultInstanceId: (id: string | null) => void;
  /** True once account onboarding progress has been read (or the read failed). */
  hydrated: boolean;
}

const TourContext = createContext<TourContextValue | null>(null);

interface ActiveTour {
  tourId: TourId;
  index: number;
  ctx: TourContext;
}

function initialActiveTour(): ActiveTour | null {
  if (loadDismissed() !== null) return null;
  const stored = loadStoredState();
  for (const tour of TOUR_LIST) {
    const saved = stored[tour.id];
    if (saved?.status === "running") {
      return { tourId: tour.id, index: Math.max(0, saved.index), ctx: saved.ctx ?? {} };
    }
  }
  return null;
}

export function TourProvider({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const location = useLocation();
  const [state, setState] = useState<TourStateMap>(() => loadStoredState());
  const [dismissedAt, setDismissedAt] = useState<number | null>(() => loadDismissed());
  // A refresh restores the tour that was running, not just a saved index.
  const [active, setActive] = useState<ActiveTour | null>(() => initialActiveTour());
  const [defaultInstanceId, setDefaultInstanceId] = useState<string | null>(null);
  const [hydrated, setHydrated] = useState(false);

  const driverRef = useRef<Driver | null>(null);
  const movingRef = useRef(false);
  const currentIndexRef = useRef(0);
  const activeRef = useRef<ActiveTour | null>(null);
  const pendingRouteRef = useRef<string | null>(null);
  const restoredRef = useRef(active !== null);
  const locationRef = useRef(`${location.pathname}${location.search}`);
  locationRef.current = `${location.pathname}${location.search}`;
  activeRef.current = active;

  const persist = useCallback((tourId: TourId, next: StoredTourState) => {
    setState((previous) => {
      const merged = { ...previous, [tourId]: next };
      saveStoredState(merged);
      return merged;
    });
    try {
      void api
        .patch("/api/onboarding", { tourState: { [tourId]: next } })
        .catch(() => undefined);
    } catch {
      /* tests and signed-out shells have no API */
    }
  }, []);

  // Know whether there is a tournament to walk through on the Help page.
  useEffect(() => {
    let alive = true;
    api
      .get<{ instances?: { id: string }[] }>("/api/instances")
      .then((res) => {
        if (!alive) return;
        const first = res?.instances?.[0]?.id ?? null;
        setDefaultInstanceId((previous) => previous ?? first);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  // Read saved progress once on mount. Local storage answers immediately; the
  // account copy keeps progress across devices when the request succeeds.
  useEffect(() => {
    let alive = true;
    const requestedAt = Date.now();
    api
      .get<{ tourState?: TourStateMap; dismissedAt?: number | null }>("/api/onboarding")
      .then((res) => {
        if (!alive) return;
        if (res?.tourState) {
          setState((previous) => {
            const merged: TourStateMap = { ...(res.tourState ?? {}) };
            for (const id of Object.keys(previous) as TourId[]) {
              const local = previous[id];
              const remote = merged[id];
              if (local && (!remote || local.updatedAt >= remote.updatedAt)) merged[id] = local;
            }
            saveStoredState(merged);
            return merged;
          });
        }
        // The account is the source of truth across devices. A dismissal on
        // one device must hide onboarding on every device after this load.
        // A response without this field (older server or a test stub) leaves
        // the local choice alone. A stale null response must not undo a
        // dismissal that happened while the request was still in flight.
        if (res && Object.prototype.hasOwnProperty.call(res, "dismissedAt")) {
          const accountDismissed = res.dismissedAt ?? null;
          setDismissedAt((previous) => {
            if (accountDismissed === null && previous !== null && previous > requestedAt) return previous;
            saveDismissed(accountDismissed);
            return accountDismissed;
          });
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (alive) setHydrated(true);
      });
    return () => {
      alive = false;
    };
  }, []);

  const destroyDriver = useCallback(() => {
    const current = driverRef.current;
    if (!current) return;
    movingRef.current = true;
    try {
      current.destroy();
    } catch {
      /* already gone */
    }
    driverRef.current = null;
    movingRef.current = false;
  }, []);

  const mark = useCallback(
    (tourId: TourId, status: TourStatus, index: number, ctx: TourContext) => {
      persist(tourId, { status, index, ctx, updatedAt: Date.now() });
    },
    [persist],
  );

  const moveTo = useCallback(
    (tourId: TourId, index: number, ctx: TourContext) => {
      const def = TOURS[tourId];
      if (!def || index < 0) return;
      if (index >= def.steps.length) {
        destroyDriver();
        setActive(null);
        mark(tourId, "completed", def.steps.length - 1, ctx);
        return;
      }
      destroyDriver();
      const next = { tourId, index, ctx };
      pendingRouteRef.current = def.steps[index]?.route(ctx) ?? null;
      setActive(next);
      mark(tourId, "running", index, ctx);
    },
    [destroyDriver, mark],
  );

  const skip = useCallback(() => {
    const current = activeRef.current;
    destroyDriver();
    pendingRouteRef.current = null;
    setActive(null);
    if (current) mark(current.tourId, "skipped", current.index, current.ctx);
  }, [destroyDriver, mark]);

  const restoreOnboarding = useCallback(() => {
    setDismissedAt(null);
    saveDismissed(null);
    void api.patch("/api/onboarding", { dismissedAt: null }).catch(() => undefined);
  }, []);

  const dismissOnboarding = useCallback(() => {
    const current = activeRef.current;
    destroyDriver();
    setActive(null);
    if (current) mark(current.tourId, "skipped", current.index, current.ctx);
    const ts = Date.now();
    setDismissedAt(ts);
    saveDismissed(ts);
    void api.patch("/api/onboarding", { dismissedAt: ts }).catch(() => undefined);
  }, [destroyDriver, mark]);

  /**
   * Skip everything: every tour becomes skipped, every checklist item becomes
   * completed, and the whole experience is dismissed on the account. A new
   * device or login reads dismissedAt and does not show onboarding again.
   */
  const skipAll = useCallback(() => {
    destroyDriver();
    setActive(null);
    const ts = Date.now();
    const nextState: TourStateMap = { ...loadStoredState() };
    for (const tour of TOUR_LIST) {
      nextState[tour.id] = {
        status: "skipped",
        index: 0,
        ctx: nextState[tour.id]?.ctx ?? {},
        updatedAt: ts,
      };
    }
    saveStoredState(nextState);
    setState(nextState);
    const checklist = Object.fromEntries(
      ["create", "setup", "rounds", "results", "tabbycat"].map((key) => [key, true]),
    ) as Record<string, boolean>;
    try {
      localStorage.setItem("lintel-checklist", JSON.stringify(checklist));
    } catch {
      /* storage may be unavailable */
    }
    setDismissedAt(ts);
    saveDismissed(ts);
    void api
      .patch("/api/onboarding", { checklist, tourState: nextState, dismissedAt: ts })
      .catch(() => undefined);
  }, [destroyDriver]);

  const start = useCallback(
    (tourId: TourId, ctx: TourContext = {}) => {
      const withContext = { ...ctx };
      if (!withContext.instanceId && defaultInstanceId) withContext.instanceId = defaultInstanceId;
      // Starting a tour on purpose also restores a previously dismissed
      // getting-started experience.
      if (dismissedAt !== null) {
        setDismissedAt(null);
        saveDismissed(null);
        void api.patch("/api/onboarding", { dismissedAt: null }).catch(() => undefined);
      }
      destroyDriver();
      const next = { tourId, index: 0, ctx: withContext };
      pendingRouteRef.current = TOURS[tourId].steps[0]?.route(withContext) ?? null;
      restoredRef.current = false;
      setActive(next);
      mark(tourId, "running", 0, withContext);
    },
    [defaultInstanceId, destroyDriver, dismissedAt, mark],
  );

  const restart = useCallback(
    (tourId: TourId, ctx: TourContext = {}) => start(tourId, ctx),
    [start],
  );

  const resume = useCallback(
    (tourId: TourId) => {
      const saved = loadStoredState()[tourId];
      if (!saved) {
        start(tourId);
        return;
      }
      destroyDriver();
      const ctx = saved.ctx ?? {};
      const index = Math.max(0, saved.index);
      pendingRouteRef.current = TOURS[tourId].steps[index]?.route(ctx) ?? null;
      restoredRef.current = false;
      setActive({ tourId, index, ctx });
      mark(tourId, "running", index, ctx);
    },
    [destroyDriver, mark, start],
  );

  // Mount the driver on the step's page once its target exists.
  useEffect(() => {
    if (!active) return;
    const def = TOURS[active.tourId];
    const step = def?.steps[active.index];
    if (!def || !step) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;
    currentIndexRef.current = active.index;

    const show = () => {
      if (cancelled) return;
      const targetRoute = step.route(active.ctx);
      if (!sameRoute(locationRef.current, targetRoute)) {
        // Only the tour itself moves the page forward. A manual back/forward
        // navigation pauses the tour and keeps the saved step instead of
        // forcing the person back, so browser history keeps working.
        if (restoredRef.current || pendingRouteRef.current === targetRoute) {
          restoredRef.current = false;
          pendingRouteRef.current = targetRoute;
          navigate(targetRoute);
          return;
        }
        destroyDriver();
        setActive(null);
        mark(active.tourId, "paused", active.index, active.ctx);
        return;
      }
      restoredRef.current = false;
      pendingRouteRef.current = null;
      if (!document.querySelector(step.target)) {
        attempts += 1;
        if (attempts <= 30) {
          timer = setTimeout(show, 100);
          return;
        }
        // A missing optional target is skipped. A missing required target is
        // skipped as well, so a changed page never traps the person in a tour.
        moveTo(active.tourId, active.index + 1, active.ctx);
        return;
      }

      const buildSteps = (): DriveStep[] =>
        def.steps.map((item, index) => ({
          element: item.target,
          popover: {
            title: item.title,
            description: item.description,
            side: item.side,
            align: item.align,
            showProgress: true,
            progressText: `Step ${index + 1} of ${def.steps.length}`,
            nextBtnText: index === def.steps.length - 1 ? "Finish" : "Next",
            prevBtnText: "Back",
            onNextClick: () => moveTo(active.tourId, index + 1, active.ctx),
            onPrevClick: () => {
              if (index > 0) moveTo(active.tourId, index - 1, active.ctx);
            },
          },
        }));

      const instance = driver({
        steps: buildSteps(),
        allowClose: true,
        overlayClickBehavior: "close",
        smoothScroll: true,
        stagePadding: 6,
        stageRadius: 8,
        popoverOffset: 12,
        showProgress: true,
        popoverClass: "lintel-tour",
        onHighlighted: (_element, _step, opts) => {
          if (typeof opts.index === "number") currentIndexRef.current = opts.index;
        },
        onPopoverRender: (popover) => {
          const skipButton = document.createElement("button");
          skipButton.type = "button";
          skipButton.textContent = "Skip tour";
          skipButton.className = "lintel-tour-skip";
          skipButton.setAttribute("data-tour-skip", "true");
          skipButton.addEventListener("click", () => {
            movingRef.current = true;
            skip();
            movingRef.current = false;
          });
          popover.footerButtons.prepend(skipButton);
        },
        onDestroyed: () => {
          if (movingRef.current || cancelled) return;
          driverRef.current = null;
          // Closed by the person (X, Escape or the overlay): pause and keep
          // the step so Resume continues from the same place.
          setActive(null);
          mark(active.tourId, "paused", currentIndexRef.current, active.ctx);
        },
      });
      driverRef.current = instance;
      movingRef.current = true;
      try {
        instance.drive(active.index);
      } catch {
        driverRef.current = null;
        if (!cancelled) moveTo(active.tourId, active.index + 1, active.ctx);
      } finally {
        movingRef.current = false;
      }
    };

    show();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      if (driverRef.current) {
        movingRef.current = true;
        try {
          driverRef.current.destroy();
        } catch {
          /* ignore */
        }
        driverRef.current = null;
        movingRef.current = false;
      }
    };
  }, [active, destroyDriver, location.pathname, location.search, mark, moveTo, navigate, skip]);

  // Keep the ref used by the pause handler in sync with the latest step.
  useEffect(() => {
    if (active) activeRef.current = active;
  }, [active]);

  const value = useMemo<TourContextValue>(
    () => ({
      state,
      activeTour: active?.tourId ?? null,
      start,
      restart,
      resume,
      skip,
      dismissedAt,
      dismissOnboarding,
      skipAll,
      restoreOnboarding,
      defaultInstanceId,
      setDefaultInstanceId,
      hydrated,
    }),
    [
      state,
      active?.tourId,
      start,
      restart,
      resume,
      skip,
      dismissedAt,
      dismissOnboarding,
      skipAll,
      restoreOnboarding,
      defaultInstanceId,
      hydrated,
    ],
  );

  return <TourContext.Provider value={value}>{children}</TourContext.Provider>;
}

export function useTour(): TourContextValue {
  const value = useContext(TourContext);
  if (!value) {
    return {
      state: {},
      activeTour: null,
      start: () => {},
      restart: () => {},
      resume: () => {},
      skip: () => {},
      dismissedAt: null,
      dismissOnboarding: () => {},
      skipAll: () => {},
      restoreOnboarding: () => {},
      defaultInstanceId: null,
      setDefaultInstanceId: () => {},
      hydrated: true,
    };
  }
  return value;
}
