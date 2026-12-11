import { describe, expect, test } from "bun:test";
import {
  coercePreferenceValue,
  formatPreferenceValue,
  preferenceValueMap,
  safeReturnPath,
  validatePreferenceChanges,
  validatePreferenceRelationships,
  tabbycatShortName,
  validateTournamentName,
  type PreferenceMeta,
  type PreferenceType,
  type TournamentConfig,
} from "../../src/shared/preferences";

function meta(input: {
  key: string;
  type: PreferenceType;
  label?: string;
  choices?: { value: string; label: string }[] | null;
  limit?: number | null;
  value?: unknown;
  editable?: boolean;
}): PreferenceMeta {
  const [section, name] = input.key.split("__");
  return {
    key: input.key,
    section: section ?? "",
    sectionLabel: "Test",
    name: name ?? input.key,
    label: input.label ?? name ?? input.key,
    help: "",
    type: input.type,
    choices: input.choices ?? null,
    limit: input.limit ?? null,
    defaultValue: null,
    value: input.value ?? null,
    editable: input.editable ?? true,
  };
}

const bool = (key: string, value: boolean) => meta({ key, type: "boolean", value });
const int = (key: string, value: number) => meta({ key, type: "integer", value });
const dec = (key: string, value: string) => meta({ key, type: "decimal", value });
const choice = (key: string, value: string, choices: string[]) =>
  meta({
    key,
    type: "choice",
    value,
    choices: choices.map((c) => ({ value: c, label: c })),
  });

describe("preference value coercion", () => {
  test("booleans accept the forms a person actually types", async () => {
    const m = bool("scoring__score_min", true);
    expect(coercePreferenceValue(m, true)).toEqual({ ok: true, value: true });
    for (const yes of ["true", "1", "yes", "on", " Yes "]) {
      expect(coercePreferenceValue(m, yes)).toEqual({ ok: true, value: true });
    }
    for (const no of ["false", "0", "no", "off"]) {
      expect(coercePreferenceValue(m, no)).toEqual({ ok: true, value: false });
    }
    // Nonsense is rejected with an instruction, not silently coerced to false.
    const bad = coercePreferenceValue(m, "maybe");
    expect(bad.ok).toBe(false);
    expect(bad.ok === false && bad.message).toContain("Yes or No");
  });

  test("integers reject decimal points and pointless text", async () => {
    const m = int("debate_rules__teams_in_debate", 4);
    expect(coercePreferenceValue(m, "4")).toEqual({ ok: true, value: 4 });
    expect(coercePreferenceValue(m, -2)).toEqual({ ok: true, value: -2 });
    const fraction = coercePreferenceValue(m, "4.5");
    expect(fraction.ok).toBe(false);
    const words = coercePreferenceValue(m, "four");
    expect(words.ok).toBe(false);
  });

  test("decimals keep the exact text so precision is not lost", async () => {
    const m = dec("scoring__score_step", "0.5");
    expect(coercePreferenceValue(m, "4.10")).toEqual({ ok: true, value: "4.10" });
    expect(coercePreferenceValue(m, "0.25")).toEqual({ ok: true, value: "0.25" });
    expect(coercePreferenceValue(m, "1,5").ok).toBe(false);
    expect(coercePreferenceValue(m, "").ok).toBe(false);
  });

  test("choices must be one of the options this Tabbycat version defines", async () => {
    const m = choice("draw_rules__draw_odd_bracket", "intermediate1", [
      "intermediate1",
      "intermediate2",
      "pullup_lowest_ds_rank",
    ]);
    expect(coercePreferenceValue(m, "intermediate2")).toEqual({ ok: true, value: "intermediate2" });
    const bad = coercePreferenceValue(m, "intermediate9");
    expect(bad.ok).toBe(false);
    expect(bad.ok === false && bad.message).toContain("intermediate1");
  });

  test("list settings drop duplicates, enforce the limit and reject unknown entries", async () => {
    const m = meta({
      key: "scoring__speaker_ranks",
      type: "multiple_choice",
      limit: 3,
      choices: [
        { value: "1", label: "First" },
        { value: "2", label: "Second" },
        { value: "3", label: "Third" },
        { value: "4", label: "Fourth" },
      ],
      value: ["1", "2"],
    });
    expect(coercePreferenceValue(m, ["2", "1", "2"])).toEqual({ ok: true, value: ["2", "1"] });
    expect(coercePreferenceValue(m, "1, 2").ok).toBe(true);
    expect(coercePreferenceValue(m, []).ok).toBe(false);
    expect(coercePreferenceValue(m, ["1", "2", "3", "4"]).ok).toBe(false);
    const unknown = coercePreferenceValue(m, ["9"]);
    expect(unknown.ok).toBe(false);
    expect(unknown.ok === false && unknown.message).toContain("not allowed");
  });

  test("settings Lintel cannot write are refused rather than guessed at", async () => {
    const m = meta({ key: "ui_options__custom", type: "unsupported", editable: false });
    const result = coercePreferenceValue(m, "anything");
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.message).toContain("cannot be changed");
  });

  test("formatPreferenceValue round-trips what the form shows", async () => {
    expect(formatPreferenceValue(bool("b", true), true)).toBe("true");
    expect(formatPreferenceValue(bool("b", false), false)).toBe("false");
    expect(
      formatPreferenceValue(meta({ key: "l", type: "multiple_choice" }), ["1", "3"]),
    ).toBe("1, 3");
    expect(formatPreferenceValue(int("i", 5), 5)).toBe("5");
    expect(formatPreferenceValue(int("i", 5), null)).toBe("");
  });
});

