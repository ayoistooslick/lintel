/**
 * Tournament preference metadata and value validation.
 *
 * This module is the single source of truth for how a Tabbycat tournament
 * setting is interpreted and validated. It is imported by the server (before a
 * change is ever applied to an instance) and by the browser (for instant
 * feedback), so the two can never disagree about whether a value is acceptable.
 *
 * The vocabulary mirrors Tabbycat's `dynamic_preferences` types, and the
 * cross-field rules below mirror `TournamentPreferenceForm.clean()` in
 * `tabbycat/options/forms.py` for the installed version (v2.12.1). The
 * authoritative check still runs inside the instance against the real
 * preference registry and Django form fields.
 */

export type PreferenceType =
  | "boolean"
  | "integer"
  | "decimal"
  | "float"
  | "string"
  | "long_string"
  | "choice"
  | "multiple_choice"
  | "unsupported";

export interface PreferenceChoice {
  value: string;
  label: string;
}

export interface PreferenceMeta {
  /** Full key used by Tabbycat, e.g. `scoring__score_min`. */
  key: string;
  section: string;
  sectionLabel: string;
  /** Preference name without its section, e.g. `score_min`. */
  name: string;
  /** Human-readable label from Tabbycat, e.g. "Minimum speaker score". */
  label: string;
  /** Explanation from Tabbycat, already plain English. */
  help: string;
  type: PreferenceType;
  choices: PreferenceChoice[] | null;
  /** How many options a list-valued setting accepts, when Tabbycat caps it. */
  limit: number | null;
  defaultValue: unknown;
  value: unknown;
  /** False for settings Lintel will not write (unsupported types). */
  editable: boolean;
}

export interface TournamentSummary {
  slug: string;
  name: string;
  shortName: string;
  active: boolean;
}

export interface PreferenceSection {
  name: string;
  label: string;
  preferences: PreferenceMeta[];
}

export interface TournamentConfig {
  tournament: TournamentSummary;
  sections: PreferenceSection[];
  /** Flat list, same entries as the sections above. */
  preferences: PreferenceMeta[];
  readAt: number;
  tabbycatVersion: string;
}

export interface NormalizedChange {
  key: string;
  /** Value in the shape the instance stores (bool/number/string/string[]). */
  value: boolean | number | string | string[];
}

export interface PreferenceIssue {
  field?: string;
  message: string;
  severity: "error" | "warning";
}

const TYPE_LABEL: Record<PreferenceType, string> = {
  boolean: "a yes/no setting",
  integer: "a whole number",
  decimal: "a number",
  float: "a number",
  string: "text",
  long_string: "text",
  choice: "one of the listed options",
  multiple_choice: "a list of the listed options",
  unsupported: "a setting Lintel cannot change",
};

export function preferenceTypeLabel(type: PreferenceType): string {
  return TYPE_LABEL[type] ?? "a value";
}

export function chooseableValues(meta: PreferenceMeta): string[] {
  return (meta.choices ?? []).map((c) => c.value);
}

/** Render a stored value as the text shown in a form control. */
export function formatPreferenceValue(meta: PreferenceMeta, value: unknown): string {
  if (value === null || value === undefined) return "";
  if (meta.type === "boolean") return value ? "true" : "false";
  if (meta.type === "multiple_choice") {
    return Array.isArray(value) ? value.map((v) => String(v)).join(", ") : String(value);
  }
  return String(value);
}

function truthy(raw: string): boolean | null {
  const v = raw.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(v)) return true;
  if (["false", "0", "no", "off"].includes(v)) return false;
  return null;
}

/**
 * Turn raw form input into the value shape the instance stores.
 *
 * Returns an error message already phrased for a non-technical organiser when
 * the input cannot be interpreted. Checks that depend only on metadata live
 * here so the browser and the server always agree.
 */
