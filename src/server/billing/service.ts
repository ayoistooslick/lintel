import crypto from "node:crypto";
import { config } from "../config";
import { getDb, now, transaction } from "../db";
import { newId } from "../lib/ids";
import { AppError, badRequest, conflict, forbidden, notFound, providerError, serviceUnavailable, validationFailed } from "../lib/errors";
import { createLogger } from "../lib/logger";
import type { UserRow } from "../auth/sessions";
import { PAID_FEATURES, featureRequiresPaidPlan, subscriptionGateReason, type PaidFeatureId } from "../../shared/features";
import { getPlanDefinition } from "../../shared/plans";
import { notify } from "../notifications/service";

const log = createLogger("billing");

export const BILLING_PLANS = [
  { currency: "USD", amountMinor: 1000, interval: "monthly", name: "Lintel Pro (USD)" },
  { currency: "NGN", amountMinor: 500000, interval: "weekly", name: "Lintel Weekly (NGN)" },
  { currency: "NGN", amountMinor: 1500000, interval: "monthly", name: "Lintel Monthly (NGN)" },
] as const;

const PAYSTACK_BASE = "https://api.paystack.co";
const GRACE_DAYS = 3;
const PERIOD_DAYS = 30;
/** A pending subscription younger than this blocks a second checkout. */
export const CHECKOUT_IN_PROGRESS_MS = 2 * 60 * 1000;
/** Paystack checkout links are treated as usable for this long. */
export const CHECKOUT_LINK_TTL_MS = 30 * 60 * 1000;
/** How long a verified plan code is trusted before it is checked again. */
const PLAN_CHECK_TTL_MS = 5 * 60 * 1000;
const planCheckCache = new Map<string, number>();

/**
 * Paystack allows only alphanumerics and `-`, `.`, `=` inside a transaction
 * reference. `crypto.randomUUID()` already uses hyphens.
 */
export function newCheckoutReference(): string {
  return `lintel-${crypto.randomUUID()}`;
}

/** Test hook: forget which plan codes were already checked. */
export function resetPlanCheckCache(): void {
  planCheckCache.clear();
}

export function isValidPaystackReference(reference: string): boolean {
  return reference.length > 0 && reference.length <= 100 && /^[A-Za-z0-9.=-]+$/.test(reference);
}

/** Human wording for the step that failed, used in the error the user sees. */
const STAGE_LABELS: Record<string, string> = {
  plan_create: "creating the payment plan",
  plan_list: "reading the payment plans",
  plan_lookup: "checking the payment plan",
  balance_lookup: "reading the account balances",
  transaction_initialize: "starting the payment",
  transaction_verify: "verifying the payment",
  mandate_create: "starting the bank mandate",
  mandate_verify: "checking the bank mandate",
  subscription_create: "starting the recurring subscription",
  subscription_disable: "stopping the subscription",
  subscription_enable: "restarting the subscription",
  authorization_deactivate: "cancelling the bank mandate",
};

/** Remove customer data and credential-looking values from provider text. */
export function sanitizeProviderMessage(message: string): string {
  return message
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]")
    .replace(/\b(?:sk|pk|whsec)_[A-Za-z0-9]+/g, "[key]")
    .slice(0, 300);
}

