import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { api } from "./api";
import { useAuth } from "./auth";
import { LINTEL_PLAN } from "../shared/features";

/**
 * Subscription state for the whole app.
 *
 * One request feeds the shell, every gate and the paywall, so pages never
 * disagree about whether an account is paid. `active` is what the server uses,
 * so a cancelled plan inside its paid period still counts as usable.
 */

export interface AccountEntitlements {
  planId: "free" | "weekly" | "monthly" | "complimentary";
  planName: string;
  paid: boolean;
  tournamentTools: boolean;
  maintenanceTools: boolean;
  maxLivingTournaments: number | null;
  tournamentLifetimeHours: number | null;
}

export interface BillingAccess {
  status: string;
  active: boolean;
  entitlements?: AccountEntitlements;
  planName?: string;
  graceUntil: number | null;
  currentPeriodEnd: number | null;
  cancelAtPeriodEnd: boolean;
  plan: {
    currency: string;
    amountMinor: number;
    interval: string;
    label: string;
    available: boolean;
    error: string | null;
  };
}

const FALLBACK_ACCESS: BillingAccess = {
  status: "unpaid",
  active: false,
  entitlements: {
    planId: "free",
    planName: "Free",
    paid: false,
    tournamentTools: true,
    maintenanceTools: false,
    maxLivingTournaments: 1,
    tournamentLifetimeHours: 48,
  },
  planName: "Free",
  graceUntil: null,
  currentPeriodEnd: null,
  cancelAtPeriodEnd: false,
  plan: {
    currency: LINTEL_PLAN.currency,
    amountMinor: LINTEL_PLAN.amountMinor,
    interval: LINTEL_PLAN.interval,
    label: LINTEL_PLAN.label,
    available: true,
    error: null,
  },
};

interface SubscriptionContextValue {
  access: BillingAccess | null;
  status: string;
  active: boolean;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<BillingAccess | null>;
}

const SubscriptionContext = createContext<SubscriptionContextValue | null>(null);

export function SubscriptionProvider({ children }: { children: ReactNode }) {
  const { user, loading: authLoading } = useAuth();
  const [access, setAccess] = useState<BillingAccess | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const userId = user?.id ?? null;

  const refresh = useCallback(async (): Promise<BillingAccess | null> => {
    if (!userId) {
      setAccess(null);
      setLoading(false);
      return null;
    }
    try {
      const next = await api.get<BillingAccess>("/api/billing/access");
      setAccess(next);
      setError(null);
      return next;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useEffect(() => {
    if (authLoading) return;
    void refresh();
  }, [authLoading, refresh]);

  // Coming back from Paystack, or from another tab, is exactly when the stored
  // state is oldest. Re-reading on focus keeps the page honest without polling.
  useEffect(() => {
    if (!userId || typeof window === "undefined") return;
    const onFocus = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [userId, refresh]);

  const value = useMemo<SubscriptionContextValue>(
    () => ({
      access,
      status: access?.status ?? "unpaid",
      active: Boolean(access?.active),
      loading,
      error,
      refresh,
    }),
    [access, loading, error, refresh],
  );

  return <SubscriptionContext.Provider value={value}>{children}</SubscriptionContext.Provider>;
}

export function useSubscription(): SubscriptionContextValue {
  const value = useContext(SubscriptionContext);
  if (!value) return { access: FALLBACK_ACCESS, status: "unpaid", active: false, loading: false, error: null, refresh: async () => null };
  return value;
}

/** The NGN price the paywall and billing page show. */
export function planPrice(access: BillingAccess | null): { label: string; sentence: string } {
  const label = access?.plan?.label ?? LINTEL_PLAN.label;
  return { label, sentence: `${label} per month, paid by card.` };
}