export function coercePreferenceValue(
  meta: PreferenceMeta,
  raw: unknown,
): { ok: true; value: NormalizedChange["value"] } | { ok: false; message: string } {
  if (!meta.editable) {
    return { ok: false, message: `"${meta.label}" cannot be changed from Lintel.` };
  }

  const asString =
    typeof raw === "string" ? raw.trim() : raw === null || raw === undefined ? "" : String(raw);

  switch (meta.type) {
    case "boolean": {
      if (typeof raw === "boolean") return { ok: true, value: raw };
      if (asString === "") return { ok: false, message: "Choose Yes or No." };
      const parsed = truthy(asString);
      if (parsed === null) return { ok: false, message: `Choose Yes or No, not "${asString}".` };
      return { ok: true, value: parsed };
    }
    case "integer": {
      if (asString === "") return { ok: false, message: "Enter a whole number." };
      if (!/^[+-]?\d+$/.test(asString)) {
        return { ok: false, message: `Enter a whole number with no decimal point, not "${asString}".` };
      }
      const n = Number(asString);
      if (!Number.isSafeInteger(n)) return { ok: false, message: `"${asString}" is too large to use here.` };
      return { ok: true, value: n };
    }
    case "decimal":
    case "float": {
      if (asString === "") return { ok: false, message: "Enter a number." };
      if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(asString)) {
        return { ok: false, message: `Enter a number like 4 or 4.5, not "${asString}".` };
      }
      const n = Number(asString);
      if (!Number.isFinite(n)) return { ok: false, message: `"${asString}" is not a usable number.` };
      // Decimals travel as text so no precision is lost on the way in.
      return { ok: true, value: meta.type === "decimal" ? asString : n };
    }
    case "string":
    case "long_string": {
      if (typeof raw === "number" || typeof raw === "boolean") return { ok: true, value: String(raw) };
      return { ok: true, value: asString };
    }
    case "choice": {
      const allowed = chooseableValues(meta);
      if (allowed.includes(asString)) return { ok: true, value: asString };
      if (asString === "") {
        return { ok: false, message: `Choose one of: ${optionList(meta)}.` };
      }
      return { ok: false, message: `"${asString}" is not an allowed option. Choose one of: ${optionList(meta)}.` };
    }
    case "multiple_choice": {
      const allowed = chooseableValues(meta);
      const list = Array.isArray(raw)
        ? (raw as unknown[]).map((v) => String(v).trim()).filter((v) => v !== "")
        : asString === ""
          ? []
          : asString.split(",").map((v) => v.trim()).filter((v) => v !== "");
      const invalid = list.filter((v) => !allowed.includes(v));
      if (invalid.length > 0) {
        return {
          ok: false,
          message: `${invalid.join(", ")} ${invalid.length === 1 ? "is" : "are"} not allowed here. Choose from: ${optionList(meta)}.`,
        };
      }
      const unique = Array.from(new Set(list));
      if (unique.length === 0) return { ok: false, message: "Choose at least one option." };
      if (meta.limit !== null && unique.length > meta.limit) {
        return { ok: false, message: `Choose at most ${meta.limit} options (you selected ${unique.length}).` };
      }
      return { ok: true, value: unique };
    }
    default:
      return { ok: false, message: `"${meta.label}" cannot be changed from Lintel.` };
  }
}

function optionList(meta: PreferenceMeta): string {
  const choices = meta.choices ?? [];
  if (choices.length === 0) return "the listed options";
  return choices.map((c) => c.label).join(", ");
}

/**
 * Validate a set of changes against the preference metadata.
 *
 * A key may appear more than once; the last entry wins, matching what the user
 * sees in the form.
 */
export function validatePreferenceChanges(
  metas: PreferenceMeta[],
  changes: { key: string; value: unknown }[],
): { ok: boolean; issues: PreferenceIssue[]; normalized: NormalizedChange[] } {
  const byKey = new Map(metas.map((m) => [m.key, m]));
  const issues: PreferenceIssue[] = [];
  const normalized: NormalizedChange[] = [];
  const seen = new Set<string>();

  const ordered = [...changes].reverse();
  for (const change of ordered) {
    const key = typeof change.key === "string" ? change.key.trim() : "";
    if (key === "") {
      issues.push({ field: change.key, severity: "error", message: "Every change needs a setting name." });
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);

    const meta = byKey.get(key);
    if (!meta) {
      issues.push({
        field: key,
        severity: "error",
        message: `"${key}" is not a setting in this tournament's Tabbycat version. Reload the current settings and try again.`,
      });
      continue;
    }
    const result = coercePreferenceValue(meta, change.value);
    if (!result.ok) {
      issues.push({ field: key, severity: "error", message: `${meta.label}: ${result.message}` });
      continue;
    }
    normalized.push({ key, value: result.value });
  }

  const order = new Map(metas.map((m, i) => [m.key, i]));
  normalized.sort((a, b) => (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0));
  issues.sort((a, b) => (order.get(a.field ?? "") ?? 0) - (order.get(b.field ?? "") ?? 0));

  return { ok: !issues.some((i) => i.severity === "error"), issues, normalized };
}

// ---------------------------------------------------------------------------
// Relationships between settings
// ---------------------------------------------------------------------------

export interface RelationshipInput {
  /** Current values keyed by preference key (from the instance). */
  values: Record<string, unknown>;
  /** Changes that are about to be applied. */
  changes: NormalizedChange[];
}

interface RuleValues {
  has(key: string): boolean;
  raw(key: string): unknown;
  num(key: string): number | null;
  bool(key: string): boolean;
  text(key: string): string;
}

