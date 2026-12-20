import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { CreditCard, ExternalLink, Loader2, Lock, RefreshCw } from "lucide-react";
import { useApi } from "../lib/api";
import { api } from "../lib/api";
import { Card, SubscriptionWarning } from "../components/ui";
import { toast, reportActionError } from "../lib/toast";
import { useSubscription, planPrice } from "../lib/subscription";
import { PAID_FEATURES, subscriptionGateReason, type PaidFeatureId } from "../shared/features";
import { HelpTip, PageHelp } from "../components/Help";

interface Plan {
  currency: string;
  amountMinor: number;
  amount: number;
  monthlyPrice: number;
  interval: string;
  name: string;
  available?: boolean;
  error?: string | null;
}

interface Subscription {
  id: string;
  status: string;
  currency: string;
  amountMinor: number;
  amount: number;
  currentPeriodStart: number | null;
  currentPeriodEnd: number | null;
  nextPaymentDate: number | null;
  nextRenewalDate: number | null;
  cancelAtPeriodEnd: boolean;
  canceledAt: number | null;
  graceUntil: number | null;
  paymentMethod?: string;
  mandateStatus?: string | null;
  source?: string;
  planId?: string;
  planName?: string;
  planInterval?: string;
  checkoutReference?: string | null;
  checkoutUrl?: string | null;
  checkoutExpiresAt?: number | null;
  checkoutStatus?: string | null;
  checkoutExpired?: boolean;
}

interface Payment {
  id: string;
  reference: string;
  amountMinor: number;
  amount: number;
  currency: string;
  status: string;
  paidAt: number | null;
  createdAt: number;
}

interface BillingData {
  subscription: Subscription | null;
  status: string;
  active: boolean;
  plans: Plan[];
  billingPlans?: Plan[];
  payments: Payment[];
  paymentHistory?: Payment[];
  planErrors?: { currency: string; message: string; accountRequirement?: string | null }[];
}

