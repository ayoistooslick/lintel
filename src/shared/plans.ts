export interface PlanDefinition {
  id: string;
  name: string;
  currency: string;
  amountMinor: number;
  interval: "free" | "weekly" | "monthly";
  intervalDays: number;
  priceLabel: string;
  tagline: string;
  features: string[];
  limits: {
    maxLivingTournaments: number | null;
    tournamentLifetimeHours: number | null;
  };
  recommended?: boolean;
}

export const LINTEL_PLANS: PlanDefinition[] = [
  {
    id: "free",
    name: "Free",
    currency: "NGN",
    amountMinor: 0,
    interval: "free",
    intervalDays: 0,
    priceLabel: "₦0",
    tagline: "Try Lintel with one tournament.",
    features: [
      "One living tournament at a time.",
      "Each tournament lives for 48 hours from creation.",
      "After 48 hours the tournament is deleted automatically, including its data.",
      "Full tournament tools while the tournament is alive.",
    ],
    limits: { maxLivingTournaments: 1, tournamentLifetimeHours: 48 },
  },
  {
    id: "weekly",
    name: "Weekly",
    currency: "NGN",
    amountMinor: 500000,
    interval: "weekly",
    intervalDays: 7,
    priceLabel: "₦5,000 / 7 days",
    tagline: "Full Lintel, billed weekly.",
    features: [
      "Full Lintel functionality.",
      "Unlimited tournament creation and management.",
      "Seven-day recurring billing.",
      "Clear renewal and cancellation information.",
    ],
    limits: { maxLivingTournaments: null, tournamentLifetimeHours: null },
  },
  {
    id: "monthly",
    name: "Monthly",
    currency: "NGN",
    amountMinor: 1500000,
    interval: "monthly",
    intervalDays: 30,
    priceLabel: "₦15,000 / month",
    tagline: "Best value for regular use.",
    features: [
      "Full Lintel functionality.",
      "Unlimited tournament creation and management.",
      "Monthly recurring billing.",
      "Better value than weekly.",
    ],
    limits: { maxLivingTournaments: null, tournamentLifetimeHours: null },
    recommended: true,
  },
];

export function getPlanDefinition(id: string): PlanDefinition | undefined {
  return LINTEL_PLANS.find((p) => p.id === id);
}