interface RelationshipRule {
  keys: string[];
  /** The key to attach the error to when several keys are involved. */
  primary: string;
  check: (v: RuleValues) => string | null;
}

/**
 * Rules Tabbycat itself enforces when a tournament's settings are saved.
 * Each message says what is wrong and what to do about it.
 */
const RULES: RelationshipRule[] = [
  {
    keys: ["scoring__score_min", "scoring__score_max"],
    primary: "scoring__score_min",
    check: (v) => {
      const min = v.num("scoring__score_min");
      const max = v.num("scoring__score_max");
      if (min === null || max === null || min <= max) return null;
      return "The minimum speaker score must not be higher than the maximum speaker score.";
    },
  },
  {
    keys: ["scoring__reply_score_min", "scoring__reply_score_max"],
    primary: "scoring__reply_score_min",
    check: (v) => {
      const min = v.num("scoring__reply_score_min");
      const max = v.num("scoring__reply_score_max");
      if (min === null || max === null || min <= max) return null;
      return "The minimum reply score must not be higher than the maximum reply score.";
    },
  },
  {
    keys: ["draw_rules__draw_side_allocations", "draw_rules__draw_odd_bracket"],
    primary: "draw_rules__draw_odd_bracket",
    check: (v) => {
      const allocations = v.text("draw_rules__draw_side_allocations");
      const bracket = v.text("draw_rules__draw_odd_bracket");
      if (allocations === "preallocated") return null;
      if (!["intermediate1", "intermediate2"].includes(bracket)) return null;
      return "Intermediate pull-ups 1 and 2 need side allocations set to \"Pre-allocated\", with sides set for every team in Tabbycat first.";
    },
  },
  {
    keys: ["draw_rules__draw_avoid_conflicts", "draw_rules__draw_odd_bracket"],
    primary: "draw_rules__draw_odd_bracket",
    check: (v) => {
      const conflicts = v.text("draw_rules__draw_avoid_conflicts");
      const bracket = v.text("draw_rules__draw_odd_bracket");
      if (conflicts === "graph_one") return null;
      if (!["pullup_lowest_ds_rank", "pullup_lowest_ds_rank_npulls"].includes(bracket)) return null;
      return "Draw-strength pull-ups need \"Minimum cost matching (including pull-ups)\" as the conflict avoidance method.";
    },
  },
  {
    keys: ["draw_rules__draw_avoid_conflicts", "draw_rules__draw_odd_bracket"],
    primary: "draw_rules__draw_odd_bracket",
    check: (v) => {
      const conflicts = v.text("draw_rules__draw_avoid_conflicts");
      const bracket = v.text("draw_rules__draw_odd_bracket");
      if (conflicts === "one_up_one_down") return null;
      if (!bracket.includes("intermediate")) return null;
      return "Intermediate-type pull-ups need \"One-up-one-down\" as the conflict avoidance method.";
    },
  },
  {
    keys: ["debate_rules__teams_in_debate", "debate_rules__ballots_per_debate_prelim", "debate_rules__ballots_per_debate_elim"],
    primary: "debate_rules__teams_in_debate",
    check: (v) => {
      if (v.num("debate_rules__teams_in_debate") !== 4) return null;
      const prelim = v.text("debate_rules__ballots_per_debate_prelim");
      const elim = v.text("debate_rules__ballots_per_debate_elim");
      if (prelim !== "per-adj" && elim !== "per-adj") return null;
      return "Four-team debates require consensus ballots: set both ballot settings to \"One ballot per debate\".";
    },
  },
  {
    keys: ["feedback__adj_min_score", "feedback__adj_max_score"],
    primary: "feedback__adj_min_score",
    check: (v) => {
      const min = v.num("feedback__adj_min_score");
      const max = v.num("feedback__adj_max_score");
      if (min === null || max === null || min <= max) return null;
      return "The minimum adjudicator score must not be higher than the maximum adjudicator score.";
    },
  },
  {
    keys: ["feedback__adj_score_step"],
    primary: "feedback__adj_score_step",
    check: (v) => {
      const step = v.num("feedback__adj_score_step");
      if (step === null || step > 0) return null;
      return "The adjudicator score step must be greater than 0.";
    },
  },
  {
    keys: ["feedback__adj_score_step", "feedback__adj_max_score"],
    primary: "feedback__adj_score_step",
    check: (v) => {
      const step = v.num("feedback__adj_score_step");
      const max = v.num("feedback__adj_max_score");
      if (step === null || max === null || step <= max) return null;
      return "The adjudicator score step cannot be larger than the maximum adjudicator score.";
    },
  },
  {
    keys: ["data_entry__public_use_password", "data_entry__public_password"],
    primary: "data_entry__public_password",
    check: (v) => {
      if (!v.bool("data_entry__public_use_password")) return null;
      if (v.text("data_entry__public_password") !== "") return null;
      return "Enter the password people should use, or turn the public submission password off.";
    },
  },
  {
    keys: ["ui_options__team_code_names", "ui_options__show_team_institutions"],
    primary: "ui_options__show_team_institutions",
    check: (v) => {
      const codeNames = v.text("ui_options__team_code_names");
      if (["off", "all-tooltips"].includes(codeNames)) return null;
      if (!v.bool("ui_options__show_team_institutions")) return null;
      return "Showing team institutions alongside code names would reveal which team is which. Turn off \"Show team institutions\", or set code names back to \"Off\".";
    },
  },
];