describe("change sets", () => {
  const metas = [
    bool("scoring__score_min", true),
    int("scoring__score_max", 100),
    choice("draw_rules__draw_side_allocations", "preallocated", ["preallocated", "random"]),
  ];

  test("an unknown setting name is reported instead of being silently dropped", async () => {
    const result = validatePreferenceChanges(metas, [
      { key: "tournament__nonexistent", value: "x" },
      { key: "scoring__score_max", value: "80" },
    ]);
    expect(result.ok).toBe(false);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]!.field).toBe("tournament__nonexistent");
    expect(result.issues[0]!.message).toContain("not a setting");
    // The valid change is still normalised, so the user does not lose it.
    expect(result.normalized).toEqual([{ key: "scoring__score_max", value: 80 }]);
  });

  test("a repeated setting uses the last value typed and is written once", async () => {
    const result = validatePreferenceChanges(metas, [
      { key: "scoring__score_max", value: "60" },
      { key: "scoring__score_max", value: "90" },
    ]);
    expect(result.ok).toBe(true);
    expect(result.normalized).toEqual([{ key: "scoring__score_max", value: 90 }]);
  });

  test("an empty setting name is rejected", async () => {
    const result = validatePreferenceChanges(metas, [{ key: "   ", value: "x" }]);
    expect(result.ok).toBe(false);
    expect(result.issues[0]!.message).toContain("setting name");
  });

  test("issues are ordered so the form can show them next to their field", async () => {
    const result = validatePreferenceChanges(metas, [
      { key: "draw_rules__draw_side_allocations", value: "nonsense" },
      { key: "scoring__score_max", value: "abc" },
    ]);
    expect(result.issues.map((issue) => issue.field)).toEqual([
      "scoring__score_max",
      "draw_rules__draw_side_allocations",
    ]);
  });
});

