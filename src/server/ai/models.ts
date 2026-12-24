/**
 * Coarena model selection.
 *
 * Lintel's Coarena account has a small set of free models. Paid models must
 * never be used, even when someone sets one through the environment or the
 * provider returns one unexpectedly. Everything else stays configurable.
 */

export const COARENA_FREE_MODELS = [
  "gpt-6-2-sol",
  "gpt-6-1-sol",
  "gpt-6-1-terra",
  "gpt-6-luna",
] as const;

export type CoarenaFreeModel = (typeof COARENA_FREE_MODELS)[number];

export const DEFAULT_AI_MODEL: CoarenaFreeModel = "gpt-6-2-sol";

/** Ordered fallback chain for the default primary model. */
export const DEFAULT_AI_FALLBACK_MODELS: CoarenaFreeModel[] = [
  "gpt-6-1-sol",
  "gpt-6-1-terra",
  "gpt-6-luna",
];

export interface ResolvedAiModels {
  primary: string;
  fallbacks: string[];
  /** The exact order the assistant tries models. Never includes paid Coarena models. */
  candidates: string[];
  /** Configured values that were refused, kept for logging and the status page. */
  ignored: string[];
  warnings: string[];
}

export function isCoarenaBaseUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "coarena.ai" || host.endsWith(".coarena.ai");
  } catch {
    return false;
  }
}

/**
 * Map common aliases (for example "openai/gpt-6-2-sol" or "gpt-6.2-sol") to
 * a free model id. Returns null for anything paid or unknown.
 */
export function freeModelId(value: string): CoarenaFreeModel | null {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/^[a-z0-9._-]+\//, "")
    .replace(/\./g, "-");
  return (COARENA_FREE_MODELS as readonly string[]).includes(cleaned)
    ? (cleaned as CoarenaFreeModel)
    : null;
}

function parseList(value: string | string[] | undefined): string[] {
  const raw = Array.isArray(value) ? value.join(",") : (value ?? "");
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function resolveAiModels(input: {
  baseUrl: string;
  primary?: string;
  fallbacks?: string | string[];
}): ResolvedAiModels {
  const warnings: string[] = [];
  const ignored: string[] = [];
  const requestedPrimary = (input.primary ?? "").trim();
  const requestedFallbacks = parseList(input.fallbacks);

  if (!isCoarenaBaseUrl(input.baseUrl)) {
    const primary = requestedPrimary || DEFAULT_AI_MODEL;
    const fallbacks = [...new Set(requestedFallbacks)].filter((model) => model !== primary);
    return {
      primary,
      fallbacks,
      candidates: [primary, ...fallbacks],
      ignored,
      warnings,
    };
  }

  let primary: string;
  if (!requestedPrimary) {
    primary = DEFAULT_AI_MODEL;
  } else {
    const free = freeModelId(requestedPrimary);
    if (free) {
      primary = free;
    } else {
      ignored.push(requestedPrimary);
      warnings.push(
        `Ignored LINTEL_AI_MODEL=${requestedPrimary}: it is not one of Coarena's free models (${COARENA_FREE_MODELS.join(", ")}). Using ${DEFAULT_AI_MODEL}.`,
      );
      primary = DEFAULT_AI_MODEL;
    }
  }

  const hasExplicitFallbacks = requestedFallbacks.length > 0;
  let fallbacks: string[] = [];
  for (const value of requestedFallbacks) {
    const free = freeModelId(value);
    if (!free) {
      ignored.push(value);
      warnings.push(
        `Ignored fallback model ${value}: it is not one of Coarena's free models (${COARENA_FREE_MODELS.join(", ")}).`,
      );
      continue;
    }
    if (free === primary || fallbacks.includes(free)) continue;
    fallbacks.push(free);
  }
  if (!hasExplicitFallbacks || fallbacks.length === 0) {
    for (const value of COARENA_FREE_MODELS) {
      if (value === primary || fallbacks.includes(value)) continue;
      fallbacks.push(value);
    }
  }

  return {
    primary,
    fallbacks,
    candidates: [primary, ...fallbacks],
    ignored,
    warnings,
  };
}