function ruleValues(effective: Map<string, unknown>): RuleValues {
  return {
    has: (key) => effective.has(key),
    raw: (key) => effective.get(key),
    num: (key) => {
      if (!effective.has(key)) return null;
      const value = effective.get(key);
      if (typeof value === "number") return Number.isFinite(value) ? value : null;
      if (typeof value === "string" && value.trim() !== "") {
        const n = Number(value);
        return Number.isFinite(n) ? n : null;
      }
      return null;
    },
    bool: (key) => {
      const value = effective.get(key);
      if (typeof value === "boolean") return value;
      if (typeof value === "string") return truthy(value) === true;
      return Boolean(value);
    },
    text: (key) => {
      const value = effective.get(key);
      return value === null || value === undefined ? "" : String(value);
    },
  };
}

/**
 * Check rules that involve more than one setting (score ranges, draw-method
 * combinations, feedback scales). Tabbycat rejects these too, but only after a
 * save is attempted; catching them here means the user is told before anything
 * is written.
 */
export function validatePreferenceRelationships(
  changes: NormalizedChange[],
  currentValues: Record<string, unknown>,
): PreferenceIssue[] {
  const effective = new Map<string, unknown>(Object.entries(currentValues));
  for (const change of changes) effective.set(change.key, change.value);
  const changed = new Set(changes.map((c) => c.key));
  const values = ruleValues(effective);
  const issues: PreferenceIssue[] = [];

  for (const rule of RULES) {
    if (!rule.keys.every((key) => values.has(key))) continue;
    const message = rule.check(values);
    if (!message) continue;
    const targets = rule.keys.filter((key) => changed.has(key));
    const fields = targets.length > 0 ? targets : [rule.primary];
    for (const field of fields) {
      issues.push({ field, severity: "error", message });
    }
  }
  return issues;
}

/**
 * Validate a tournament name the way Tabbycat stores it.
 *
 * Tabbycat v2.12.1 creates a tournament through `manage.py importtournament`,
 * which writes both the display name and a derived short name. The short-name
 * column holds 25 characters. Lintel keeps the display name inside the same
 * 25-character limit, so a name can never produce a short name that Postgres
 * rejects while the deployment is half finished.
 */
export function validateTournamentName(
  name: string,
  field: "name" | "shortName" = "name",
): { ok: true; value: string } | { ok: false; message: string } {
  const value = name.trim();
  const limit = 25;
  const label = field === "name" ? "Tournament name" : "Short name";
  if (field === "name" && value === "") {
    return { ok: false, message: "Enter a tournament name." };
  }
  if (value.length > limit) {
    return { ok: false, message: `${label} must be ${limit} characters or fewer (currently ${value.length}).` };
  }
  return { ok: true, value };
}

/**
 * Pick a short name that Tabbycat's 25-character column can always store.
 *
 * New tournaments use their own name. Rows created before the length limit
 * may still have a longer name, and their slug can be up to 50 characters, so
 * fall back to a trimmed slug instead of sending a value the database rejects.
 */
export function tabbycatShortName(name: string, slug: string): string {
  const trimmedName = name.trim();
  if (trimmedName.length > 0 && trimmedName.length <= 25) return trimmedName;
  const base = slug.trim() || trimmedName;
  return base.slice(0, 25).replace(/[-\s]+$/, "");
}

/** Look up the current value of a preference inside a loaded configuration. */
export function preferenceValueMap(config: TournamentConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const meta of config.preferences) out[meta.key] = meta.value;
  return out;
}

/**
 * Only allow redirect targets that stay on this site, so a crafted
 * `?returnTo=` link cannot send a signed-in user to another domain.
 */
export function safeReturnPath(candidate: string | null | undefined, fallback = "/"): string {
  if (!candidate) return fallback;
  const trimmed = candidate.trim();
  if (trimmed === "" || trimmed.includes("\\") || trimmed.includes("\u0000")) return fallback;
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return fallback;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return fallback;
  return trimmed;
}
