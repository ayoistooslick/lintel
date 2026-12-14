import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { CreditCard, ExternalLink, Loader2 } from "lucide-react";
import { useApi } from "../lib/api";
import { api } from "../lib/api";
import { Card } from "../components/ui";
import { toast } from "../lib/toast";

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
  planErrors?: { currency: string; message: string }[];
}

function formatMoney(amountMinor: number, currency: string): string {
  const major = amountMinor / 100;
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
  const [busy, setBusy] = useState(false);

  const subscription = data?.subscription ?? null;
  const plans = data?.plans ?? data?.billingPlans ?? [];
  const payments = data?.payments ?? data?.paymentHistory ?? [];

  useEffect(() => {
    const directDebit = searchParams.get("direct_debit") === "1";
    const ref = searchParams.get("reference") ?? searchParams.get("trxref");
    if (!ref) return;
    setBusy(true);
    void (async () => {
      try {
        if (directDebit) {
          const res = await api.post<{ mandateStatus?: string; paymentConfirmed?: boolean }>(
            "/api/billing/direct-debit/verify",
            { reference: ref },
          );
          if (res.mandateStatus === "active") {
            toast.success(
              res.paymentConfirmed
                ? "Bank mandate active and payment confirmed."
                : "Bank mandate approved. Your first payment is processing; access starts when it succeeds.",
            );
          } else if (res.mandateStatus === "created") {
            toast.info("Mandate approved. The bank is still activating it; this can take up to 24 hours.");
          } else if (res.mandateStatus === "failed") {
            toast.error("The bank did not approve the mandate. Please try again.");
          } else {
            toast.info("The bank mandate is still pending approval.");
          }
        } else {
          await api.post("/api/billing/verify", { reference: ref });
          toast.success("Payment verified. Subscription activated.");
        }
        refresh();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Payment verification failed");
      } finally {
        setBusy(false);
        searchParams.delete("reference");
        searchParams.delete("trxref");
        searchParams.delete("direct_debit");
        setSearchParams(searchParams, { replace: true });
      }
    })();
  }, [searchParams, setSearchParams, refresh]);

  const startCheckout = async (currency: "USD" | "NGN", method: "card" | "direct_debit" = "card") => {
    setBusy(true);
    try {
      const res = await api.post<{ authorizationUrl?: string; checkoutUrl?: string; url?: string }>(
        "/api/billing/checkout",
        { currency, method },
      );
      const url = res.authorizationUrl ?? res.checkoutUrl ?? res.url;
      if (!url) throw new Error("No checkout URL returned");
      toast.info(method === "direct_debit" ? "Opening the bank approval page…" : "Checkout started");
      window.location.href = url;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not start checkout");
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    if (!window.confirm("Cancel your subscription? Access continues until the paid period ends.")) return;
    setBusy(true);
    try {
      await api.post("/api/billing/cancel", {});
      toast.success("Subscription cancelled");
      refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Cancellation failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-mist">Billing</h1>
        <p className="mt-1 text-sm text-haze">Manage your Lintel subscription.</p>
      </div>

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
          {(data.planErrors ?? []).length > 0 && (
            <Card>
              <div className="space-y-1">
                <p className="text-sm text-amber-400">Some payment options are unavailable:</p>
                {(data.planErrors ?? []).map((item) => (
                  <p key={item.currency} className="text-xs text-haze">
                    {item.message}
                  </p>
                ))}
              </div>
            </Card>
          )}

          <Card className="space-y-3">
            <div className="flex items-center gap-2">
              <CreditCard className="h-5 w-5 text-accent" />
              <h2 className="text-lg font-semibold text-mist">Current subscription</h2>
            </div>
            <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div>
                <dt className="text-xs text-haze">Status</dt>
                <dd className="text-sm font-medium text-mist">{subscription?.status ?? "unpaid"}</dd>
              </div>
              <div>
                <dt className="text-xs text-haze">Plan</dt>
                <dd className="text-sm font-medium text-mist">{subscription ? `${subscription.currency} plan` : "—"}</dd>
              </div>
              <div>
                <dt className="text-xs text-haze">Currency & price</dt>
                <dd className="text-sm font-medium text-mist">
                  {subscription ? formatMoney(subscription.amountMinor ?? subscription.amount, subscription.currency) : "—"} / month
                </dd>
              </div>
              <div>
                <dt className="text-xs text-haze">Next renewal</dt>
                <dd className="text-sm font-medium text-mist">{formatDate(subscription?.nextRenewalDate ?? subscription?.nextPaymentDate ?? subscription?.currentPeriodEnd ?? null)}</dd>
              </div>
            </dl>

            {subscription && ["active", "cancelled", "past_due"].includes(subscription.status) && (
              <div className="flex flex-wrap gap-2 pt-2">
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

            {subscription?.paymentMethod === "direct_debit" && (
              <p className="text-sm text-haze">
                Bank mandate: {subscription.mandateStatus ?? "pending"}
                {subscription.status !== "active"
                  ? " — access starts after the first successful debit."
                  : ""}
              </p>
            )}

            {subscription?.status === "past_due" && (
              <p className="text-sm text-amber-400">
                Renewal failed. You have a 3-day grace period before access expires.
              </p>
            )}
          </Card>

          {!subscription || ["expired", "cancelled", "unpaid", "past_due"].includes(subscription.status) ? (
            <Card className="space-y-4">
              <h2 className="text-lg font-semibold text-mist">Subscribe</h2>
              <p className="text-sm text-haze">Choose a pricing option.</p>
              <div className="grid gap-3 sm:grid-cols-2">
                {plans.map((plan) => (
                  <div key={plan.currency} className="space-y-2">
                    <button
                      type="button"
                      disabled={busy || plan.available === false}
                      onClick={() => void startCheckout(plan.currency as "USD" | "NGN", "card")}
                      className="w-full rounded-lg border border-line-strong bg-ink-850 p-4 text-left hover:bg-ink-800 disabled:opacity-50"
                    >
                      <div className="text-sm font-medium text-mist">{plan.name ?? `${plan.currency} plan`}</div>
                      <div className="mt-1 text-xl font-semibold text-mist">
                        {formatMoney(plan.amountMinor ?? plan.amount ?? plan.monthlyPrice, plan.currency)}
                      </div>
                      <div className="text-xs text-haze">per month · {plan.currency} · pay by card</div>
                    </button>
                    {plan.currency === "NGN" && (
                      <button
                        type="button"
                        disabled={busy || plan.available === false}
                        onClick={() => void startCheckout("NGN", "direct_debit")}
                        className="w-full rounded-lg border border-line-strong bg-ink-850 p-4 text-left hover:bg-ink-800 disabled:opacity-50"
                      >
                        <div className="text-sm font-medium text-mist">Direct Debit</div>
                        <div className="mt-1 text-sm text-haze">
                          Approve a bank mandate, then pay monthly by direct debit.
                        </div>
                      </button>
                    )}
                    {plan.error && <p className="text-xs text-amber-400">{plan.error}</p>}
                  </div>
                ))}
                {plans.length === 0 && (
                  <>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void startCheckout("USD")}
                      className="rounded-lg border border-line-strong bg-ink-850 p-4 text-left hover:bg-ink-800 disabled:opacity-50"
                    >
                      <div className="text-sm font-medium text-mist">International</div>
                      <div className="mt-1 text-xl font-semibold text-mist">$10.00</div>
                      <div className="text-xs text-haze">per month · USD</div>
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void startCheckout("NGN")}
                      className="rounded-lg border border-line-strong bg-ink-850 p-4 text-left hover:bg-ink-800 disabled:opacity-50"
                    >
                      <div className="text-sm font-medium text-mist">Nigeria</div>
                      <div className="mt-1 text-xl font-semibold text-mist">₦15,000.00</div>
                      <div className="text-xs text-haze">per month · NGN</div>
                    </button>
                  </>
                )}
              </div>
            </Card>
          ) : null}

          <Card className="space-y-3">
            <h2 className="text-lg font-semibold text-mist">Payment history</h2>
            {payments.length === 0 ? (
              <p className="text-sm text-haze">No payments yet.</p>
            ) : (
              <ul className="divide-y divide-line">
                {payments.map((p) => (
                  <li key={p.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                    <div>
                      <div className="text-mist">{formatMoney(p.amountMinor ?? p.amount, p.currency)}</div>
                      <div className="text-xs text-haze">{p.reference}</div>
                    </div>
                    <div className="text-right">
                      <div className="text-mist">{p.status}</div>
                      <div className="text-xs text-haze">{formatDate(p.paidAt ?? p.createdAt)}</div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <div className="flex items-center gap-2 text-xs text-haze">
            <ExternalLink className="h-3.5 w-3.5" />
            Subscriptions renew monthly. Cancel anytime; access continues until the paid period ends.
          </div>
        </>
      )}
    </div>
  );
}
