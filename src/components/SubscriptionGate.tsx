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
import { useLocation } from "react-router-dom";
import { Check, Lock, Loader2, ArrowRight, X } from "lucide-react";
import { SubscriptionWarning } from "../components/ui";
import {
  PAID_FEATURES,
  SUBSCRIPTION_BENEFITS,
  featureRequiresPaidPlan,
  subscriptionGateReason,
  type PaidFeatureId,
} from "../shared/features";
import { useSubscription, planPrice } from "../lib/subscription";

/**
 * Contextual subscription gate.
 *
 * Pages call `gate(feature, action)` before a paid operation. A paid account
 * runs the action at once. Any other state shows one explanation sheet that
 * names the feature, says what the plan unlocks and its real price, and offers a
 * route to Billing. Nothing about the page's own state is touched, so typed
 * values, selected files and open forms survive the interruption.
 */

interface GateContextValue {
  /** Run the action if the account is paid, else explain the restriction. */
  gate: (feature: PaidFeatureId, action?: () => void | Promise<void>) => Promise<boolean>;
  /** Explain a feature without a pending action. */
  open: (feature: PaidFeatureId) => void;
  active: boolean;
  status: string;
  /** True until the first access check settles. */
  loading: boolean;
}

const GateContext = createContext<GateContextValue | null>(null);

interface Pending {
  feature: PaidFeatureId;
  run?: () => void | Promise<void>;
}

/** How long a dismissed explanation stays quiet when the API reports it again. */
const DISMISS_QUIET_MS = 30_000;