function formatMoney(amountMinor: number, currency: string): string {
  const major = amountMinor / 100;
  if (currency === "NGN") {
    return `₦${major.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency }).format(major);
  } catch {
    return `${currency} ${major.toFixed(2)}`;
  }
}

function formatDate(ts: number | null): string {
  if (!ts) return "—";
  return new Date(ts).toLocaleDateString();
}

export function BillingPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const { data, loading, error, refresh } = useApi<BillingData>("/api/billing");
  const subscriptionState = useSubscription();
  const [busy, setBusy] = useState(false);
  const [pendingBusy, setPendingBusy] = useState<string | null>(null);
  const [verified, setVerified] = useState(false);
  const checkedReference = useRef<string | null>(null);

  const subscription = data?.subscription ?? null;
  const plans = data?.plans ?? data?.billingPlans ?? [];
  const payments = data?.payments ?? data?.paymentHistory ?? [];
  const ngnPlans = plans.filter((plan) => plan.currency === "NGN");
  const weeklyPlan = ngnPlans.find((plan) => plan.interval === "weekly");
  const monthlyPlan = ngnPlans.find((plan) => plan.interval === "monthly") ?? ngnPlans[0];

  const usdPlan = plans.find((plan) => plan.currency === "USD");
  const usdError =
    data?.planErrors?.find((item) => item.currency === "USD")?.message ?? usdPlan?.error ?? null;

  const featureParam = searchParams.get("feature");
  const feature =
    featureParam && featureParam in PAID_FEATURES
      ? PAID_FEATURES[featureParam as PaidFeatureId]
      : null;
  const returnTo = searchParams.get("returnTo");
  const onboarding = searchParams.get("onboarding") === "1";

  const price = planPrice(subscriptionState.access);
  const reason = subscriptionGateReason(data?.status ?? subscriptionState.status, {
    active: data?.active ?? subscriptionState.active,
    graceUntil: subscription?.graceUntil ?? subscriptionState.access?.graceUntil ?? null,
    currentPeriodEnd: subscription?.currentPeriodEnd ?? subscriptionState.access?.currentPeriodEnd ?? null,
  });
  const status = data?.status ?? subscriptionState.status;
  const currentPlanId = subscription?.planId ?? "free";
  const currentPlanName =
    !subscription || currentPlanId === "free"
      ? "Free"
      : currentPlanId === "complimentary"
        ? "Complimentary"
        : currentPlanId === "weekly"
          ? "Weekly"
          : "Monthly";
  const currentInterval = subscription?.planInterval ?? (currentPlanId === "weekly" ? "weekly" : currentPlanId === "free" ? "free" : "monthly");
  const periodSuffix = currentInterval === "weekly" ? "per 7 days" : currentInterval === "monthly" ? "per month" : "";

  // Paystack sends the browser back here with the transaction reference. The
  // server verifies it with Paystack; the query string alone proves nothing.
  useEffect(() => {
    const ref = searchParams.get("reference") ?? searchParams.get("trxref");
    if (!ref || checkedReference.current === ref) return;
    checkedReference.current = ref;
    setBusy(true);
    void (async () => {
      try {
        const res = await api.post<{ status?: string }>("/api/billing/verify", { reference: ref });
        setVerified(true);
        toast.success({
          description:
            res.status === "active"
              ? "Payment confirmed. Your subscription is active."
              : `Payment received. Status: ${res.status ?? "pending"}.`,
        });
        refresh();
        await subscriptionState.refresh();
      } catch (err) {
        reportActionError(err, "We could not verify that payment. Open Billing again in a moment.");
      } finally {
        setBusy(false);
        const next = new URLSearchParams(searchParams);
        next.delete("reference");
        next.delete("trxref");
        next.delete("direct_debit");
        setSearchParams(next, { replace: true });
      }
    })();
  }, [searchParams, setSearchParams, refresh, subscriptionState]);

  const startCheckout = async (interval: "weekly" | "monthly" = "monthly") => {
    setBusy(true);
    try {
      const res = await api.post<{ authorizationUrl?: string; checkoutUrl?: string; url?: string }>(
        "/api/billing/checkout",
        { currency: "NGN", method: "card", interval },
      );
      const url = res.authorizationUrl ?? res.checkoutUrl ?? res.url;
      if (!url) throw new Error("Paystack did not return a checkout address. Try again in a moment.");
      window.location.href = url;
    } catch (err) {
      reportActionError(err, "Checkout could not start. Check your connection and try again.", () =>
        void startCheckout(),
      );
      setBusy(false);
    }
  };

  const pending = subscription?.status === "pending" ? subscription : null;
  const checkoutExpired = Boolean(
    pending &&
      (pending.checkoutExpired ||
        !pending.checkoutUrl ||
        (pending.checkoutExpiresAt && pending.checkoutExpiresAt <= Date.now())),
  );

  const resumeCheckout = async () => {
    setPendingBusy("resume");
    try {
      const res = await api.post<{ active?: boolean; authorizationUrl?: string; checkoutUrl?: string; url?: string }>(
        "/api/billing/checkout/resume",
        {},
      );
      if (res.active) {
        toast.success("Payment is already confirmed. Your plan is active.");
        refresh();
        await subscriptionState.refresh();
        return;
      }
      const url = res.authorizationUrl ?? res.checkoutUrl ?? res.url;
      if (!url) throw new Error("The original checkout address is not available. Check the payment status or start a new checkout.");
      window.location.href = url;
    } catch (err) {
      reportActionError(err, "The checkout link could not be reopened. Check payment status or start a new checkout.");
      refresh();
    } finally {
      setPendingBusy(null);
    }
  };

  const checkPaymentStatus = async () => {
    setPendingBusy("status");
    try {
      const res = await api.post<{ status?: string; active?: boolean; message?: string }>(
        "/api/billing/checkout/status",
        {},
      );
      if (res.active) {
        setVerified(true);
        toast.success("Payment confirmed. Your subscription is active.");
      } else if (res.status === "expired" || res.status === "failed") {
        toast.info("No completed payment was found. You can start a new checkout safely.");
      } else {
        toast.info("Payment is still pending. Finish it in the Paystack tab, or check again in a moment.");
      }
      refresh();
      await subscriptionState.refresh();
    } catch (err) {
      reportActionError(err, "We could not check that payment with Paystack. Try again in a moment.");
    } finally {
      setPendingBusy(null);
    }
  };

  const cancelPending = async () => {
    setPendingBusy("cancel");
    try {
      await api.post("/api/billing/checkout/cancel", {});
      toast.success("Pending checkout cancelled. You can start a new one.");
      refresh();
      await subscriptionState.refresh();
    } catch (err) {
      reportActionError(err, "The pending checkout could not be cancelled. Try again.");
    } finally {
      setPendingBusy(null);
    }
  };

  const cancel = async () => {
    if (!window.confirm("Cancel your subscription? Access continues until the paid period ends.")) return;
    setBusy(true);
    try {
      await api.post("/api/billing/cancel", {});
      toast.success("Subscription cancelled. Access continues until the paid period ends.");
      refresh();
      await subscriptionState.refresh();
    } catch (err) {
      reportActionError(err, "The subscription could not be cancelled. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-mist">{onboarding ? "Choose your Lintel plan" : "Billing"}</h1>
        <p className="mt-1 text-sm text-haze">{onboarding ? "Your account is ready. Choose Free to continue, or select a paid plan to check out securely with Paystack." : "Manage your Lintel subscription."}</p>
      </div>

      <PageHelp topic="billing" />

      {feature && (
        <SubscriptionWarning
          message={`Subscribe to ${feature.label}. ${feature.summary}`}
          action={
            returnTo ? (
              <Link to={returnTo} className="text-xs font-medium text-amber-400 underline">
                Back to your work
              </Link>
            ) : null
          }
        />
      )}

      {verified && (
        <Card className="space-y-2 border-moss-600/40">
          <p className="text-sm text-moss-500">
            Payment confirmed. Your subscription is active.
          </p>
          <div className="flex flex-wrap items-center gap-3 text-xs">
            {returnTo ? (
              <Link to={returnTo} className="text-accent hover:text-accent-hover">
                Return to where you were
              </Link>
            ) : (
              <Link to="/hosting" className="text-accent hover:text-accent-hover">
                Go to your tournaments
              </Link>
            )}
            <button
              type="button"
              onClick={() => {
                refresh();
                void subscriptionState.refresh();
              }}
              className="inline-flex items-center gap-1 text-haze hover:text-mist"
            >
              <RefreshCw className="h-3 w-3" /> Refresh status
            </button>
          </div>
        </Card>
      )}

      {loading && (
        <Card>
          <div className="flex items-center gap-2 text-haze">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading billing…
          </div>
        </Card>
      )}

      {error && (
        <Card>
          <p className="text-sm text-rose-500">{error}</p>
        </Card>
      )}

      {data && (
        <>
          <Card className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <CreditCard className="h-5 w-5 text-accent" />
                <h2 className="inline-flex items-center gap-1.5 text-lg font-semibold text-mist">
                  Current subscription
                  <HelpTip title="When access starts" search="billing">
                    Weekly and Monthly access starts only after Paystack confirms your payment. A pending or cancelled
                    checkout does not unlock paid tools. If you upgrade from Free, your living tournament stops expiring
                    as soon as the payment is verified.
                  </HelpTip>
                </h2>
              </div>
              <button
                type="button"
                onClick={() => {
                  refresh();
                  void subscriptionState.refresh();
                }}
                className="inline-flex items-center gap-1.5 rounded-md border border-line-strong bg-ink-850 px-2.5 py-1.5 text-xs text-mist hover:bg-ink-800"
              >
                <RefreshCw className="h-3 w-3" /> Refresh status
              </button>
            </div>
            <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div>
                <dt className="text-xs text-haze">Status</dt>
                <dd className="text-sm font-medium text-mist">{status}</dd>
              </div>
              <div>
                <dt className="text-xs text-haze">Plan</dt>
                <dd className="text-sm font-medium text-mist">{currentPlanName}</dd>
              </div>
              <div>
                <dt className="text-xs text-haze">Price</dt>
                <dd className="text-sm font-medium text-mist">
                  {subscription && currentPlanId !== "free"
                    ? `${formatMoney(subscription.amountMinor ?? subscription.amount, subscription.currency)} ${periodSuffix}`
                    : "₦0 — one living tournament, 48 hours"}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-haze">Next renewal</dt>
                <dd className="text-sm font-medium text-mist">
                  {formatDate(
                    subscription?.nextRenewalDate ??
                      subscription?.nextPaymentDate ??
                      subscription?.currentPeriodEnd ??
                      null,
                  )}
                </dd>
              </div>
            </dl>

            {["pending", "past_due", "cancelled", "expired", "unpaid"].includes(status) && (
              <SubscriptionWarning message={`${reason.headline} ${reason.action}`} />
            )}

            {subscription && ["active", "cancelled", "past_due"].includes(subscription.status) && (
              <div className="flex flex-wrap gap-2 pt-1">
                {subscription.status !== "cancelled" && (
                  <button
                    type="button"
                    onClick={() => void cancel()}
                    disabled={busy}
                    className="rounded-md border border-line-strong bg-ink-850 px-3.5 py-2 text-sm font-medium text-mist hover:bg-ink-800 disabled:opacity-50"
                  >
                    Cancel subscription
                  </button>
                )}
              </div>
            )}
          </Card>

          {pending && (
            <Card title="Pending payment" className="space-y-3 border-amber-400/35">
              <p className="text-sm text-haze">
                {checkoutExpired
                  ? "The previous checkout link expired or is no longer valid. No charge was completed. Check the status or start a new checkout safely."
                  : "You started a checkout but have not finished it yet. Resume the same Paystack checkout; you will not be charged twice."}
              </p>
              <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
                <div>
                  <dt className="text-haze">Reference</dt>
                  <dd className="mono break-all text-mist">{pending.checkoutReference ?? "—"}</dd>
                </div>
                <div>
                  <dt className="text-haze">Checkout link</dt>
                  <dd className="text-mist">
                    {pending.checkoutExpiresAt
                      ? new Date(pending.checkoutExpiresAt).toLocaleString(undefined, {
                          dateStyle: "medium",
                          timeStyle: "short",
                        })
                      : checkoutExpired
                        ? "Expired"
                        : "Ready to resume"}
                  </dd>
                </div>
              </dl>
              <div className="flex flex-wrap gap-2">
                {!checkoutExpired && (
                  <button
                    type="button"
                    onClick={() => void resumeCheckout()}
                    disabled={pendingBusy !== null}
                    className="rounded-md border border-primary bg-primary px-3.5 py-2 text-sm font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50"
                  >
                    {pendingBusy === "resume" ? "Opening…" : "Resume checkout"}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void checkPaymentStatus()}
                  disabled={pendingBusy !== null}
                  className="inline-flex items-center gap-1.5 rounded-md border border-line-strong bg-ink-850 px-3.5 py-2 text-sm font-medium text-mist hover:bg-ink-800 disabled:opacity-50"
                >
                  {pendingBusy === "status" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                  Check payment status
                </button>
                {checkoutExpired && (
                  <button
                    type="button"
                    onClick={() => void startCheckout(pending.planInterval === "weekly" ? "weekly" : "monthly")}
                    disabled={pendingBusy !== null || busy}
                    className="rounded-md border border-primary bg-primary px-3.5 py-2 text-sm font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50"
                  >
                    Start a new checkout
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void cancelPending()}
                  disabled={pendingBusy !== null}
                  className="rounded-md border border-line-strong bg-ink-850 px-3.5 py-2 text-sm text-haze hover:text-mist disabled:opacity-50"
                >
                  {pendingBusy === "cancel" ? "Cancelling…" : "Cancel pending checkout"}
                </button>
              </div>
            </Card>
          )}

          {true && (
            <Card className="space-y-4">
              <h2 className="text-lg font-semibold text-mist">
                {feature ? `Subscribe to ${feature.label}` : "Subscribe"}
              </h2>
              <p className="text-sm text-haze">
                {price.sentence} Cancel anytime; access continues until the paid period ends.
              </p>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="rounded-lg border border-line bg-ink-900/60 p-4">
                  <div className="text-sm font-medium text-mist">Free</div>
                  <div className="mt-1 text-xl font-semibold text-mist">₦0</div>
                  <div className="text-xs text-haze">one living tournament · 48 hours · no payment</div>
                  {status !== "active" && (
                    <>
                      <div className="mt-2 text-xs text-haze">One living tournament · 48 hours · no payment.</div>
                      <button
                        type="button"
                        onClick={() => window.location.assign("/")}
                        className="mt-3 w-full rounded-md border border-line-strong px-3 py-2 text-sm font-medium text-mist hover:bg-ink-800"
                      >
                        Continue with Free
                      </button>
                    </>
                  )}
                </div>
                <button
                  type="button"
                  disabled={busy || weeklyPlan?.available === false}
                  onClick={() => void startCheckout("weekly")}
                  className="rounded-lg border border-line-strong bg-ink-850 p-4 text-left hover:bg-ink-800 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <div className="text-sm font-medium text-mist">Weekly — card payment</div>
                  <div className="mt-1 text-xl font-semibold text-mist">{formatMoney(weeklyPlan?.amountMinor ?? 500000, "NGN")}</div>
                  <div className="text-xs text-haze">per 7 days · NGN · paid by card</div>
                  {weeklyPlan?.available === false && (
                    <div className="mt-2 text-xs text-amber-400">
                      {weeklyPlan.error ?? "Card checkout is paused while the plan is confirmed."}
                    </div>
                  )}
                </button>
                <button
                  type="button"
                  disabled={busy || monthlyPlan?.available === false}
                  onClick={() => void startCheckout("monthly")}
                  className="rounded-lg border border-line-strong bg-ink-850 p-4 text-left hover:bg-ink-800 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <div className="text-sm font-medium text-mist">Monthly — card payment (best value)</div>
                  <div className="mt-1 text-xl font-semibold text-mist">{formatMoney(monthlyPlan?.amountMinor ?? 1500000, "NGN")}</div>
                  <div className="text-xs text-haze">per month · NGN · paid by card</div>
                  {monthlyPlan?.available === false && (
                    <div className="mt-2 text-xs text-amber-400">
                      {monthlyPlan.error ?? "Card checkout is paused while the plan is confirmed."}
                    </div>
                  )}
                </button>

                <div className="rounded-lg border border-line bg-ink-900/60 p-4">
                  <div className="flex items-center gap-2 text-sm font-medium text-mist">
                    International — USD
                    <Lock className="h-3.5 w-3.5 text-haze" aria-hidden="true" />
                  </div>
                  <div className="mt-1 text-xl font-semibold text-mist">
                    {formatMoney(usdPlan?.amountMinor ?? 1000, "USD")}
                  </div>
                  <div className="text-xs text-haze">per month · USD · unavailable</div>
                  <div className="mt-2 text-xs text-haze">
                    {usdError
                      ? usdError
                      : "USD is not available for this Paystack account yet. Add a USD settlement account in Paystack and wait for its review."}
                  </div>
                </div>
              </div>
              <p className="text-xs text-faint">
                Card payment only. A failed or cancelled checkout leaves your account unchanged, so you can try again.
              </p>
            </Card>
          )}

          <Card className="space-y-3">
            <h2 className="text-lg font-semibold text-mist">Payment history</h2>
            {payments.length === 0 ? (
              <p className="text-sm text-haze">No payments yet.</p>
            ) : (
              <ul className="divide-y divide-line">
                {payments.map((payment) => (
                  <li key={payment.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                    <div className="min-w-0">
                      <div className="text-mist">
                        {formatMoney(payment.amountMinor ?? payment.amount, payment.currency)}
                      </div>
                      <div className="truncate text-xs text-haze">{payment.reference}</div>
                    </div>
                    <div className="shrink-0 text-right">
                      <div className="text-mist">{payment.status}</div>
                      <div className="text-xs text-haze">
                        {formatDate(payment.paidAt ?? payment.createdAt)}
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <div className="flex items-center gap-2 text-xs text-haze">
            <ExternalLink className="h-3.5 w-3.5" />
            Weekly subscriptions renew every 7 days; Monthly subscriptions renew every month. Cancel anytime; access continues until the paid period ends.
          </div>
          <p className="flex flex-wrap gap-x-4 gap-y-2 text-xs text-haze">
            <Link to="/billing-policy" className="text-accent hover:underline">Billing and refunds</Link>
            <Link to="/support" className="text-accent hover:underline">Support and refund requests</Link>
          </p>
        </>
      )}
    </div>
  );
}