describe("relationships between settings", () => {
  const current = {
    "scoring__score_min": 70,
    "scoring__score_max": 80,
    "draw_rules__draw_side_allocations": "preallocated",
    // A tournament that already satisfies its own draw rules: intermediate
    // pull-ups need pre-allocated sides and one-up-one-down conflict handling.
    "draw_rules__draw_odd_bracket": "intermediate1",
    "draw_rules__draw_avoid_conflicts": "one_up_one_down",
    "feedback__adj_min_score": 70,
    "feedback__adj_max_score": 90,
    "feedback__adj_score_step": 5,
  };

  test("a range that would be inverted is caught before saving", async () => {
    const issues = validatePreferenceRelationships(
      [{ key: "scoring__score_min", value: 95 }],
      current,
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]!.field).toBe("scoring__score_min");
    expect(issues[0]!.message).toContain("must not be higher");
  });

  test("both sides of a conflicted range are flagged when both change", async () => {
    const issues = validatePreferenceRelationships(
      [
        { key: "scoring__score_min", value: 90 },
        { key: "scoring__score_max", value: 10 },
      ],
      current,
    );
    expect(issues.map((issue) => issue.field).sort()).toEqual([
      "scoring__score_max",
      "scoring__score_min",
    ]);
  });

  test("changing an unrelated setting does not raise a range complaint", async () => {
    const issues = validatePreferenceRelationships(
      [{ key: "feedback__adj_score_step", value: 5 }],
      current,
    );
    expect(issues).toEqual([]);
  });

  test("draw-method combinations Tabbycat refuses are explained in plain words", async () => {
    const issues = validatePreferenceRelationships(
      [{ key: "draw_rules__draw_side_allocations", value: "random" }],
      current,
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]!.message).toContain("Pre-allocated");
  });

  test("a score step that is zero or larger than the maximum is rejected", async () => {
    expect(
      validatePreferenceRelationships([{ key: "feedback__adj_score_step", value: 0 }], current)
        .length,
    ).toBe(1);
    expect(
      validatePreferenceRelationships([{ key: "feedback__adj_score_step", value: 100 }], current)
        .length,
    ).toBe(1);
  });

  test("rules are only judged when every setting involved is known", async () => {
    // A tournament on an older version may not have the score range at all.
    const issues = validatePreferenceRelationships([{ key: "scoring__score_min", value: 95 }], {
      "scoring__score_min": 70,
    });
    expect(issues).toEqual([]);
  });
});

describe("tournament names", () => {
  test("names are trimmed and kept within Tabbycat's 25-character column", async () => {
    expect(validateTournamentName("  Northern Open  ", "name")).toEqual({
      ok: true,
      value: "Northern Open",
    });
    expect(validateTournamentName("", "name").ok).toBe(false);
    expect(validateTournamentName(" ".repeat(26), "name").ok).toBe(false);
    expect(validateTournamentName("x".repeat(26), "name")).toEqual({
      ok: false,
      message: "Tournament name must be 25 characters or fewer (currently 26).",
    });
    expect(validateTournamentName("x".repeat(25), "name")).toEqual({
      ok: true,
      value: "x".repeat(25),
    });
    // Surrounding whitespace is not counted against the limit.
    expect(validateTournamentName(`  ${"x".repeat(25)}  `, "name")).toEqual({
      ok: true,
      value: "x".repeat(25),
    });
    expect(validateTournamentName("x".repeat(26), "shortName").ok).toBe(false);
    // A short name may be cleared deliberately.
    expect(validateTournamentName("", "shortName")).toEqual({ ok: true, value: "" });
  });

  test("a derived short name always fits the 25-character column", async () => {
    expect(tabbycatShortName("Northern Open", "northern-open")).toBe("Northern Open");
    expect(tabbycatShortName("Northern Open", "northern-open").length).toBeLessThanOrEqual(25);
    const long = tabbycatShortName("Regent Debate Championship", "regent-debate-championship");
    expect(long.length).toBeLessThanOrEqual(25);
    expect(long.length).toBeGreaterThan(0);
    // Older rows may have a long name but a short slug; use the slug.
    expect(tabbycatShortName("x".repeat(40), "regent")).toBe("regent");
  });
});

describe("preferenceValueMap", () => {
  test("flattens the loaded configuration into current values", async () => {
    const config = {
      tournament: { slug: "t", name: "T", shortName: "", active: true },
      sections: [],
      preferences: [bool("scoring__score_min", true), int("scoring__score_max", 100)],
      readAt: 0,
      tabbycatVersion: "v2.12.1",
    } satisfies TournamentConfig;
    expect(preferenceValueMap(config)).toEqual({
      "scoring__score_min": true,
      "scoring__score_max": 100,
    });
  });
});

describe("safeReturnPath", () => {
  test("keeps same-site paths and refuses anything that could leave the site", async () => {
    expect(safeReturnPath("/hosting?instance=abc")).toBe("/hosting?instance=abc");
    expect(safeReturnPath("/")).toBe("/");
    for (const hostile of [
      "https://evil.example/steal",
      "//evil.example/steal",
      "javascript:alert(1)",
      "/\\evil.example",
      "\\evil.example",
      "  ",
      "",
      null,
      undefined,
    ]) {
      expect(safeReturnPath(hostile)).toBe("/");
    }
    expect(safeReturnPath("/hosting", "/fallback")).toBe("/hosting");
    expect(safeReturnPath("https://evil.example", "/fallback")).toBe("/fallback");
  });
});