export interface PlanRow {
  id: string;
  currency: string;
  amount_minor: number;
  interval: string;
  name: string;
  paystack_plan_code: string | null;
  paystack_plan_id: string | null;
  last_error: string;
  last_error_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface SubscriptionRow {
  id: string;
  user_id: string;
  plan_id: string | null;
  currency: string;
  amount_minor: number;
  checkout_reference: string | null;
  checkout_authorization_url: string | null;
  checkout_expires_at: number | null;
  checkout_status: string | null;
  checkout_plan_interval: string | null;
  paystack_customer_code: string | null;
  paystack_subscription_code: string | null;
  paystack_email_token: string | null;
  payment_method: string;
  mandate_reference: string | null;
  mandate_status: string | null;
  paystack_authorization_code: string | null;
  paystack_customer_id: string | null;
  mandate_bank: string | null;
  mandate_last4: string | null;
  mandate_activated_at: number | null;
  status: string;
  current_period_start: number | null;
  current_period_end: number | null;
  next_payment_date: number | null;
  cancel_at_period_end: number;
  canceled_at: number | null;
  grace_until: number | null;
  source: string;
  granted_by: string | null;
  granted_at: number | null;
  grant_expires_at: number | null;
  grant_reason: string | null;
  created_at: number;
  updated_at: number;
}

export interface PaymentRow {
  id: string;
  user_id: string;
  subscription_id: string | null;
  paystack_reference: string;
  paystack_transaction_id: string | null;
  amount_minor: number;
  currency: string;
  status: string;
  failure_reason: string;
  paid_at: number | null;
  created_at: number;
}

function paystackSecret(): string {
  if (!config.paystackSecretKey) throw serviceUnavailable("Paystack is not configured");
  return config.paystackSecretKey;
}

export interface ProviderContext {
  /** Short, fixed step name such as "transaction_initialize". */
  stage: string;
  currency?: string;
}

/**
 * A provider failure keeps what Paystack said, so the caller can see the real
 * reason instead of a generic outage. The API key, the authorization header and
 * the customer record are never part of the message or the log line.
 */
function providerFailure(
  stage: string,
  currency: string | undefined,
  httpStatus: number | null,
  providerMessage: string,
): AppError {
  const label = STAGE_LABELS[stage] ?? "contacting Paystack";
  return providerError(`Paystack refused ${label}: ${providerMessage}`, {
    stage,
    currency: currency ?? null,
    httpStatus,
    providerMessage,
  });
}

async function paystackRequest<T = any>(
  path: string,
  method = "GET",
  body?: unknown,
  ctx?: ProviderContext,
): Promise<T> {
  const key = paystackSecret();
  const stage = ctx?.stage ?? "request";
  const currency = ctx?.currency;
  const route = path.split("?")[0];
  let res: Response;
  try {
    res = await fetch(`${PAYSTACK_BASE}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    const message = sanitizeProviderMessage(errorMessage(err));
    log.error("paystack request could not be sent", { stage, currency: currency ?? null, route, message });
    throw providerFailure(stage, currency, null, `the request could not be sent (${message})`);
  }
  let json: any;
  try {
    json = await res.json();
  } catch {
    log.error("paystack returned an unreadable response", { stage, currency: currency ?? null, route, httpStatus: res.status });
    throw providerFailure(stage, currency, res.status, "the response could not be read");
  }
  if (!res.ok || json?.status === false) {
    const providerMessage = sanitizeProviderMessage(
      String(json?.message ?? `the request failed (HTTP ${res.status})`),
    );
    // Sanitized diagnostics: step, currency, status and the provider sentence.
    log.error("paystack request rejected", {
      stage,
      currency: currency ?? null,
      route,
      httpStatus: res.status,
      providerMessage,
    });
    throw providerFailure(stage, currency, res.status, providerMessage);
  }
  return json.data as T;
}

export interface PlanSyncError {
  currency: string;
  message: string;
  /** The step that failed, for example "plan_create". */
  stage?: string;
  httpStatus?: number | null;
  /** The sentence Paystack returned, already sanitized. */
  providerMessage?: string;
  /** A merchant-account requirement that no code change can satisfy. */
  accountRequirement?: string | null;
}

/**
 * Paystack enables each settlement currency per business. A plan in a currency
 * the business cannot settle is refused before it is created, and no request
 * shape can change that. Name the requirement instead of guessing.
 */
export function currencyRequirementNote(
  currency: string,
  providerMessage: string,
  accountCurrencies: string[] = [],
): string | null {
  if (currency !== "USD") return null;
  const enabled = accountCurrencies.includes("USD");
  if (/currency not supported|unsupported currency|currency.*not (enabled|supported)/i.test(providerMessage)) {
    return (
      "USD is not enabled for this Paystack business." +
      (accountCurrencies.length > 0 ? ` The account currently settles in ${accountCurrencies.join(", ")}.` : "") +
      " Paystack must approve USD for the merchant account before a USD plan can exist. Add a USD domiciliary account (for a Nigeria-based business, a Zenith Bank USD account) under Settings → Accounts → Add USD account in the Paystack dashboard; Paystack reviews it within 24 hours and then enables USD. Accepting international card payments alone does not enable USD."
    );
  }
  if (!enabled && accountCurrencies.length > 0) {
    return `Paystack reports no USD settlement for this business (current: ${accountCurrencies.join(", ")}). Add a USD domiciliary account under Settings → Accounts in the Paystack dashboard; international card acceptance alone does not enable USD.`;
  }
  return null;
}

/** Currencies this Paystack business can settle. An empty list means unknown. */
async function paystackAccountCurrencies(): Promise<string[]> {
  try {
    const data = await paystackRequest<any>("/balance", "GET", undefined, { stage: "balance_lookup" });
    const rows = Array.isArray(data) ? data : [];
    return [
      ...new Set(
        rows
          .map((row: any) => String(row?.currency ?? "").toUpperCase())
          .filter((code: string) => code !== ""),
      ),
    ];
  } catch (err) {
    log.warn("could not read the paystack account currencies", { message: errorMessage(err) });
    return [];
  }
}

export interface PlanSyncResult {
  plans: PlanRow[];
  errors: PlanSyncError[];
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Create or reconcile one local plan row and its Paystack plan.
 *
 * The local row is kept even when Paystack rejects the plan, so the status
 * endpoint can still show the price and report the provider problem. Each
 * currency is independent.
 */
async function syncPlan(def: (typeof BILLING_PLANS)[number]): Promise<PlanRow> {
  let row = await getDb().get<PlanRow>(
    "SELECT * FROM billing_plans WHERE currency = ? AND amount_minor = ? AND interval = ?",
    def.currency,
    def.amountMinor,
    def.interval,
  );
  if (!row) {
    const id = newId("plan");
    const ts = now();
    // Two requests can arrive together. The unique key decides which row wins;
    // the loser then reads the winner instead of reporting a database error.
    await getDb().run(
      `INSERT INTO billing_plans (id, currency, amount_minor, interval, name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (currency, amount_minor, interval) DO NOTHING`,
      id,
      def.currency,
      def.amountMinor,
      def.interval,
      def.name,
      ts,
      ts,
    );
    row = await getDb().get<PlanRow>(
      "SELECT * FROM billing_plans WHERE currency = ? AND amount_minor = ? AND interval = ?",
      def.currency,
      def.amountMinor,
      def.interval,
    );
  }
  if (!row) throw new Error(`Could not record the ${def.currency} billing plan`);

  if (!row.paystack_plan_code && config.paystackSecretKey) {
    try {
      const data = await paystackRequest<any>(
        "/plan",
        "POST",
        {
          name: def.name,
          interval: def.interval,
          amount: def.amountMinor,
          currency: def.currency,
        },
        { stage: "plan_create", currency: def.currency },
      );
      const code = data?.plan_code ?? data?.planCode ?? null;
      if (!code) throw new Error(`Paystack did not return a plan code for ${def.currency}`);
      await getDb().run(
        "UPDATE billing_plans SET paystack_plan_code = ?, paystack_plan_id = ?, last_error = '', last_error_at = NULL, updated_at = ? WHERE id = ?",
        code,
        data?.id ?? null,
        now(),
        row.id,
      );
      log.info("paystack plan created", {
        currency: def.currency,
        planCode: String(code),
        amountMinor: def.amountMinor,
      });
    } catch (createErr) {
      // A previous deployment may already have made the remote plan. Look for
      // it, but keep a combined error if that lookup also fails.
      let list: any[] | null = null;
      let lookupError: unknown = null;
      try {
        list = await paystackRequest<any[]>("/plan?perPage=100", "GET", undefined, {
          stage: "plan_list",
          currency: def.currency,
        });
      } catch (err) {
        lookupError = err;
      }
      const match = asPlanList(list).find(
        (p: any) =>
          String(p?.currency ?? "").toUpperCase() === def.currency &&
          Number(p?.amount) === def.amountMinor &&
          String(p?.interval ?? "").toLowerCase() === String(def.interval).toLowerCase(),
      );
      if (match) {
        const code = match.plan_code ?? match.planCode ?? null;
        await getDb().run(
          "UPDATE billing_plans SET paystack_plan_code = ?, paystack_plan_id = ?, last_error = '', last_error_at = NULL, updated_at = ? WHERE id = ?",
          code,
          match.id ?? null,
          now(),
          row.id,
        );
        log.info("existing paystack plan adopted", {
          currency: def.currency,
          planCode: code === null ? null : String(code),
          amountMinor: def.amountMinor,
        });
      } else {
        const lookupNote = lookupError
          ? ` Existing-plan lookup also failed: ${errorMessage(lookupError)}`
          : " No existing plan matched this currency, amount and interval.";
        const providerMessage = errorMessage(createErr);
        const currencies = await paystackAccountCurrencies();
        const requirement = currencyRequirementNote(def.currency, providerMessage, currencies);
        const message = `Paystack plan creation failed for ${def.currency}: ${providerMessage}.${lookupNote}${
          requirement ? ` ${requirement}` : ""
        }`;
        // Keep the failure with the plan so a later status request does not
        // report the plan as available when Paystack rejected it.
        await getDb()
          .run(
            "UPDATE billing_plans SET last_error = ?, last_error_at = ?, updated_at = ? WHERE id = ?",
            message,
            now(),
            now(),
            row.id,
          )
          .catch(() => undefined);
        log.error("paystack plan unavailable", {
          currency: def.currency,
          amountMinor: def.amountMinor,
          accountCurrencies: currencies,
          accountRequirement: requirement,
        });
        throw new Error(message);
      }
    }
    row = await getDb().get<PlanRow>("SELECT * FROM billing_plans WHERE id = ?", row.id);
  }
  log.debug("billing plan stored", {
    currency: def.currency,
    planCode: row?.paystack_plan_code ?? null,
    amountMinor: def.amountMinor,
  });
  return row!;
}

/** Paystack list endpoints return the rows directly, or nested in `data`. */
function asPlanList(value: unknown): any[] {
  if (Array.isArray(value)) return value;
  const nested = (value as { data?: unknown } | null)?.data;
  return Array.isArray(nested) ? nested : [];
}

/**
 * Confirm that the plan code Lintel stored still points at the plan whose price
 * the page shows. A code from the wrong mode (test versus live) or the wrong
 * currency would otherwise be sent to Paystack and fail during checkout.
 */
async function planCodeProblem(
  plan: PlanRow,
  def: (typeof BILLING_PLANS)[number],
): Promise<string | null> {
  const code = plan.paystack_plan_code;
  if (!code) {
    return `${def.currency} payments are not available because the Paystack plan is not ready`;
  }
  const cacheKey = `${code}:${def.currency}:${def.amountMinor}`;
  const checkedAt = planCheckCache.get(cacheKey);
  if (checkedAt !== undefined && Date.now() - checkedAt < PLAN_CHECK_TTL_MS) return null;
  try {
    const remote = await paystackRequest<any>(`/plan/${encodeURIComponent(code)}`, "GET", undefined, {
      stage: "plan_lookup",
      currency: def.currency,
    });
    const remoteCurrency = String(remote?.currency ?? "").toUpperCase();
    const remoteAmount = Number(remote?.amount);
    const remoteInterval = String(remote?.interval ?? "").toLowerCase();
    if (remoteCurrency !== "" && remoteCurrency !== def.currency) {
      log.error("stored plan currency does not match paystack", {
        currency: def.currency,
        planCode: code,
        remoteCurrency,
      });
      return `The stored ${def.currency} plan code belongs to a ${remoteCurrency} plan at Paystack, so ${def.currency} payments are paused.`;
    }
    if (Number.isFinite(remoteAmount) && remoteAmount !== def.amountMinor) {
      log.error("stored plan amount does not match paystack", {
        currency: def.currency,
        planCode: code,
        expectedAmountMinor: def.amountMinor,
        remoteAmount,
      });
      return `The stored ${def.currency} plan at Paystack charges a different amount than the page shows, so ${def.currency} payments are paused.`;
    }
    if (remoteInterval !== "" && remoteInterval !== String(def.interval).toLowerCase()) {
      log.error("stored plan interval does not match paystack", {
        currency: def.currency,
        planCode: code,
        remoteInterval,
      });
      return `The stored ${def.currency} plan at Paystack is not ${def.interval}, so ${def.currency} payments are paused.`;
    }
    planCheckCache.set(cacheKey, Date.now());
    return null;
  } catch (err) {
    const details = err instanceof AppError ? (err.details as { httpStatus?: number } | undefined) : undefined;
    const status = Number(details?.httpStatus ?? 0);
    if (status === 400 || status === 404) {
      // The plan does not exist on the account behind this secret key. This is
      // usually a test-mode plan with a live key, or the other way round.
      log.error("stored plan code is unknown to paystack", {
        currency: def.currency,
        planCode: code,
        httpStatus: status,
      });
      return `The stored ${def.currency} plan code was not found on this Paystack account. Check that the plan and the API key are both in test mode or both in live mode.`;
    }
    // A transient provider or network problem must not stop a checkout even
    // though the stored code could not be re-checked.
    log.warn("could not verify the stored plan code; continuing", {
      currency: def.currency,
      planCode: code,
      message: errorMessage(err),
    });
    return null;
  }
}

/**
 * Only one reconciliation per currency may run at a time. Without this, two
 * clicks can both create a Paystack plan and the second code overwrites the
 * first, which leaves a plan in the dashboard that Lintel no longer uses.
 */
const planSyncInFlight = new Map<string, Promise<PlanRow>>();

function syncPlanOnce(def: (typeof BILLING_PLANS)[number]): Promise<PlanRow> {
  const running = planSyncInFlight.get(def.currency);
  if (running) return running;
  const run = syncPlan(def);
  const tracked = run.finally(() => {
    if (planSyncInFlight.get(def.currency) === tracked) planSyncInFlight.delete(def.currency);
  });
  planSyncInFlight.set(def.currency, tracked);
  return tracked;
}

/**
 * Reconcile both plans independently. A provider failure is recorded for that
 * currency and never prevents the other plan or the billing status response.
 */
export async function syncPlans(): Promise<PlanSyncResult> {
  const plans: PlanRow[] = [];
  const errors: PlanSyncError[] = [];
  for (const def of BILLING_PLANS) {
    try {
      plans.push(await syncPlanOnce(def));
    } catch (err) {
      const message = errorMessage(err);
      const details =
        err instanceof AppError
          ? (err.details as { stage?: string; httpStatus?: number | null; providerMessage?: string } | undefined)
          : undefined;
      log.error("billing plan sync failed", { currency: def.currency, message });
      errors.push({
        currency: def.currency,
        message,
        stage: details?.stage,
        httpStatus: details?.httpStatus ?? null,
        providerMessage: details?.providerMessage,
        accountRequirement: currencyRequirementNote(def.currency, details?.providerMessage ?? message),
      });
      // Show the local price even when the provider rejected the plan.
      const fallback = await getDb()
        .get<PlanRow>(
          "SELECT * FROM billing_plans WHERE currency = ? AND amount_minor = ? AND interval = ?",
          def.currency,
          def.amountMinor,
          def.interval,
        )
        .catch(() => null);
      if (fallback) {
        plans.push(fallback);
        // A stored failure is still a real failure on this request. Surface it
        // even when the provider call was skipped for another reason.
        if (fallback.last_error && !errors.some((item) => item.currency === fallback!.currency)) {
          errors.push({ currency: fallback.currency, message: fallback.last_error });
        }
      }
    }
  }
  return { plans, errors };
}

/** Keep the old call shape; provider failures are logged by syncPlans. */
export async function ensurePlans(): Promise<PlanRow[]> {
  return (await syncPlans()).plans;
}

export async function getPlan(currency: string, interval: string = "monthly"): Promise<PlanRow> {
  // Read only. Plan reconciliation belongs to syncPlans, so a status request
  // cannot trigger a provider call or fail because Paystack is unavailable.
  const def = BILLING_PLANS.find((p) => p.currency === currency && p.interval === interval);
  if (!def) throw validationFailed("Unsupported currency or interval");
  const precise = await getDb().get<PlanRow>(
    "SELECT * FROM billing_plans WHERE currency = ? AND amount_minor = ? AND interval = ?",
    currency,
    def.amountMinor,
    def.interval,
  );
  if (!precise) throw serviceUnavailable("Billing plan is not available");
  return precise;
}

export async function getSubscription(userId: string): Promise<SubscriptionRow | null> {
  return getDb().get<SubscriptionRow>("SELECT * FROM billing_subscriptions WHERE user_id = ?", userId);
}

export function isSubscriptionActive(sub: SubscriptionRow | null, nowMs = Date.now()): boolean {
  if (!sub) return false;
  // Free account plans are represented by the absence of a subscription row,
  // so this only describes a stored subscription record.
  // Complimentary grants expire on grant_expires_at even when marked active.
  if ((sub as any).grant_expires_at && nowMs > Number((sub as any).grant_expires_at)) return false;
  if (sub.status === "active") {
    return sub.current_period_end === null || nowMs <= sub.current_period_end;
  }
  if (sub.status === "cancelled") {
    return sub.current_period_end !== null && nowMs <= sub.current_period_end;
  }
  if (sub.status === "past_due") {
    return sub.grace_until !== null && nowMs <= sub.grace_until;
  }
  return false;
}

/**
 * Whether an active subscription is a paid plan (Weekly, Monthly or a
 * complimentary grant). Free accounts have no paid subscription, so they are
 * not "active" in the paid sense even though their account plan is valid.
 */
export function isPaidSubscription(sub: SubscriptionRow | null, nowMs = Date.now()): boolean {
  if (!isSubscriptionActive(sub, nowMs)) return false;
  const source = String((sub as any)?.source ?? "paid");
  const amount = Number((sub as any)?.amount_minor ?? 0);
  // Complimentary grants are full-access even though they cost nothing.
  if (source === "complimentary") return true;
  // A zero-amount, non-complimentary row is the Free account plan.
  if (amount === 0) return false;
  return true;
}

/**
 * What the account can do right now, derived from its subscription record.
 * Free is the absence of an active paid subscription, so the access endpoint
 * and the server gates can never disagree because of `users.plan`.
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

export function planDaysForSubscription(sub: Pick<SubscriptionRow, "currency" | "amount_minor">): number {
  const def = BILLING_PLANS.find(
    (plan) => plan.currency === sub.currency && plan.amountMinor === Number(sub.amount_minor),
  );
  return def?.interval === "weekly" ? 7 : PERIOD_DAYS;
}

/** The plan interval shown for an account: free, weekly or monthly. */
export function subscriptionPlanId(sub: SubscriptionRow | null, nowMs = Date.now()): AccountEntitlements["planId"] {
  if (!isPaidSubscription(sub, nowMs) || !sub) return "free";
  if (String((sub as any).source ?? "paid") === "complimentary") return "complimentary";
  const def = BILLING_PLANS.find(
    (plan) => plan.currency === sub.currency && plan.amountMinor === Number(sub.amount_minor),
  );
  return def?.interval === "weekly" ? "weekly" : "monthly";
}

export function entitlementsForSubscription(sub: SubscriptionRow | null, nowMs = Date.now()): AccountEntitlements {
  const planId = subscriptionPlanId(sub, nowMs);
  const paid = planId !== "free";
  if (!paid) {
    const free = getPlanDefinition("free")!;
    return {
      planId: "free",
      planName: free.name,
      paid: false,
      tournamentTools: true,
      maintenanceTools: false,
      maxLivingTournaments: free.limits.maxLivingTournaments,
      tournamentLifetimeHours: free.limits.tournamentLifetimeHours,
    };
  }
  const monthly = getPlanDefinition("monthly")!;
  const weekly = getPlanDefinition("weekly")!;
  const name = planId === "weekly" ? weekly.name : planId === "complimentary" ? "Complimentary" : monthly.name;
  return {
    planId,
    planName: name,
    paid: true,
    tournamentTools: true,
    maintenanceTools: true,
    maxLivingTournaments: null,
    tournamentLifetimeHours: null,
  };
}

/** Keep `users.plan` aligned with the effective plan; it is only a mirror. */
async function mirrorUserPlan(userId: string, plan: string): Promise<void> {
  await getDb()
    .run("UPDATE users SET plan = ?, updated_at = ? WHERE id = ? AND plan <> ?", plan, now(), userId, plan)
    .catch(() => undefined);
}

/** A paid account removes the Free-plan lifetime from its living tournaments. */
async function clearFreeExpiry(tx: { run: (sql: string, ...params: unknown[]) => Promise<number> }, userId: string): Promise<void> {
  await tx.run(
    "UPDATE instances SET expires_at = NULL, updated_at = ? WHERE user_id = ? AND deleted_at IS NULL AND expires_at IS NOT NULL",
    now(),
    userId,
  );
  // Pending Free-expiry reminders are cancelled in the same transaction as
  // the verified upgrade, so no reminder can race the upgrade.
  await tx.run(
    "UPDATE instance_expiry_reminders SET status = 'cancelled', updated_at = ? WHERE user_id = ? AND status = 'pending'",
    now(),
    userId,
  );
}

/**
 * The single subscription rule for the whole API.
 *
 * A refusal is a structured error: `subscription_required` names the feature
 * and the account's current state, so the browser can explain the restriction
 * and offer the plan instead of showing a generic refusal.
 */
export async function requireActiveSubscription(
  user: UserRow,
  feature: PaidFeatureId,
): Promise<void> {
  // Free accounts keep every tournament tool. The one-living-tournament and
  // 48-hour limits are enforced when a tournament is created, not here.
  if (!featureRequiresPaidPlan(feature)) return;
  const sub = await getSubscription(user.id);
  if (isPaidSubscription(sub)) return;
  const definition = PAID_FEATURES[feature];
  const state = sub?.status ?? "unpaid";
  const reason = subscriptionGateReason(state, {
    active: isSubscriptionActive(sub),
    graceUntil: sub?.grace_until ?? null,
    currentPeriodEnd: sub?.current_period_end ?? null,
  });
  throw new AppError(
    "subscription_required",
    `Subscription required to ${definition.label}. ${reason.action}`,
    {
      feature,
      featureLabel: definition.label,
      subscriptionStatus: state,
      graceUntil: sub?.grace_until ?? null,
      currentPeriodEnd: sub?.current_period_end ?? null,
    },
  );
}

export async function listPayments(userId: string): Promise<PaymentRow[]> {
  return getDb().all<PaymentRow>(
    "SELECT * FROM billing_payments WHERE user_id = ? ORDER BY created_at DESC LIMIT 50",
    userId,
  );
}

interface CheckoutReservation {
  userId: string;
  subscriptionId: string;
  paymentId: string;
  createdSubscription: boolean;
  previous: {
    planId: string | null;
    currency: string;
    amountMinor: number;
    checkoutReference: string | null;
    status: string;
    paymentMethod: string;
    mandateReference: string | null;
    mandateStatus: string | null;
  } | null;
}

/**
 * Record the attempt that is about to be sent to Paystack.
 *
 * The user row is locked for the length of the transaction, so two clicks
 * cannot both create a pending subscription. Only a live or recently started
 * subscription blocks the attempt; a stale or failed attempt is reused, so a
 * rejected provider request never blocks a retry.
 */
async function reserveCheckout(
  user: UserRow,
  currency: string,
  plan: PlanRow,
  reference: string,
  ts: number,
  paymentMethod: "card" | "direct_debit" = "card",
): Promise<CheckoutReservation> {
  return transaction(async (tx) => {
    await tx.run("SELECT pg_advisory_xact_lock(hashtext(?))", `lintel-checkout:${user.id}`);
    const existing = await tx.get<SubscriptionRow>(
      "SELECT * FROM billing_subscriptions WHERE user_id = ?",
      user.id,
    );
    if (existing && isSubscriptionActive(existing)) {
      throw conflict("An active subscription already exists for this account");
    }
    // A failed mandate is a finished attempt, not a checkout in progress.
    const retryable = existing?.mandate_status === "failed" || existing?.mandate_status === "inactive";
    if (
      existing &&
      existing.status === "pending" &&
      !retryable &&
      existing.checkout_authorization_url &&
      Number(existing.checkout_expires_at ?? 0) > ts
    ) {
      throw conflict("A checkout is already in progress. Resume it or check its payment status.");
    }
    if (
      existing &&
      existing.status === "pending" &&
      !retryable &&
      !existing.checkout_authorization_url &&
      ts - Number(existing.updated_at ?? 0) < CHECKOUT_IN_PROGRESS_MS
    ) {
      throw conflict("A checkout is already starting. Try again in a moment.");
    }
    if (
      existing &&
      existing.payment_method === "direct_debit" &&
      existing.mandate_status === "active" &&
      !existing.paystack_subscription_code
    ) {
      throw conflict("A bank mandate is already approved. Open billing again to activate it.");
    }

    const subId = existing ? existing.id : newId("sub");
    const paymentId = newId("pay");
    if (existing) {
      // An abandoned attempt leaves a pending payment behind. Close it so the
      // history stays honest; successful payments are never touched.
      await tx.run(
        `UPDATE billing_payments
         SET status = 'failed', failure_reason = 'Checkout was not completed; a new attempt was started'
         WHERE subscription_id = ? AND status = 'pending'`,
        subId,
      );
      await tx.run(
        `UPDATE billing_subscriptions
         SET plan_id = ?, currency = ?, amount_minor = ?, checkout_reference = ?, status = 'pending',
             payment_method = ?, mandate_reference = NULL,
             mandate_status = ?, paystack_authorization_code = NULL, paystack_customer_code = NULL,
             paystack_subscription_code = NULL, paystack_email_token = NULL, mandate_bank = NULL,
             mandate_last4 = NULL, mandate_activated_at = NULL,
             current_period_start = NULL, current_period_end = NULL, next_payment_date = NULL,
             checkout_authorization_url = NULL, checkout_expires_at = NULL,
             checkout_status = 'initializing', checkout_plan_interval = ?,
             grace_until = NULL, updated_at = ?
         WHERE id = ?`,
        plan.id,
        currency,
        plan.amount_minor,
        reference,
        paymentMethod,
        paymentMethod === "direct_debit" ? "requested" : null,
        plan.interval,
        ts,
        subId,
      );
    } else {
      await tx.run(
        `INSERT INTO billing_subscriptions (id, user_id, plan_id, currency, amount_minor, checkout_reference, status, payment_method, mandate_status, checkout_status, checkout_plan_interval, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, 'initializing', ?, ?, ?)`,
        subId,
        user.id,
        plan.id,
        currency,
        plan.amount_minor,
        reference,
        paymentMethod,
        paymentMethod === "direct_debit" ? "requested" : null,
        plan.interval,
        ts,
        ts,
      );
    }
    await tx.run(
      `INSERT INTO billing_payments (id, user_id, subscription_id, paystack_reference, amount_minor, currency, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
      paymentId,
      user.id,
      subId,
      reference,
      plan.amount_minor,
      currency,
      ts,
    );
    log.info("checkout attempt recorded", {
      userId: user.id,
      currency,
      reference,
      method: paymentMethod,
      reusedSubscription: Boolean(existing),
    });
    return {
      userId: user.id,
      subscriptionId: subId,
      paymentId,
      createdSubscription: !existing,
      previous: existing
        ? {
            planId: existing.plan_id,
            currency: existing.currency,
            amountMinor: existing.amount_minor,
            checkoutReference: existing.checkout_reference,
            status: existing.status,
            paymentMethod: existing.payment_method,
            mandateReference: existing.mandate_reference,
            mandateStatus: existing.mandate_status,
          }
        : null,
    };
  });
}

/**
 * Undo an attempt that Paystack did not accept. Only the pending rows created
 * by this attempt are removed; a successful payment or a valid subscription is
 * never deleted, so a later attempt can start cleanly.
 */
async function releaseCheckout(reservation: CheckoutReservation, failure: unknown): Promise<void> {
  try {
    await transaction(async (tx) => {
      await tx.run("SELECT pg_advisory_xact_lock(hashtext(?))", `lintel-checkout:${reservation.userId}`);
      await tx.run(
        "DELETE FROM billing_payments WHERE id = ? AND status = 'pending'",
        reservation.paymentId,
      );
      if (reservation.createdSubscription) {
        await tx.run(
          "DELETE FROM billing_subscriptions WHERE id = ? AND status = 'pending'",
          reservation.subscriptionId,
        );
      } else if (reservation.previous) {
        const prev = reservation.previous;
        await tx.run(
          `UPDATE billing_subscriptions
           SET plan_id = ?, currency = ?, amount_minor = ?, checkout_reference = ?, status = ?,
               payment_method = ?, mandate_reference = ?, mandate_status = ?, updated_at = ?
           WHERE id = ? AND status = 'pending'`,
          prev.planId,
          prev.currency,
          prev.amountMinor,
          prev.checkoutReference,
          prev.status,
          prev.paymentMethod,
          prev.mandateReference,
          prev.mandateStatus,
          now(),
          reservation.subscriptionId,
        );
      }
    });
  } catch (cleanupErr) {
    // The provider failure is the useful error; report the cleanup problem too.
    log.error("checkout rollback failed", {
      userId: reservation.userId,
      message: errorMessage(cleanupErr),
      cause: errorMessage(failure),
    });
  }
}

export interface CheckoutStart {
  authorizationUrl: string;
  reference: string;
  accessCode: string | null;
  /** card or direct_debit; the client shows the matching follow-up. */
  method: "card" | "direct_debit";
  /** True when the customer must approve a bank mandate before any charge. */
  mandate: boolean;
}

/** Guard the provider rule: only alphanumerics and - . = are accepted. */
function guardReference(reference: string): void {
  if (!isValidPaystackReference(reference)) {
    throw new AppError("internal", "Could not build a Paystack transaction reference");
  }
}

/**
 * Read the plan and confirm Paystack still knows the stored code. A plan that
 * the provider rejected must not reach a checkout request.
 */
async function usablePlan(currency: string, interval: string = "monthly"): Promise<PlanRow> {
  const def = BILLING_PLANS.find((p) => p.currency === currency && p.interval === interval)!;
  const sync = await syncPlans();
  const plan = await getPlan(currency, interval);
  const planProblem = await planCodeProblem(plan, def);
  if (planProblem) {
    const storedProviderError = sync.errors.find((item) => item.currency === currency)?.message;
    log.error("checkout blocked: plan not usable", {
      currency,
      planCode: plan.paystack_plan_code ?? null,
      planProblem,
      providerError: storedProviderError ?? null,
    });
    throw serviceUnavailable(storedProviderError ?? planProblem, {
      stage: "plan_lookup",
      currency,
      providerMessage: planProblem,
    });
  }
  return plan;
}

/** Start a card checkout through Paystack Checkout. */
export async function initializeCheckout(
  user: UserRow,
  currency: string,
  method: "card" | "direct_debit" = "card",
  interval: string = "monthly",
): Promise<CheckoutStart> {
  if (!["USD", "NGN"].includes(currency)) throw validationFailed("Unsupported currency");
  if (currency === "NGN" && !["weekly", "monthly"].includes(interval)) {
    throw validationFailed("Choose the Weekly or Monthly plan");
  }
  if (currency === "USD" && interval !== "monthly") throw validationFailed("USD is available monthly only");
  if (method === "direct_debit") return initializeDirectDebit(user, currency, interval);

  // Recoverable checkout: an existing valid Paystack link is returned as-is,
  // so a second click or a return visit cannot create a second charge. An
  // expired link is reconciled with Paystack first and only then replaced.
  const existingPending = await getSubscription(user.id);
  if (existingPending && existingPending.status === "pending" && existingPending.checkout_authorization_url) {
    const expiresAt = Number(existingPending.checkout_expires_at ?? 0);
    const valid =
      existingPending.checkout_status !== "cancelled" && (expiresAt === 0 || expiresAt > now());
    if (valid) {
      return {
        authorizationUrl: existingPending.checkout_authorization_url,
        reference: existingPending.checkout_reference ?? "",
        accessCode: null,
        method: "card",
        mandate: false,
      };
    }
    if (existingPending.checkout_reference && config.paystackSecretKey) {
      try {
        const verified = await verifyCheckout(user, existingPending.checkout_reference);
        if (isPaidSubscription(verified)) {
          throw conflict("Your payment was already confirmed and your plan is active.");
        }
      } catch (err) {
        const code = err instanceof AppError ? err.code : "";
        // A failed, abandoned or unknown transaction is safe to replace. A
        // provider outage is rethrown so we never risk a duplicate charge.
        if (!(code === "bad_request" || code === "not_found")) throw err;
      }
    }
  }

  const plan = await usablePlan(currency, interval);

  const reference = newCheckoutReference();
  guardReference(reference);
  const ts = now();
  const reservation = await reserveCheckout(user, currency, plan, reference, ts, "card");

  let data: any;
  try {
    data = await paystackRequest<any>(
      "/transaction/initialize",
      "POST",
      {
        email: user.email,
        amount: plan.amount_minor,
        currency,
        plan: plan.paystack_plan_code,
        reference,
        callback_url: `${config.baseUrl}/billing`,
        metadata: { userId: user.id, currency },
      },
      { stage: "transaction_initialize", currency },
    );
  } catch (err) {
    await releaseCheckout(reservation, err);
    throw err;
  }

  if (!data?.authorization_url) {
    const failure = providerError("Paystack refused starting the payment: no checkout URL was returned", {
      stage: "transaction_initialize",
      currency,
      httpStatus: 200,
      providerMessage: "no authorization_url in the response",
    });
    log.error("paystack initialize returned no checkout url", { currency, reference });
    await releaseCheckout(reservation, failure);
    throw failure;
  }

  const authorizationUrl = String(data.authorization_url);
  const checkoutExpiresAt = now() + CHECKOUT_LINK_TTL_MS;
  await getDb().run(
    `UPDATE billing_subscriptions
     SET checkout_authorization_url = ?, checkout_expires_at = ?, checkout_status = 'open',
         checkout_plan_interval = ?, updated_at = ?
     WHERE id = ?`,
    authorizationUrl,
    checkoutExpiresAt,
    plan.interval,
    now(),
    reservation.subscriptionId,
  );
  log.info("checkout initialized", {
    userId: user.id,
    currency,
    method,
    reference,
    planCode: plan.paystack_plan_code,
    amountMinor: plan.amount_minor,
  });
  return {
    authorizationUrl,
    reference: String(data.reference ?? reference),
    accessCode: data.access_code ?? null,
    method: "card",
    mandate: false,
  };
}

/**
 * Paystack's standalone Direct Debit flow for Nigeria.
 *
 * 1. POST /customer/authorization/initialize with channel=direct_debit gives a
 *    hosted mandate page. The customer approves it there.
 * 2. The customer returns to /billing; the mandate is then verified with
 *    GET /customer/authorization/verify/:reference.
 * 3. Only when the mandate is active do we attach the customer to the NGN plan
 *    with POST /subscription and the mandate's authorization code.
 * 4. Access starts only when the first charge is confirmed (charge.success or
 *    a verified transaction), never from the mandate alone.
 *
 * Direct Debit is a merchant feature: Paystack enables it per business for
 * Nigerian accounts. A refusal here is reported, not hidden.
 */
export async function initializeDirectDebit(user: UserRow, currency: string, interval: string = "monthly"): Promise<CheckoutStart> {
  if (currency !== "NGN") {
    throw validationFailed("Direct Debit is available for Nigerian (NGN) payments only");
  }
  const plan = await usablePlan("NGN", interval);
  const reference = newCheckoutReference();
  guardReference(reference);
  const ts = now();
  const reservation = await reserveCheckout(user, "NGN", plan, reference, ts, "direct_debit");

  let data: any;
  try {
    // Hosted mandate page: the customer reviews and approves the debit there.
    data = await paystackRequest<any>(
      "/customer/authorization/initialize",
      "POST",
      {
        email: user.email,
        channel: "direct_debit",
        callback_url: `${config.baseUrl}/billing?direct_debit=1`,
        use_hosted_url: true,
      },
      { stage: "mandate_create", currency: "NGN" },
    );
  } catch (err) {
    await releaseCheckout(reservation, err);
    throw err;
  }

  const redirectUrl = data?.redirect_url ?? data?.authorization_url ?? null;
  const mandateReference = data?.reference ? String(data.reference) : reference;
  if (!redirectUrl) {
    const failure = providerError("Paystack refused starting the bank mandate: no approval URL was returned", {
      stage: "mandate_create",
      currency: "NGN",
      httpStatus: 200,
      providerMessage: String(data?.status ?? "no redirect_url in the response"),
    });
    log.error("paystack mandate initialize returned no redirect url", { reference });
    await releaseCheckout(reservation, failure);
    throw failure;
  }

  // The provider picks the mandate reference, and the callback carries it. Swap
  // our local placeholder for it so the callback can find this attempt.
  await transaction(async (tx) => {
    await tx.run(
      "UPDATE billing_subscriptions SET mandate_reference = ?, checkout_reference = ?, updated_at = ? WHERE id = ?",
      mandateReference,
      mandateReference,
      now(),
      reservation.subscriptionId,
    );
    await tx.run(
      "UPDATE billing_payments SET paystack_reference = ? WHERE id = ? AND status = 'pending'",
      mandateReference,
      reservation.paymentId,
    );
    await tx.run(
      `UPDATE billing_subscriptions
       SET checkout_authorization_url = ?, checkout_expires_at = ?, checkout_status = 'open',
           checkout_plan_interval = ?, updated_at = ?
       WHERE id = ?`,
      String(redirectUrl),
      now() + CHECKOUT_LINK_TTL_MS,
      plan.interval,
      now(),
      reservation.subscriptionId,
    );
  });

  log.info("direct debit mandate started", {
    userId: user.id,
    currency: "NGN",
    reference: mandateReference,
    planCode: plan.paystack_plan_code,
    providerStatus: data?.status ?? null,
  });
  return {
    authorizationUrl: String(redirectUrl),
    reference: mandateReference,
    accessCode: data?.access_code ?? null,
    method: "direct_debit",
    mandate: true,
  };
}

/**
 * One subscription attach per account at a time. Without this, a webhook and a
 * page callback that arrive together can both create a Paystack subscription.
 */
const attachInFlight = new Map<string, Promise<SubscriptionRow>>();

/**
 * Attach an authorized mandate to the NGN plan with POST /subscription. This
 * creates the recurring billing cycle; it does not by itself grant access.
 */
async function attachMandateSubscription(sub: SubscriptionRow): Promise<SubscriptionRow> {
  if (sub.paystack_subscription_code) return sub;
  if (!sub.paystack_authorization_code || !sub.paystack_customer_code) return sub;
  const running = attachInFlight.get(sub.user_id);
  if (running) return running;

  let tracked: Promise<SubscriptionRow>;
  const run = (async () => {
    const current = await getSubscription(sub.user_id);
    if (!current || current.paystack_subscription_code) return current ?? sub;
    const plan = await getPlan("NGN").catch(() => null);
    if (!plan?.paystack_plan_code) {
      log.error("cannot attach the mandate: the NGN plan has no paystack code", { userId: sub.user_id });
      return current;
    }
    const data = await paystackRequest<any>(
      "/subscription",
      "POST",
      {
        customer: current.paystack_customer_code,
        plan: plan.paystack_plan_code,
        // Always name the mandate authorization; Paystack otherwise picks the
        // customer's most recent authorization, which may be a card.
        authorization: current.paystack_authorization_code,
      },
      { stage: "subscription_create", currency: "NGN" },
    );
    const nextRaw = data?.next_payment_date ?? null;
    const nextPayment = nextRaw ? Date.parse(String(nextRaw)) : null;
    await getDb().run(
      `UPDATE billing_subscriptions
       SET paystack_subscription_code = ?, paystack_email_token = ?, next_payment_date = COALESCE(?, next_payment_date),
           updated_at = ?
       WHERE id = ?`,
      data?.subscription_code ?? null,
      data?.email_token ?? null,
      Number.isFinite(nextPayment as number) ? nextPayment : null,
      now(),
      current.id,
    );
    log.info("direct debit subscription attached", {
      userId: sub.user_id,
      planCode: plan.paystack_plan_code,
      subscriptionCode: data?.subscription_code ?? null,
      // No access yet: the first charge must still be confirmed.
    });
    return (await getSubscription(sub.user_id)) ?? current;
  })().finally(() => {
    if (attachInFlight.get(sub.user_id) === tracked) attachInFlight.delete(sub.user_id);
  });
  tracked = run;
  attachInFlight.set(sub.user_id, tracked);
  return tracked;
}

export interface MandateVerification {
  subscription: SubscriptionRow;
  /** requested | created | active | failed | inactive */
  mandateStatus: string;
  /** True only after a confirmed successful payment. */
  paymentConfirmed: boolean;
}

/**
 * Check a mandate directly with Paystack, then attach the plan when it is
 * active. The browser return alone never counts as approval.
 */
export async function verifyDirectDebit(user: UserRow, reference: string): Promise<MandateVerification> {
  const sub = await getDb().get<SubscriptionRow>(
    "SELECT * FROM billing_subscriptions WHERE mandate_reference = ? OR checkout_reference = ?",
    reference,
    reference,
  );
  if (!sub) throw notFound("Bank mandate not found");
  if (sub.user_id !== user.id) throw forbidden("This mandate does not belong to your account");

  const finish = async (current: SubscriptionRow, mandateStatus: string): Promise<MandateVerification> => ({
    subscription: current,
    mandateStatus,
    paymentConfirmed: current.status === "active",
  });

  if (sub.mandate_status === "active" && sub.paystack_authorization_code) {
    const attached = await attachMandateSubscription(sub);
    return finish(attached, "active");
  }
  if (sub.mandate_status === "failed") return finish(sub, "failed");

  const data = await paystackRequest<any>(
    `/customer/authorization/verify/${encodeURIComponent(reference)}`,
    "GET",
    undefined,
    { stage: "mandate_verify", currency: "NGN" },
  );
  const status = String(data?.status ?? "").toLowerCase();
  if (status === "failed") {
    await getDb().run(
      "UPDATE billing_subscriptions SET mandate_status = 'failed', updated_at = ? WHERE id = ?",
      now(),
      sub.id,
    );
    log.warn("direct debit mandate failed", { userId: user.id });
    const failed = (await getSubscription(user.id)) ?? sub;
    return finish(failed, "failed");
  }

  const authorizationCode = data?.authorization_code ? String(data.authorization_code) : null;
  if (!authorizationCode) {
    // Pending: the customer has not approved yet, or the bank is still working
    // on the activation step. No access and no subscription.
    return finish(sub, status === "" ? "pending" : status);
  }
  const active = data?.active === true;
  const customerCode =
    data?.customer?.code ?? data?.customer?.customer_code ?? data?.customer_code ?? sub.paystack_customer_code;
  await getDb().run(
    `UPDATE billing_subscriptions
     SET paystack_authorization_code = ?, paystack_customer_code = COALESCE(?, paystack_customer_code),
         mandate_status = ?, mandate_bank = COALESCE(?, mandate_bank),
         mandate_last4 = COALESCE(?, mandate_last4), mandate_activated_at = ?, updated_at = ?
     WHERE id = ?`,
    authorizationCode,
    customerCode,
    active ? "active" : "created",
    data?.bank ?? null,
    data?.last4 ?? null,
    active ? now() : null,
    now(),
    sub.id,
  );
  const updated = (await getSubscription(user.id)) ?? sub;
  if (!active) return finish(updated, "created");
  try {
    const attached = await attachMandateSubscription(updated);
    return finish(attached, "active");
  } catch (attachErr) {
    // The mandate is genuinely active; only the plan attach failed. Keep the
    // status honest, and let the webhook or the next billing page load retry.
    log.error("could not attach the mandate subscription", {
      userId: user.id,
      message: errorMessage(attachErr),
    });
    return finish(updated, "active");
  }
}

/** Stop the mandate at Paystack and record that it can no longer be charged. */
async function deactivateMandate(sub: SubscriptionRow): Promise<void> {
  if (!sub.paystack_authorization_code) return;
  try {
    await paystackRequest<any>(
      "/customer/authorization/deactivate",
      "POST",
      { authorization_code: sub.paystack_authorization_code },
      { stage: "authorization_deactivate", currency: sub.currency },
    );
    log.info("direct debit mandate deactivated", { userId: sub.user_id });
  } catch (err) {
    // The local state still changes; the provider failure is logged so a
    // supporter can finish the deactivation on the Paystack dashboard.
    log.warn("paystack authorization deactivate failed", {
      userId: sub.user_id,
      message: errorMessage(err),
    });
  }
  await getDb().run(
    "UPDATE billing_subscriptions SET mandate_status = 'inactive', updated_at = ? WHERE id = ?",
    now(),
    sub.id,
  );
}

export interface PendingCheckoutInfo {
  active: boolean;
  authorizationUrl: string | null;
  reference: string | null;
  expiresAt: number | null;
}

/** Resume the saved Paystack checkout URL when it is still valid. */
export async function resumePendingCheckout(user: UserRow): Promise<PendingCheckoutInfo> {
  const sub = await getSubscription(user.id);
  if (!sub) throw notFound("No pending checkout found");
  if (isPaidSubscription(sub)) {
    return { active: true, authorizationUrl: null, reference: null, expiresAt: null };
  }
  if (sub.status !== "pending" || !sub.checkout_authorization_url) {
    throw conflict("There is no checkout to resume. Start a new checkout instead.");
  }
  const expiresAt = sub.checkout_expires_at === null ? null : Number(sub.checkout_expires_at);
  if (expiresAt !== null && expiresAt <= now()) {
    throw conflict("The previous checkout link has expired. Start a new checkout.");
  }
  return {
    active: false,
    authorizationUrl: sub.checkout_authorization_url,
    reference: sub.checkout_reference,
    expiresAt,
  };
}

/**
 * Ask Paystack about the pending payment. A delayed success webhook can be
 * reconciled here, and a failed/expired attempt is marked honestly so the user
 * can start a replacement without getting stuck.
 */
export async function checkPendingPayment(user: UserRow): Promise<{
  status: string;
  active: boolean;
  checkoutExpired: boolean;
  message?: string;
}> {
  const sub = await getSubscription(user.id);
  if (!sub) return { status: "none", active: false, checkoutExpired: false };
  if (isPaidSubscription(sub)) {
    return { status: sub.status, active: true, checkoutExpired: false };
  }
  const reference = sub.checkout_reference;
  if (sub.status === "pending" && reference) {
    if (!config.paystackSecretKey) {
      const expired = sub.checkout_expires_at !== null && Number(sub.checkout_expires_at) <= now();
      return { status: expired ? "expired" : "pending", active: false, checkoutExpired: expired };
    }
    try {
      const verified = await verifyCheckout(user, reference);
      return {
        status: verified.status,
        active: isPaidSubscription(verified),
        checkoutExpired: false,
      };
    } catch (err) {
      const code = err instanceof AppError ? err.code : "";
      if (code === "bad_request" || code === "not_found") {
        const current = await getSubscription(user.id);
        const expired =
          current?.checkout_status === "failed" ||
          (current?.checkout_expires_at !== null &&
            current?.checkout_expires_at !== undefined &&
            Number(current.checkout_expires_at) <= now()) ||
          !current?.checkout_authorization_url;
        return {
          status: expired ? "expired" : (current?.status ?? "pending"),
          active: false,
          checkoutExpired: expired,
          message: err instanceof Error ? err.message : "Payment was not completed",
        };
      }
      throw err;
    }
  }
  const expired = sub.checkout_expires_at !== null && Number(sub.checkout_expires_at) <= now();
  return { status: sub.status, active: false, checkoutExpired: expired };
}

/** User abandoned the pending checkout: close it so a fresh attempt is safe. */
export async function cancelPendingCheckout(user: UserRow): Promise<SubscriptionRow> {
  const sub = await getSubscription(user.id);
  if (!sub) throw notFound("No pending checkout found");
  if (isPaidSubscription(sub)) throw conflict("Your subscription is already active");
  await transaction(async (tx) => {
    const ts = now();
    await tx.run(
      `UPDATE billing_payments
       SET status = 'failed', failure_reason = 'Checkout was cancelled before payment completed'
       WHERE subscription_id = ? AND status = 'pending'`,
      sub.id,
    );
    await tx.run(
      `UPDATE billing_subscriptions
       SET status = 'cancelled', canceled_at = COALESCE(canceled_at, ?),
           checkout_status = 'cancelled', checkout_authorization_url = NULL, checkout_expires_at = NULL,
           updated_at = ?
       WHERE id = ? AND status IN ('pending','unpaid')`,
      ts,
      ts,
      sub.id,
    );
  });
  return (await getSubscription(user.id))!;
}

export async function verifyCheckout(user: UserRow, reference: string): Promise<SubscriptionRow> {
  const payment = await getDb().get<PaymentRow>(
    "SELECT * FROM billing_payments WHERE paystack_reference = ?",
    reference,
  );
  if (!payment) throw notFound("Payment not found");
  // After a successful verification the subscription's checkout_reference is
  // cleared, so a second redirect (refresh or back button) must find the
  // subscription through the payment's own link.
  const sub =
    (payment.subscription_id
      ? await getDb().get<SubscriptionRow>("SELECT * FROM billing_subscriptions WHERE id = ?", payment.subscription_id)
      : null) ??
    (await getDb().get<SubscriptionRow>(
      "SELECT * FROM billing_subscriptions WHERE checkout_reference = ?",
      reference,
    ));
  if (!sub) throw notFound("Payment not found");
  if (sub.user_id !== user.id || payment.user_id !== user.id) throw forbidden("This payment does not belong to your account");

  // Idempotent: already verified.
  if (payment.status === "success" && isPaidSubscription(sub)) {
    const current = (await getSubscription(user.id))!;
    await mirrorUserPlan(user.id, subscriptionPlanId(current) === "weekly" ? "weekly" : "monthly");
    await clearFreeExpiry(getDb(), user.id);
    return current;
  }

  const data = await paystackRequest<any>(`/transaction/verify/${encodeURIComponent(reference)}`, "GET", undefined, {
    stage: "transaction_verify",
    currency: sub.currency,
  });
  const verifiedStatus = String(data.status ?? "").toLowerCase();
  if (verifiedStatus !== "success") {
    // Only a terminal provider answer closes the attempt. An ongoing/pending
    // verification keeps the attempt open so it can still complete and a
    // replacement cannot be charged while Paystack is processing this one.
    const terminal = ["failed", "abandoned", "cancelled", "reversed"].includes(verifiedStatus);
    if (terminal) {
      await getDb().run(
        "UPDATE billing_payments SET status = 'failed', failure_reason = ? WHERE paystack_reference = ?",
        String(data.gateway_response ?? verifiedStatus ?? "verification failed"),
        reference,
      );
      await getDb().run(
        "UPDATE billing_subscriptions SET checkout_status = 'failed', updated_at = ? WHERE id = ? AND status = 'pending'",
        now(),
        sub.id,
      );
      await notify({
        userId: user.id,
        eventKey: `billing-payment-failed:${reference}`,
        category: "billing",
        title: "Payment was not completed",
        body: "Your account was not charged for this attempt. Open Billing to try again.",
        url: `/billing`,
      });
    }
    throw badRequest(terminal ? "Payment was not successful" : "Payment is still being processed");
  }
  if (Number(data.amount) !== sub.amount_minor || String(data.currency).toUpperCase() !== sub.currency) {
    throw badRequest("Payment amount or currency does not match");
  }

  const ts = now();
  const periodEnd = ts + planDaysForSubscription(sub) * 24 * 60 * 60 * 1000;
  const customerCode =
    typeof data.customer === "string" ? data.customer : data.customer?.customer_code ?? data.customer?.code ?? sub.paystack_customer_code;
  const subscriptionCode = data.subscription_code ?? data.subscription?.subscription_code ?? sub.paystack_subscription_code;
  const emailToken = data.email_token ?? data.subscription?.email_token ?? sub.paystack_email_token;

  await transaction(async (tx) => {
    await tx.run(
      `UPDATE billing_subscriptions
       SET status = 'active', paystack_customer_code = ?, paystack_subscription_code = ?, paystack_email_token = ?,
           current_period_start = ?, current_period_end = ?, next_payment_date = ?, checkout_reference = NULL, updated_at = ?
       WHERE id = ?`,
      customerCode,
      subscriptionCode,
      emailToken,
      ts,
      periodEnd,
      periodEnd,
      ts,
      sub.id,
    );
    await tx.run(
      `UPDATE billing_payments SET status = 'success', paystack_transaction_id = ?, paid_at = ?, amount_minor = ?, currency = ? WHERE paystack_reference = ?`,
      data.id ?? null,
      ts,
      Number(data.amount),
      String(data.currency).toUpperCase(),
      reference,
    );
    // A verified payment changes access in the same transaction: the mirror
    // on the user row is updated and Free tournament expiry is removed.
    const paidPlan = subscriptionPlanId({ ...sub, status: "active", current_period_end: periodEnd, amount_minor: Number(data.amount) }, ts);
    const mirrored = paidPlan === "weekly" ? "weekly" : "monthly";
    await tx.run("UPDATE users SET plan = ?, updated_at = ? WHERE id = ?", mirrored, ts, user.id);
    await clearFreeExpiry(tx, user.id);
    await tx.run(
      "UPDATE billing_subscriptions SET checkout_authorization_url = NULL, checkout_expires_at = NULL, checkout_status = 'completed', updated_at = ? WHERE id = ?",
      ts,
      sub.id,
    );
  });
  await notify({
    userId: user.id,
    eventKey: `billing-payment:${reference}`,
    category: "billing",
    title: "Payment confirmed",
    body: "Your Lintel plan is active. Your existing tournament was kept and no longer expires.",
    url: `/billing`,
  });

  return (await getSubscription(user.id))!;
}

export async function cancelSubscription(user: UserRow): Promise<SubscriptionRow> {
  const sub = await getSubscription(user.id);
  if (!sub) throw notFound("No subscription found");
  if (sub.paystack_subscription_code && sub.paystack_email_token) {
    try {
      await paystackRequest<any>(
        "/subscription/disable",
        "POST",
        {
          code: sub.paystack_subscription_code,
          token: sub.paystack_email_token,
        },
        { stage: "subscription_disable", currency: sub.currency },
      );
    } catch (err) {
      log.warn("paystack disable failed", { message: err instanceof Error ? err.message : String(err) });
    }
  }
  // A bank mandate can be charged outside the subscription, so it must be
  // deactivated at Paystack as well as cancelled locally.
  if (sub.payment_method === "direct_debit") await deactivateMandate(sub);
  const ts = now();
  await getDb().run(
    `UPDATE billing_subscriptions SET status = 'cancelled', cancel_at_period_end = 1, canceled_at = ?, updated_at = ? WHERE user_id = ?`,
    ts,
    ts,
    user.id,
  );
  return (await getSubscription(user.id))!;
}

/**
 * Find the attempt a mandate event belongs to. The events carry an
 * authorization code, a customer code and an email, but no reference.
 */
async function findMandateSubscription(data: any): Promise<SubscriptionRow | null> {
  const authorizationCode = data?.authorization_code ?? data?.authorization?.authorization_code ?? null;
  if (authorizationCode) {
    const byAuth = await getDb().get<SubscriptionRow>(
      "SELECT * FROM billing_subscriptions WHERE paystack_authorization_code = ?",
      String(authorizationCode),
    );
    if (byAuth) return byAuth;
  }
  const customerCode = data?.customer?.customer_code ?? data?.customer?.code ?? null;
  if (customerCode) {
    const byCustomer = await getDb().get<SubscriptionRow>(
      "SELECT * FROM billing_subscriptions WHERE paystack_customer_code = ?",
      String(customerCode),
    );
    if (byCustomer) return byCustomer;
  }
  const email = typeof data?.customer?.email === "string" ? data.customer.email : null;
  if (email) {
    const owner = await getDb().get<{ id: string }>(
      "SELECT id FROM users WHERE lower(email) = ? ORDER BY created_at ASC LIMIT 1",
      email.toLowerCase(),
    );
    if (owner) {
      const own = await getSubscription(owner.id);
      if (own?.payment_method === "direct_debit") return own;
    }
  }
  return null;
}

function customerCodeFrom(data: any): string | null {
  if (!data) return null;
  if (typeof data.customer === "string") return data.customer;
  return data.customer?.customer_code ?? data.customer?.code ?? data.customer_code ?? null;
}

async function findSubscriptionByCustomerOrCode(customerCode: string | null, subscriptionCode: string | null, userIdHint: string | null): Promise<SubscriptionRow | null> {
  if (subscriptionCode) {
    const byCode = await getDb().get<SubscriptionRow>(
      "SELECT * FROM billing_subscriptions WHERE paystack_subscription_code = ?",
      subscriptionCode,
    );
    if (byCode) return byCode;
  }
  if (customerCode) {
    const byCust = await getDb().get<SubscriptionRow>(
      "SELECT * FROM billing_subscriptions WHERE paystack_customer_code = ?",
      customerCode,
    );
    if (byCust) return byCust;
  }
  if (userIdHint) {
    return getSubscription(userIdHint);
  }
  return null;
}

export async function handleWebhookEvent(payload: any, raw: string): Promise<void> {
  const event = String(payload?.event ?? "");
  const data = payload?.data ?? {};
  const eventId = String(
    payload?.id ?? payload?.event_id ?? `${event}:${data?.id ?? data?.reference ?? data?.subscription_code ?? data?.transaction?.reference ?? crypto.createHash("sha256").update(raw).digest("hex")}`,
  );

  // Idempotency.
  const existing = await getDb().get<{ id: string }>("SELECT id FROM billing_webhook_events WHERE id = ?", eventId);
  if (existing) {
    log.info("duplicate webhook ignored", { eventId, event });
    return;
  }
  try {
    await getDb().run(
      "INSERT INTO billing_webhook_events (id, event_type, paystack_reference, processed_at, payload) VALUES (?, ?, ?, ?, ?)",
      eventId,
      event,
      data?.reference ?? data?.transaction?.reference ?? null,
      now(),
      JSON.stringify(payload ?? {}),
    );
  } catch {
    // Another worker inserted it; treat as duplicate.
    log.info("duplicate webhook ignored", { eventId, event });
    return;
  }

  const customerCode = customerCodeFrom(data);
  const subscriptionCode = data?.subscription_code ?? data?.subscription?.subscription_code ?? data?.code ?? null;
  const userIdHint = (data?.metadata?.userId ?? data?.metadata?.user_id ?? null) as string | null;

  try {
    switch (event) {
      case "subscription.create": {
        let sub = await findSubscriptionByCustomerOrCode(customerCode, subscriptionCode, userIdHint);
        if (!sub && data?.customer?.email) {
          const u = await getDb().get<{ id: string }>(
            "SELECT id FROM users WHERE lower(email) = ? ORDER BY created_at ASC LIMIT 1",
            String(data.customer.email).toLowerCase(),
          );
          if (u) sub = await getSubscription(u.id);
        }
        if (sub) {
          const ts = now();
          const nextPayment = data?.next_payment_date ? Date.parse(data.next_payment_date) : null;
          // Identifiers only. A created subscription is not a payment, so this
          // event never grants access; charge.success does.
          await getDb().run(
            `UPDATE billing_subscriptions
             SET paystack_customer_code = COALESCE(?, paystack_customer_code),
                 paystack_subscription_code = COALESCE(?, paystack_subscription_code),
                 paystack_email_token = COALESCE(?, paystack_email_token),
                 next_payment_date = COALESCE(?, next_payment_date),
                 updated_at = ?
             WHERE id = ?`,
            customerCode,
            subscriptionCode,
            data?.email_token ?? null,
            nextPayment,
            ts,
            sub.id,
          );
        }
        break;
      }
      case "direct_debit.authorization.created": {
        // The customer approved the mandate. It may not be chargeable yet, so
        // no subscription is attached and no access is granted here.
        const sub = await findMandateSubscription(data);
        if (!sub) {
          log.warn("direct debit approval has no matching subscription", { userIdHint });
          break;
        }
        const ts = now();
        await getDb().run(
          `UPDATE billing_subscriptions
           SET paystack_authorization_code = COALESCE(?, paystack_authorization_code),
               paystack_customer_code = COALESCE(?, paystack_customer_code),
               mandate_bank = COALESCE(?, mandate_bank),
               mandate_last4 = COALESCE(?, mandate_last4),
               mandate_status = CASE WHEN mandate_status = 'active' THEN 'active' ELSE 'created' END,
               updated_at = ?
           WHERE id = ?`,
          data?.authorization_code ?? null,
          data?.customer?.code ?? data?.customer?.customer_code ?? null,
          data?.bank ?? null,
          data?.last4 ?? null,
          ts,
          sub.id,
        );
        log.info("direct debit mandate approved", { userId: sub.user_id });
        break;
      }
      case "direct_debit.authorization.active": {
        const sub = await findMandateSubscription(data);
        if (!sub) {
          log.warn("active direct debit mandate has no matching subscription", { userIdHint });
          break;
        }
        // Verify against Paystack before attaching the plan. A webhook can be
        // replayed or out of order; verification is the authority.
        let verified: any = null;
        if (sub.mandate_reference) {
          try {
            verified = await paystackRequest<any>(
              `/customer/authorization/verify/${encodeURIComponent(sub.mandate_reference)}`,
              "GET",
              undefined,
              { stage: "mandate_verify", currency: sub.currency },
            );
          } catch (verifyErr) {
            log.warn("could not verify the mandate on activation; will retry later", {
              userId: sub.user_id,
              message: errorMessage(verifyErr),
            });
            break;
          }
          if (verified?.active !== true) {
            log.warn("mandate activation webhook arrived before verification", { userId: sub.user_id });
            break;
          }
        }
        const ts = now();
        const authorizationCode =
          verified?.authorization_code ?? data?.authorization_code ?? sub.paystack_authorization_code;
        await getDb().run(
          `UPDATE billing_subscriptions
           SET paystack_authorization_code = COALESCE(?, paystack_authorization_code),
               paystack_customer_code = COALESCE(?, paystack_customer_code),
               mandate_status = 'active', mandate_bank = COALESCE(?, mandate_bank),
               mandate_last4 = COALESCE(?, mandate_last4), mandate_activated_at = COALESCE(mandate_activated_at, ?),
               updated_at = ?
           WHERE id = ?`,
          authorizationCode ?? null,
          verified?.customer?.code ?? data?.customer?.code ?? data?.customer?.customer_code ?? null,
          data?.bank ?? null,
          data?.last4 ?? null,
          ts,
          ts,
          sub.id,
        );
        const refreshed = (await getSubscription(sub.user_id)) ?? sub;
        try {
          await attachMandateSubscription(refreshed);
        } catch (attachErr) {
          // The mandate stays active locally; the callback and the next page
          // load retry the attach, and the failure is visible in the log.
          log.error("could not attach the mandate subscription", {
            userId: sub.user_id,
            message: errorMessage(attachErr),
          });
          throw attachErr;
        }
        break;
      }
      case "charge.success": {
        const reference = data?.reference ?? data?.transaction?.reference ?? null;
        // Find or create payment. A webhook can arrive before the browser
        // callback and without customer metadata; the pending payment reference
        // is still enough to find the exact account that started checkout.
        let sub = await findSubscriptionByCustomerOrCode(customerCode, subscriptionCode, userIdHint);
        if (!sub && userIdHint) sub = await getSubscription(userIdHint);
        if (!sub && reference) {
          const pending = await getDb().get<{ subscription_id: string | null }>(
            "SELECT subscription_id FROM billing_payments WHERE paystack_reference = ?",
            reference,
          );
          if (pending?.subscription_id) {
            sub = await getDb().get<SubscriptionRow>(
              "SELECT * FROM billing_subscriptions WHERE id = ?",
              pending.subscription_id,
            );
          }
        }
        if (sub) {
          const paidAmount = data?.amount === undefined || data?.amount === null ? null : Number(data.amount);
          const paidCurrency = data?.currency ? String(data.currency).toUpperCase() : null;
          if (
            (paidAmount !== null && paidAmount !== Number(sub.amount_minor)) ||
            (paidCurrency !== null && paidCurrency !== String(sub.currency).toUpperCase())
          ) {
            log.error("charge webhook amount or currency does not match the subscription", {
              userId: sub.user_id,
              expectedAmount: sub.amount_minor,
              expectedCurrency: sub.currency,
              paidAmount,
              paidCurrency,
            });
            break;
          }
        }
        if (reference) {
          const existingPayment = await getDb().get<PaymentRow>(
            "SELECT * FROM billing_payments WHERE paystack_reference = ?",
            reference,
          );
          if (existingPayment) {
            // Already recorded. A successful payment replayed by a duplicate
            // webhook must not extend the period a second time.
            if (sub) {
              const ts = now();
              if (existingPayment.status === "success") {
                if (sub.status !== "active") {
                  const newEnd =
                    sub.current_period_end !== null && Number(sub.current_period_end) > ts
                      ? Number(sub.current_period_end)
                      : ts + planDaysForSubscription(sub) * 86400000;
                  await getDb().run(
                    `UPDATE billing_subscriptions
                     SET status='active', current_period_end=COALESCE(current_period_end, ?),
                         next_payment_date=COALESCE(next_payment_date, ?), updated_at=?
                     WHERE id=?`,
                    newEnd,
                    newEnd,
                    ts,
                    sub.id,
                  );
                }
              } else {
                const periodEnd = (sub.current_period_end ?? ts) < ts ? ts + PERIOD_DAYS * 86400000 : (sub.current_period_end as number);
                const newEnd = Math.max(periodEnd, ts + planDaysForSubscription(sub) * 86400000);
                await getDb().run(
                  `UPDATE billing_subscriptions
                   SET status='active', paystack_customer_code=COALESCE(?, paystack_customer_code),
                       checkout_reference=NULL, checkout_authorization_url=NULL, checkout_expires_at=NULL,
                       checkout_status='completed', current_period_start=COALESCE(current_period_start, ?),
                       current_period_end=?, next_payment_date=?, updated_at=?
                   WHERE id=?`,
                  customerCode ?? null,
                  ts,
                  newEnd,
                  newEnd,
                  ts,
                  sub.id,
                );
                await getDb().run(
                  "UPDATE billing_payments SET status='success', paid_at=COALESCE(paid_at, ?) WHERE id=?",
                  ts,
                  existingPayment.id,
                );
              }
              await mirrorUserPlan(sub.user_id, subscriptionPlanId({ ...sub, status: "active" }, ts) === "weekly" ? "weekly" : "monthly");
              await clearFreeExpiry(getDb(), sub.user_id);
              if (reference) {
                await notify({
                  userId: sub.user_id,
                  eventKey: `billing-payment:${reference}`,
                  category: "billing",
                  title: "Payment confirmed",
                  body: "Your Lintel plan is active. Your existing tournament was kept and no longer expires.",
                  url: "/billing",
                });
              }
            }
            break;
          }
        }
        if (sub) {
          const ts = now();
          const amount = Number(data?.amount ?? sub.amount_minor);
          const currency = String(data?.currency ?? sub.currency).toUpperCase();
          const periodEnd = ts + planDaysForSubscription(sub) * 86400000;
          await transaction(async (tx) => {
            if (reference) {
              await tx.run(
                `INSERT INTO billing_payments (id, user_id, subscription_id, paystack_reference, paystack_transaction_id, amount_minor, currency, status, paid_at, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 'success', ?, ?)
                 ON CONFLICT (paystack_reference) DO NOTHING`,
                newId("pay"),
                sub!.user_id,
                sub!.id,
                reference,
                data?.id ?? null,
                amount,
                currency,
                ts,
                ts,
              );
            }
            await tx.run(
              `UPDATE billing_subscriptions SET status='active', paystack_customer_code=COALESCE(?,paystack_customer_code), paystack_subscription_code=COALESCE(?,paystack_subscription_code), current_period_start=?, current_period_end=?, next_payment_date=?, updated_at=? WHERE id=?`,
              customerCode,
              subscriptionCode,
              ts,
              periodEnd,
              periodEnd,
              ts,
              sub!.id,
            );
            const paidPlan = subscriptionPlanId({ ...sub!, status: "active", amount_minor: amount, current_period_end: periodEnd }, ts);
            await tx.run(
              "UPDATE users SET plan = ?, updated_at = ? WHERE id = ?",
              paidPlan === "weekly" ? "weekly" : "monthly",
              ts,
              sub!.user_id,
            );
            await clearFreeExpiry(tx, sub!.user_id);
          });
          if (sub) {
            // The confirmed charge also finishes a mandate awaiting its first
            // payment. A cancelled mandate is never revived here.
            await getDb().run(
              `UPDATE billing_subscriptions
               SET mandate_status = 'active'
               WHERE id = ? AND payment_method = 'direct_debit'
                 AND (mandate_status IS NULL OR mandate_status IN ('requested','created'))`,
              sub.id,
            );
            if (reference) {
              await notify({
                userId: sub.user_id,
                eventKey: `billing-payment:${reference}`,
                category: "billing",
                title: "Payment confirmed",
                body: "Your Lintel plan is active. Your existing tournament was kept and no longer expires.",
                url: "/billing",
              });
            }
          }
        }
        break;
      }
      case "invoice.payment_failed": {
        const sub = await findSubscriptionByCustomerOrCode(customerCode, subscriptionCode, userIdHint);
        if (sub) {
          // A first charge that fails (for example a mandate that cannot be
          // debited) must not turn into a grace period: no payment was ever
          // made, so there is nothing to be past due on.
          const paidBefore =
            sub.status === "active" ||
            sub.status === "past_due" ||
            sub.status === "cancelled" ||
            Boolean(
              await getDb().get(
                "SELECT id FROM billing_payments WHERE subscription_id = ? AND status = 'success' LIMIT 1",
                sub.id,
              ),
            );
          if (!paidBefore) {
            log.warn("first recurring charge failed before any payment", { userId: sub.user_id });
            break;
          }
          const ts = now();
          const grace = ts + GRACE_DAYS * 86400000;
          await getDb().run(
            `UPDATE billing_subscriptions SET status='past_due', grace_until=?, updated_at=? WHERE id=?`,
            grace,
            ts,
            sub.id,
          );
          await notify({
            userId: sub.user_id,
            eventKey: `billing-event:${eventId}`,
            category: "billing",
            title: "Renewal payment failed",
            body: "A renewal payment did not go through. Open Billing to keep your plan active.",
            url: "/billing",
          });
        }
        break;
      }
      case "invoice.create":
      case "invoice.update": {
        // Acknowledge; no state change required beyond logging.
        log.info("invoice event", { event, subscriptionCode, customerCode });
        break;
      }
      case "subscription.not_renew": {
        const sub = await findSubscriptionByCustomerOrCode(customerCode, subscriptionCode, userIdHint);
        if (sub) {
          const ts = now();
          await getDb().run(
            `UPDATE billing_subscriptions SET status='cancelled', cancel_at_period_end=1, canceled_at=COALESCE(canceled_at,?), updated_at=? WHERE id=?`,
            ts,
            ts,
            sub.id,
          );
          await notify({
            userId: sub.user_id,
            eventKey: `billing-event:${eventId}`,
            category: "billing",
            title: "Subscription cancellation scheduled",
            body: "Your plan stays active until the end of the paid period. Open Billing for details.",
            url: "/billing",
          });
        }
        break;
      }
      case "subscription.disable": {
        const sub = await findSubscriptionByCustomerOrCode(customerCode, subscriptionCode, userIdHint);
        if (sub) {
          const ts = now();
          const expired = sub.current_period_end !== null && ts > sub.current_period_end;
          await getDb().run(
            `UPDATE billing_subscriptions
             SET status=?, canceled_at=COALESCE(canceled_at,?),
                 mandate_status = CASE WHEN payment_method = 'direct_debit' THEN 'inactive' ELSE mandate_status END,
                 updated_at=?
             WHERE id=?`,
            expired ? "expired" : "cancelled",
            ts,
            ts,
            sub.id,
          );
        }
        break;
      }
      default: {
        log.info("unhandled paystack event", { event });
      }
    }
  } catch (err) {
    // Remove the idempotency marker so the provider retry is processed instead
    // of being dropped as a duplicate.
    await getDb()
      .run("DELETE FROM billing_webhook_events WHERE id = ?", eventId)
      .catch(() => undefined);
    log.error("webhook processing failed", { event, message: err instanceof Error ? err.message : String(err) });
    throw err;
  }
}

// Normalize subscription status based on time (grace/expiry) without DB writes.
export function normalizeStatus(sub: SubscriptionRow | null): SubscriptionRow | null {
  if (!sub) return null;
  const ts = Date.now();
  if (sub.status === "past_due" && sub.grace_until !== null && ts > sub.grace_until) {
    return { ...sub, status: "expired" };
  }
  if (sub.status === "cancelled" && sub.current_period_end !== null && ts > sub.current_period_end) {
    return { ...sub, status: "expired" };
  }
  if (sub.status === "active" && sub.current_period_end !== null && ts > sub.current_period_end) {
    return { ...sub, status: "expired" };
  }
  return sub;
}

export async function getBillingSnapshot(userId: string) {
  let subRaw = await getSubscription(userId);
  // An active mandate whose plan attach failed (for example a bank that is
  // still settling) is retried when the page loads. This call is guarded and
  // never grants access; only a confirmed payment does.
  if (
    subRaw &&
    subRaw.payment_method === "direct_debit" &&
    subRaw.mandate_status === "active" &&
    !subRaw.paystack_subscription_code
  ) {
    try {
      subRaw = await attachMandateSubscription(subRaw);
    } catch {
      // Reported already; the status request must still answer.
    }
  }
  const sub = normalizeStatus(subRaw);
  if (sub && sub.status !== subRaw?.status) {
    // Persist expiry lazily.
    await getDb().run("UPDATE billing_subscriptions SET status = ?, updated_at = ? WHERE id = ?", sub.status, now(), sub.id).catch(() => undefined);
  }
  if (!isPaidSubscription(sub)) await mirrorUserPlan(userId, "free");
  else await mirrorUserPlan(userId, subscriptionPlanId(sub) === "weekly" ? "weekly" : "monthly");
  const payments = await listPayments(userId);
  return { subscription: sub, payments };
}

export function toSubscriptionDto(sub: SubscriptionRow | null) {
  if (!sub) return null;
  return {
    id: sub.id,
    status: sub.status,
    currency: sub.currency,
    amountMinor: sub.amount_minor,
    amount: sub.amount_minor,
    currentPeriodStart: sub.current_period_start,
    currentPeriodEnd: sub.current_period_end,
    nextPaymentDate: sub.next_payment_date,
    nextRenewalDate: sub.next_payment_date ?? sub.current_period_end,
    cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
    canceledAt: sub.canceled_at,
    graceUntil: sub.grace_until,
    paymentMethod: sub.payment_method,
    mandateStatus: sub.mandate_status,
    mandateBank: sub.mandate_bank,
    mandateLast4: sub.mandate_last4,
    paystackSubscriptionCode: sub.paystack_subscription_code,
    paystackCustomerCode: sub.paystack_customer_code,
    source: sub.source ?? "paid",
    planId: subscriptionPlanId(sub),
    planName: entitlementsForSubscription(sub).planName,
    planInterval: subscriptionPlanId(sub) === "weekly" ? "weekly" : subscriptionPlanId(sub) === "free" ? "free" : "monthly",
    checkoutReference: sub.checkout_reference,
    checkoutUrl: sub.status === "pending" ? (sub.checkout_authorization_url ?? null) : null,
    checkoutExpiresAt: sub.status === "pending" ? (sub.checkout_expires_at ?? null) : null,
    checkoutStatus: sub.checkout_status ?? null,
    checkoutExpired:
      sub.status === "pending" &&
      (sub.checkout_status === "failed" ||
        sub.checkout_status === "cancelled" ||
        (sub.checkout_expires_at !== null && Number(sub.checkout_expires_at) <= Date.now()) ||
        !sub.checkout_authorization_url),
  };
}
export function verifyPaystackSignature(raw: string, header: string, secret: string): boolean {
  if (!secret || !header) return false;
  let t: number | null = null;
  const sigs: string[] = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i === -1) continue;
    const key = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (key === "t" && /^\d+$/.test(value)) t = Number(value);
    if (key === "v1") {
      const j = value.indexOf(":");
      if (j !== -1) sigs.push(value.slice(j + 1));
      else sigs.push(value);
    }
  }
  if (t === null || sigs.length === 0) return false;
  if (Math.abs(Date.now() / 1000 - t) > 300) return false;
  const expected = crypto.createHmac("sha512", secret).update(`${t}.${raw}`).digest();
  for (const sig of sigs) {
    if (!/^[0-9a-f]{128}$/i.test(sig)) continue;
    try {
      if (crypto.timingSafeEqual(expected, Buffer.from(sig, "hex"))) return true;
    } catch {
      /* ignore */
    }
  }
  return false;
}

export function verifyLegacySignature(raw: string, header: string, secret: string): boolean {
  if (!secret || !header) return false;
  const expected = crypto.createHmac("sha512", secret).update(raw).digest("hex");
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(header.trim()));
  } catch {
    return false;
  }
}
