/**
 * One feature-access model for Lintel.
 *
 * Every operation that needs an active subscription names one of these ids.
 * The server enforces the rule with the id, so the browser and the server can
 * never describe the same restriction in two different ways.
 */

export type PaidFeatureId =
  | "tournament.create"
  | "tournament.settings"
  | "tournament.operate"
  | "tournament.delete"
  | "tournament.signin"
  | "tournament.setup"
  | "tournament.content"
  | "maintenance.backup"
  | "maintenance.restore"
  | "maintenance.update";

export interface PaidFeature {
  id: PaidFeatureId;
  /** Short name of the action, used in sentences. */
  label: string;
  /** What the action does, in one line. */
  summary: string;
}

export const PAID_FEATURES: Record<PaidFeatureId, PaidFeature> = {
  "tournament.create": {
    id: "tournament.create",
    label: "create a tournament",
    summary: "Start a new Tabbycat site with its own address and data.",
  },
  "tournament.settings": {
    id: "tournament.settings",
    label: "change tournament settings",
    summary: "Rename the tournament or change who can view it.",
  },
  "tournament.operate": {
    id: "tournament.operate",
    label: "start, stop or rebuild a tournament",
    summary: "Run the tournament site and apply code or version changes.",
  },
  "tournament.delete": {
    id: "tournament.delete",
    label: "delete a tournament",
    summary: "Remove a tournament and its data for good.",
  },
  "tournament.signin": {
    id: "tournament.signin",
    label: "open Tabbycat as organiser",
    summary: "Sign in to the tournament's own admin area from Lintel.",
  },
  "tournament.setup": {
    id: "tournament.setup",
    label: "set up tournament data",
    summary: "Check settings and import teams, rooms and adjudicators from files.",
  },
  "tournament.content": {
    id: "tournament.content",
    label: "edit rounds, motions, teams and draws",
    summary: "Change the tournament's content and publish draws and results.",
  },
  "maintenance.backup": {
    id: "maintenance.backup",
    label: "create a backup",
    summary: "Save a tested copy of the tournament's database.",
  },
  "maintenance.restore": {
    id: "maintenance.restore",
    label: "restore a backup",
    summary: "Put a saved copy of the tournament's data back.",
  },
  "maintenance.update": {
    id: "maintenance.update",
    label: "update Tabbycat",
    summary: "Move the tournament to a newer Tabbycat version.",
  },
};

/**
 * Free accounts keep every tournament tool for their one living tournament.
 * Only the maintenance tools need a paid plan.
 */
export function featureRequiresPaidPlan(feature: PaidFeatureId): boolean {
  return feature.startsWith("maintenance.");
}

/** What an active Lintel subscription unlocks, in the order the paywall shows. */
export const SUBSCRIPTION_BENEFITS: string[] = [
  "Host and run real Tabbycat tournaments",
  "Change settings and import people, rooms and adjudicators",
  "Edit rounds, motions, draws and results",
  "Keep tested backups, health checks and safe updates",
];

/** The one paid plan Lintel sells. */
export const LINTEL_PLAN = {
  currency: "NGN" as const,
  amountMinor: 1500000,
  interval: "monthly" as const,
  label: "₦15,000",
};

/** "₦15,000 per month, paid by card" — the sentence the paywall shows. */
export const PLAN_PRICE_SENTENCE = `${LINTEL_PLAN.label} per month, paid by card.`;

export interface GateReason {
  /** One line that names the restriction. */
  headline: string;
  /** What the person can do next. */
  action: string;
}

/**
 * Explain the current subscription state in the paywall.
 *
 * `active` says whether the backend would allow the operation right now, so a
 * cancelled subscription inside its paid period reads as still usable.
 */
export function subscriptionGateReason(
  state: string | null | undefined,
  opts: {
    active?: boolean;
    graceUntil?: number | null;
    currentPeriodEnd?: number | null;
    graceDays?: number;
  } = {},
): GateReason {
  const active = opts.active ?? state === "active";
  const after = (ts: number | null | undefined): string =>
    ts ? ` Access continues until ${new Date(ts).toLocaleDateString()}.` : "";

  if (state === "pending") {
    return {
      headline: "Your payment is still being confirmed.",
      action:
        "Paystack usually answers in a few seconds. Check the status again, or open Billing if nothing changes.",
    };
  }
  if (state === "past_due") {
    return {
      headline: "The last renewal payment did not go through.",
      action: active
        ? `You are inside the ${opts.graceDays ?? 3}-day grace period, so paid actions still work.${after(opts.graceUntil)} Update the card in Billing to keep access.`
        : "The grace period has ended. Update the card in Billing to restore access.",
    };
  }
  if (state === "cancelled") {
    return {
      headline: active
        ? "Your subscription is cancelled but still paid."
        : "Your subscription has ended.",
      action: active
        ? `Paid actions keep working until the paid period ends.${after(opts.currentPeriodEnd)} Subscribe again to continue after that.`
        : "Subscribe again to keep hosting and editing tournaments.",
    };
  }
  if (state === "expired") {
    return {
      headline: "Your subscription has ended.",
      action:
        "Subscribe again to host and edit tournaments. Your account, billing, exports and public tournament pages stay available.",
    };
  }
  return {
    headline: "You do not have an active subscription.",
    action:
      "Lintel needs an active subscription to host and edit tournaments. Your account, billing, exports and public tournament pages stay available without one.",
  };
}