export function SubscriptionGateProvider({ children }: { children: ReactNode }) {
  const subscription = useSubscription();
  const location = useLocation();
  const [pending, setPending] = useState<Pending | null>(null);
  const [open, setOpen] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checkNote, setCheckNote] = useState<string | null>(null);
  const dismissed = useRef(new Map<string, number>());
  const sheetRef = useRef<HTMLDivElement | null>(null);

  const show = useCallback((next: Pending) => {
    setPending(next);
    setCheckNote(null);
    setOpen(true);
  }, []);

  const gate = useCallback(
    async (feature: PaidFeatureId, action?: () => void | Promise<void>): Promise<boolean> => {
      // Free accounts have every tournament tool for their one living
      // tournament. Only maintenance tools need a paid plan.
      if (!featureRequiresPaidPlan(feature)) {
        await action?.();
        return true;
      }
      let active = subscription.active;
      // The state may not have loaded yet. Ask once rather than block a paid
      // account that is simply waiting for its first response.
      if (subscription.access === null && !subscription.loading) {
        const next = await subscription.refresh();
        active = Boolean(next?.active);
      }
      if (active) {
        await action?.();
        return true;
      }
      show({ feature, run: action });
      return false;
    },
    [subscription, show],
  );

  const openFeature = useCallback(
    (feature: PaidFeatureId) => show({ feature }),
    [show],
  );

  const close = useCallback(() => {
    if (pending) dismissed.current.set(pending.feature, Date.now());
    setOpen(false);
    setCheckNote(null);
  }, [pending]);

  /**
   * Any page can hit a restriction the gate did not pre-empt (an older button,
   * a retried request). The API announces it; this turns that into the same
   * explanation instead of a bare failure.
   */
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onRequired = (event: Event) => {
      const detail = (event as CustomEvent).detail as { feature?: string } | undefined;
      const feature = detail?.feature;
      if (!feature || !(feature in PAID_FEATURES)) return;
      const last = dismissed.current.get(feature) ?? 0;
      if (Date.now() - last < DISMISS_QUIET_MS) return;
      show({ feature: feature as PaidFeatureId });
      void subscription.refresh();
    };
    window.addEventListener("lintel:subscription-required", onRequired);
    return () => window.removeEventListener("lintel:subscription-required", onRequired);
  }, [show, subscription]);

  const checkAgain = useCallback(async () => {
    setChecking(true);
    setCheckNote(null);
    const next = await subscription.refresh();
    setChecking(false);
    if (next?.active) {
      setCheckNote("Subscription active. You can continue with your work.");
    } else {
      setCheckNote(
        next
          ? "Still not active. If you just paid, Paystack may need a few seconds; check again, or open Billing."
          : "Could not reach Lintel. Check your connection and try again.",
      );
    }
  }, [subscription]);

  const continueAction = useCallback(async () => {
    const action = pending?.run;
    setOpen(false);
    setCheckNote(null);
    setPending(null);
    if (action) await action();
  }, [pending]);

  // Escape closes, Tab stays inside, focus returns where it came from, and the
  // page behind does not scroll while the sheet is open.
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    const node = sheetRef.current;
    node?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
        return;
      }
      if (event.key !== "Tab" || !node) return;
      const focusable = node.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      if (focusable.length === 0) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      previous?.focus?.();
    };
  }, [open, close]);

  const value = useMemo<GateContextValue>(
    () => ({
      gate,
      open: openFeature,
      active: subscription.active,
      status: subscription.status,
      loading: subscription.loading,
    }),
    [gate, openFeature, subscription.active, subscription.status, subscription.loading],
  );

  const feature = pending ? PAID_FEATURES[pending.feature] : null;
  const price = planPrice(subscription.access);
  const reason = subscriptionGateReason(subscription.status, {
    active: subscription.active,
    graceUntil: subscription.access?.graceUntil ?? null,
    currentPeriodEnd: subscription.access?.currentPeriodEnd ?? null,
  });
  const returnTo = `${location.pathname}${location.search}`;
  const billingHref = `/billing?feature=${pending?.feature ?? ""}&returnTo=${encodeURIComponent(returnTo)}`;

  return (
    <GateContext.Provider value={value}>
      {children}
      {open && feature && (
        <div
          className="fixed inset-0 z-[80] flex items-end justify-center bg-overlay backdrop-blur-sm sm:items-center sm:p-4"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) close();
          }}
        >
          <div
            ref={sheetRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="paywall-title"
            aria-describedby="paywall-reason"
            tabIndex={-1}
            data-testid="subscription-paywall"
            className="lintel-sheet max-h-[92dvh] w-full overflow-y-auto rounded-t-2xl border border-line bg-ink-900 shadow-2xl outline-none sm:max-w-md sm:rounded-xl"
          >
            <header className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
              <div className="min-w-0">
                <div className="label-caps text-accent">Plan required</div>
                <h2 id="paywall-title" className="mt-1 text-base font-semibold text-mist">
                  {subscription.active ? "You can continue" : "This action needs an active plan"}
                </h2>
                <p className="mt-1 text-xs text-haze">
                  You tried to {feature.label}.
                </p>
              </div>
              <button
                type="button"
                onClick={close}
                aria-label="Close explanation"
                className="-mr-1 shrink-0 rounded-md p-1.5 text-haze hover:bg-ink-800 hover:text-mist"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </header>

            <div className="space-y-4 px-5 py-4">
              <div className="space-y-1.5">
                <p className="text-sm text-mist">{feature.summary}</p>
                <div
                  id="paywall-reason"
                  className="rounded-md border border-line bg-ink-850 px-3 py-2.5"
                >
                  <p className="text-sm font-medium text-mist">{reason.headline}</p>
                  <p className="mt-1 text-xs leading-relaxed text-haze">{reason.action}</p>
                </div>
              </div>

              <div>
                <div className="label-caps">What Lintel Pro unlocks</div>
                <ul className="mt-2 space-y-1.5">
                  {SUBSCRIPTION_BENEFITS.map((benefit) => (
                    <li key={benefit} className="flex items-start gap-2 text-sm text-haze">
                      <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
                      <span>{benefit}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <div className="flex flex-wrap items-baseline justify-between gap-2 rounded-md border border-line-strong bg-ink-850 px-3 py-2.5">
                <span className="text-lg font-semibold text-mist">Weekly ₦5,000 or Monthly ₦15,000</span>
                <span className="text-xs text-haze">paid by card</span>
              </div>

              {subscription.access?.plan?.available === false && (
                <SubscriptionWarning message={subscription.access.plan.error ?? "Card checkout is paused while Paystack confirms the plan."} />
              )}

              {subscription.active && pending?.run && (
                <div
                  role="status"
                  className="rounded-md border border-moss-600/40 bg-moss-600/10 px-3 py-2 text-sm text-moss-500"
                >
                  Subscription active. Nothing was run yet — continue when you are ready.
                </div>
              )}
              {checkNote && (
                <p role="status" className="text-xs text-haze">
                  {checkNote}
                </p>
              )}

              <div className="space-y-2 pt-1">
                {subscription.active && pending?.run ? (
                  <button
                    type="button"
                    onClick={() => void continueAction()}
                    className="flex w-full items-center justify-center gap-2 rounded-md border border-primary bg-primary px-3.5 py-2.5 text-sm font-medium text-on-primary hover:bg-primary-hover"
                  >
                    Continue
                    <ArrowRight className="h-4 w-4" aria-hidden="true" />
                  </button>
                ) : (
                  <a
                    href={billingHref}
                    className="flex w-full items-center justify-center gap-2 rounded-md border border-primary bg-primary px-3.5 py-2.5 text-sm font-medium text-on-primary hover:bg-primary-hover"
                  >
                    Subscribe — {price.label} a month
                  </a>
                )}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => void checkAgain()}
                    disabled={checking}
                    className="inline-flex items-center gap-1.5 rounded-md border border-line-strong bg-ink-850 px-3 py-1.5 text-xs text-mist hover:bg-ink-800 disabled:opacity-60"
                  >
                    {checking && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                    {checking ? "Checking…" : "Check status"}
                  </button>
                  <a
                    href={billingHref}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-xs text-accent hover:text-accent-hover"
                  >
                    Open Billing in a new tab
                  </a>
                  <button
                    type="button"
                    onClick={close}
                    className="rounded-md px-2 py-1.5 text-xs text-haze hover:text-mist"
                  >
                    Not now
                  </button>
                </div>
                <p className="text-[11px] leading-relaxed text-faint">
                  Billing opens in a new tab so this page keeps your work. Your account, billing and public
                  tournament pages stay available without an active plan.
                </p>
              </div>
            </div>
          </div>
        </div>
      )}
    </GateContext.Provider>
  );
}

export function useSubscriptionGate(): GateContextValue {
  const value = useContext(GateContext);
  if (!value) {
    return {
      gate: async (_feature, action) => {
        await action?.();
        return true;
      },
      open: () => {},
      active: false,
      status: "unpaid",
      loading: false,
    };
  }
  return value;
}

/** A small lock beside paid actions while the account is unpaid. */
export function PaidLock({ className = "" }: { className?: string }) {
  const { active } = useSubscriptionGate();
  if (active) return null;
  return (
    <span className={`inline-flex items-center ${className}`} title="Needs a Weekly or Monthly plan">
      <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span className="sr-only">Needs a Weekly or Monthly plan</span>
    </span>
  );
}
