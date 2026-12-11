/**
 * Lintel's import compatibility layer for Tabbycat's "anorak" CSV importer.
 *
 * Everything here is taken from the installed release's own source rather than
 * from memory:
 *
 *   tabbycat/importer/importers/anorak.py   what each file may contain, and in
 *                                           which order the files are imported
 *   tabbycat/importer/importers/base.py     how a cell becomes a model value:
 *                                           blank cells are dropped, unknown
 *                                           columns are fatal, booleans accept
 *                                           true/yes/t/y/1 and false/no/f/n/0,
 *                                           and every row runs full_clean()
 *   the model classes of v2.12.1            field names, max lengths, choices,
 *                                           required fields and cross-field rules
 *
 * Why this matters: the importer passes each CSV heading straight to a Django
 * model constructor. A heading the model does not have (for example
 * `abbreviation` on an institution, or `categories` on a team) aborts the whole
 * run with "There's an unrecognized column header", and an over-long value
 * aborts it with a database error. Lintel checks both before anything runs, and
 * says which file, row and field is wrong.
 *
 * The definitions are version-keyed on purpose. An unknown Tabbycat version is
 * refused instead of being checked against another version's rules, so a future
 * upgrade cannot silently import data under the wrong schema.
 */

import type { ValidationIssue, ValidationReport } from "../../shared/types";
import { parseCsv, type ParsedCsv } from "./parse";

export type ImportItemKind =
  | "venue_categories"
  | "venues"
  | "regions"
  | "institutions"
  | "break_categories"
  | "teams"
  | "speakers"
  | "adjudicators"
  | "rounds"
  | "motions"
  | "sides"
  | "adj_venue_constraints"
  | "team_venue_constraints";

/** File names the importer accepts, in the order Tabbycat imports them. */
export const IMPORT_ITEM_KINDS: ImportItemKind[] = [
  "venue_categories",
  "venues",
  "regions",
  "institutions",
  "break_categories",
  "teams",
  "speakers",
  "adjudicators",
  "rounds",
  "motions",
  "sides",
  "adj_venue_constraints",
  "team_venue_constraints",
];

/**
 * What Tabbycat v2.12.1's anorak importer genuinely supports, and what it does
 * not. Shown to organisers instead of pretending every requested data type has
 * a CSV path.
 */
export const UNSUPPORTED_NOTES: Record<string, string> = {
  speaker_categories:
    "Tabbycat v2.12.1's CSV importer has no speaker-category file, and a speaker's categories cannot be set from a CSV column. Create them in Tabbycat's admin under Participants → Speaker categories.",
  adjudicator_scores:
    "Adjudicator scores are the `base_score` column of adjudicators.csv. There is no separate scores file in this Tabbycat version.",
  feedback_questions:
    "Tabbycat v2.12.1 can import feedback questions, but Lintel does not generate that file yet. Use Tabbycat's admin under Feedback → Questions.",
};

export type ColumnType =
  | "text"
  | "int"
  | "float"
  | "bool"
  | "choice"
  | "slug"
  | "email"
  | "url"
  | "ref"
  | "refList";

export interface ColumnSpec {
  name: string;
  type: ColumnType;
  /** A value is required for every row (Tabbycat raises without it). */
  required?: boolean;
  maxLength?: number;
  /** Accepted values (case-insensitive) for a `choice` column. */
  choices?: string[];
  /** For `ref`/`refList`: which imported file the value must resolve in. */
  ref?: ImportItemKind;
  /** For `ref`: the column that holds the referenced value. */
  refColumn?: string;
  min?: number;
  note?: string;
}

export interface ImportSpec {
  kind: ImportItemKind;
  filename: string;
  summary: string;
  columns: ColumnSpec[];
  /**
   * `sides.csv` is `team_name` followed by one column per round abbreviation,
   * so its headings depend on the rounds file. Values are aff/neg.
   */
  dynamicRoundColumns?: boolean;
}

/** v2.12.1 `ImportItemKind` definitions, in the importer's own order. */
const V2_12_1: Record<ImportItemKind, ImportSpec> = {
  venue_categories: {
    kind: "venue_categories",
    filename: "venue_categories.csv",
    summary: "Room categories. `display_in_venue_name` is blank, `prefix` or `suffix`.",
    columns: [
      { name: "name", type: "text", required: true, maxLength: 80 },
      { name: "description", type: "text", maxLength: 200 },
      { name: "display_in_venue_name", type: "choice", choices: ["", "prefix", "suffix"] },
      { name: "display_in_public_tooltip", type: "bool" },
    ],
  },
  venues: {
    kind: "venues",
    filename: "venues.csv",
    summary: "Rooms. `priority` is required because Tabbycat has no default for it.",
    columns: [
      { name: "name", type: "text", required: true, maxLength: 40 },
      { name: "priority", type: "int", required: true },
      { name: "url", type: "url", maxLength: 200 },
      {
        name: "category",
        type: "ref",
        ref: "venue_categories",
        refColumn: "name",
        note: "One category per room here; add more in Tabbycat.",
      },
    ],
  },
  regions: {
    kind: "regions",
    filename: "regions.csv",
    summary: "Regions. Tabbycat creates a missing region named in institutions.csv automatically.",
    columns: [{ name: "name", type: "text", required: true, maxLength: 100 }],
  },
  institutions: {
    kind: "institutions",
    filename: "institutions.csv",
    summary: "Institutions. Both `code` and `name` are required.",
    columns: [
      { name: "code", type: "text", required: true, maxLength: 20 },
      { name: "name", type: "text", required: true, maxLength: 100 },
      { name: "region", type: "ref", ref: "regions", refColumn: "name" },
    ],
  },
  break_categories: {
    kind: "break_categories",
    filename: "break_categories.csv",
    summary: "Break categories, e.g. Open and ESL.",
    columns: [
      { name: "name", type: "text", required: true, maxLength: 50 },
      { name: "slug", type: "slug", required: true, maxLength: 50 },
      { name: "seq", type: "int", required: true, min: 1 },
      { name: "break_size", type: "int", required: true, min: 2 },
      { name: "is_general", type: "bool", required: true },
      { name: "priority", type: "int", required: true },
      { name: "reserve_size", type: "int", min: 0 },
      { name: "limit", type: "int", min: 0 },
      {
        name: "rule",
        type: "choice",
        choices: ["standard", "aida-1996", "aida-2016-easters", "aida-2016-australs", "aida-2019-australs-open"],
      },
    ],
  },
  teams: {
    kind: "teams",
    filename: "teams.csv",
    summary: "Teams. A reference is needed unless the team uses its institution's prefix.",
    columns: [
      { name: "reference", type: "text", maxLength: 150, note: "Required unless use_institution_prefix is true." },
      { name: "short_reference", type: "text", maxLength: 35 },
      { name: "institution", type: "ref", ref: "institutions", refColumn: "code" },
      { name: "use_institution_prefix", type: "bool" },
      { name: "code_name", type: "text", maxLength: 150 },
      { name: "seed", type: "int", min: 1 },
      { name: "type", type: "choice", choices: ["none", "swing", "composite", "bye", "n", "s", "c", "b"] },
      { name: "emoji", type: "text", maxLength: 3 },
      { name: "registration_status", type: "choice", choices: ["confirmed", "unconfirmed", "c", "u"] },
    ],
  },
  speakers: {
    kind: "speakers",
    filename: "speakers.csv",
    summary: "Speakers. Tabbycat creates a missing team from `team_name` automatically.",
    columns: [
      { name: "name", type: "text", required: true, maxLength: 70 },
      { name: "team_name", type: "text", required: true, maxLength: 150 },
      { name: "institution", type: "ref", ref: "institutions", refColumn: "code" },
      { name: "use_institution_prefix", type: "bool" },
      { name: "last_name", type: "text", maxLength: 70 },
      { name: "email", type: "email" },
      { name: "phone", type: "text", maxLength: 40 },
      { name: "anonymous", type: "bool" },
      { name: "code_name", type: "text", maxLength: 25 },
      { name: "gender", type: "choice", choices: ["male", "female", "other", "m", "f", "o"] },
      { name: "pronoun", type: "text", maxLength: 10 },
    ],
  },
  adjudicators: {
    kind: "adjudicators",
    filename: "adjudicators.csv",
    summary:
      "Adjudicators, including their base score and conflicts. Conflicts are comma-separated lists.",
    columns: [
      { name: "name", type: "text", required: true, maxLength: 70 },
      { name: "institution", type: "ref", ref: "institutions", refColumn: "code" },
      { name: "base_score", type: "float" },
      { name: "last_name", type: "text", maxLength: 70 },
      { name: "email", type: "email" },
      { name: "phone", type: "text", maxLength: 40 },
      { name: "anonymous", type: "bool" },
      { name: "code_name", type: "text", maxLength: 25 },
      { name: "gender", type: "choice", choices: ["male", "female", "other", "m", "f", "o"] },
      { name: "pronoun", type: "text", maxLength: 10 },
      { name: "trainee", type: "bool" },
      { name: "independent", type: "bool" },
      { name: "adj_core", type: "bool" },
      { name: "is_tester", type: "bool" },
      { name: "registration_status", type: "choice", choices: ["confirmed", "unconfirmed", "c", "u"] },
      { name: "institution_conflicts", type: "refList", ref: "institutions", refColumn: "code" },
      { name: "team_conflicts", type: "refList", ref: "teams", refColumn: "reference" },
      { name: "adj_conflicts", type: "refList", ref: "adjudicators", refColumn: "name" },
    ],
  },
  rounds: {
    kind: "rounds",
    filename: "rounds.csv",
    summary: "Rounds. An elimination round needs a break category and the elimination draw type.",
    columns: [
      { name: "name", type: "text", required: true, maxLength: 40 },
      { name: "abbreviation", type: "text", required: true, maxLength: 10 },
      {
        name: "stage",
        type: "choice",
        required: true,
        choices: ["preliminary", "p", "elimination", "break", "e", "b"],
      },
      {
        name: "draw_type",
        type: "choice",
        required: true,
        choices: ["random", "r", "manual", "m", "round robin", "d", "power paired", "p", "elimination", "break", "e", "b"],
      },
      { name: "seq", type: "int", min: 1 },
      { name: "schedule_group", type: "int", min: 1 },
      { name: "silent", type: "bool" },
      { name: "completed", type: "bool" },
      { name: "weight", type: "int" },
      { name: "break_category", type: "ref", ref: "break_categories", refColumn: "slug" },
    ],
  },
  motions: {
    kind: "motions",
    filename: "motions.csv",
    summary: "Motions. `rounds` is a semicolon-separated list of round abbreviations.",
    columns: [
      { name: "reference", type: "text", required: true, maxLength: 100 },
      { name: "text", type: "text", required: true, maxLength: 500 },
      { name: "info_slide", type: "text" },
      { name: "rounds", type: "text", note: "Semicolon-separated round abbreviations." },
      { name: "seq", type: "text", note: "Semicolon-separated position numbers for each round." },
    ],
  },
  sides: {
    kind: "sides",
    filename: "sides.csv",
    summary: "Pre-set sides: team_name, then one column per round abbreviation with aff or neg.",
    columns: [{ name: "team_name", type: "text", required: true, maxLength: 150 }],
    dynamicRoundColumns: true,
  },
  adj_venue_constraints: {
    kind: "adj_venue_constraints",
    filename: "adj_venue_constraints.csv",
    summary: "Room constraints for adjudicators.",
    columns: [
      { name: "adjudicator", type: "text", required: true, maxLength: 70 },
      { name: "category", type: "ref", ref: "venue_categories", refColumn: "name" },
      { name: "priority", type: "int", required: true },
    ],
  },
  team_venue_constraints: {
    kind: "team_venue_constraints",
    filename: "team_venue_constraints.csv",
    summary: "Room constraints for teams.",
    columns: [
      { name: "team", type: "ref", ref: "teams", refColumn: "reference" },
      { name: "category", type: "ref", ref: "venue_categories", refColumn: "name" },
      { name: "priority", type: "int", required: true },
    ],
  },
};

export type ImportSchemas = Record<ImportItemKind, ImportSpec>;

const SCHEMAS: Record<string, ImportSchemas> = {
  "2.12": V2_12_1,
};

/** `v2.12.1` and `2.12.1` both resolve to the `2.12` definitions. */
export function schemaMajorMinor(version: string): string | null {
  const match = /^v?(\d+)\.(\d+)/.exec(version.trim());
  return match ? `${match[1]}.${match[2]}` : null;
}

/** Every release whose import format Lintel can check. */
export function supportedImportVersions(): string[] {
  return Object.keys(SCHEMAS);
}

/**
 * The import definitions for a released version, or `null` when Lintel has no
 * verified definitions for it. Callers must treat `null` as "do not guess".
 */
export function importSchemaFor(version: string): ImportSchemas | null {
  const majorMinor = schemaMajorMinor(version);
  if (majorMinor === null) return null;
  return SCHEMAS[majorMinor] ?? null;
}

export function specFor(version: string, kind: ImportItemKind): ImportSpec | null {
  return importSchemaFor(version)?.[kind] ?? null;
}

/** Every heading a file of this kind may contain, for help text and detection. */
export function columnNames(spec: ImportSpec): string[] {
  return spec.columns.map((column) => column.name);
}

const TRUE_VALUES = new Set(["true", "yes", "t", "y", "1"]);
const FALSE_VALUES = new Set(["false", "no", "f", "n", "0"]);

export function parseImporterBoolean(value: string): boolean | null {
  const text = value.trim().toLowerCase();
  if (TRUE_VALUES.has(text)) return true;
  if (FALSE_VALUES.has(text)) return false;
  return null;
}

/** Filename → kind, for files named after their data. */
export function detectKind(filename: string): ImportItemKind | null {
  const base = filename.toLowerCase().replace(/\.csv$/, "");
  return (IMPORT_ITEM_KINDS as string[]).includes(base) ? (base as ImportItemKind) : null;
}

/**
 * Recognise a file from its headings, for uploads that are not named after
 * their data. A kind matches when every required heading is present and no
 * heading is one of another kind's distinctive columns.
 */
export function detectKindFromHeader(header: string[], version: string): ImportItemKind | null {
  const schemas = importSchemaFor(version);
  if (!schemas) return null;
  const normalised = header.map((heading) => heading.trim().toLowerCase());
  let best: { kind: ImportItemKind; score: number } | null = null;
  for (const kind of IMPORT_ITEM_KINDS) {
    const spec = schemas[kind];
    const known = spec.columns.map((column) => column.name);
    const required = spec.columns.filter((column) => column.required).map((column) => column.name);
    // Every required heading must be present. A kind with no required columns
    // (teams, whose reference is conditional) is recognised by its other
    // distinctive headings.
    if (!required.every((name) => normalised.includes(name))) continue;
    const explained = normalised.filter((name) => known.includes(name)).length;
    if (explained === 0) continue;
    const unknown = normalised.length - explained;
    // The kind that explains the most headings, and needs the fewest guessed
    // ones, wins. A kind with required columns is preferred when tied, so
    // `code,name` is institutions rather than a file that happens to contain
    // `name`.
    const score = explained * 2 - unknown + (required.length > 0 ? 1 : 0);
    if (!best || score > best.score) best = { kind, score };
  }
  return best?.kind ?? null;
}

export interface UploadInput {
  filename: string;
  kind: ImportItemKind;
  header: string[];
  rows: string[][];
  hadTrailingBlankLine: boolean;
}

function cell(row: string[], header: string[], name: string): string {
  const index = header.indexOf(name);
  if (index < 0) return "";
  return (row[index] ?? "").trim();
}

/** Values a reference column can legitimately hold: code first, then name. */
function referenceUniverse(
  uploads: Map<ImportItemKind, UploadInput>,
  kind: ImportItemKind,
  refColumn: string,
): { values: Set<string>; label: string } | null {
  const upload = uploads.get(kind);
  if (!upload) return null;
  const values = new Set<string>();
  const label = specForUpload(upload).columns.find((column) => column.name === refColumn)?.name ?? refColumn;
  for (const row of upload.rows) {
    const value = cell(row, upload.header, refColumn);
    if (value !== "") values.add(value);
    // Institutions are also looked up by full name, not only by code.
    if (kind === "institutions" && refColumn === "code") {
      const name = cell(row, upload.header, "name");
      if (name !== "") values.add(name);
    }
  }
  return { values, label };
}

function specForUpload(upload: UploadInput): ImportSpec {
  const spec = V2_12_1[upload.kind];
  if (!spec) throw new Error(`No import definition for ${upload.kind}`);
  return spec;
}

/**
 * Check parsed files against the release's schema. This is the early pass:
 * formatting, headings, types, choices, lengths and cross-file references.
 * Tabbycat itself still validates the data (see tabbycat/import.ts).
 */
export function validateParsedUploads(
  uploads: UploadInput[],
  version: string,
): ValidationReport {
  const issues: ValidationIssue[] = [];
  const schemas = importSchemaFor(version);
  const files: ValidationReport["files"] = uploads.map((upload) => ({
    filename: upload.filename,
    rows: upload.rows.length,
    kind: upload.kind,
  }));

  if (!schemas) {
    return {
      ok: false,
      checkedAt: Date.now(),
      files,
      issues: [
        {
          severity: "error",
          message:
            `Lintel has no verified import definitions for Tabbycat ${version}. ` +
            `Imports are blocked rather than guessed. Supported: ${supportedImportVersions().join(", ")}.`,
        },
      ],
    };
  }

  const byKind = new Map<ImportItemKind, UploadInput>();
  for (const upload of uploads) {
    if (byKind.has(upload.kind)) {
      issues.push({
        file: upload.filename,
        severity: "error",
        message: `Another file already imports ${upload.kind}. Keep one file per data type.`,
      });
      continue;
    }
    byKind.set(upload.kind, upload);
  }

  for (const upload of byKind.values()) {
    const spec = schemas[upload.kind];
    const header = upload.header;
    const known = new Set(columnNames(spec));
    const roundAbbreviations =
      upload.kind === "sides" ? new Set(roundAbbreviationList(byKind.get("rounds"))) : null;

    // Headings. An unknown heading aborts the whole import inside Tabbycat, so
    // this is an error, not a warning.
    for (const heading of header) {
      if (known.has(heading)) continue;
      if (spec.dynamicRoundColumns && roundAbbreviations && roundAbbreviations.has(heading)) continue;
      if (spec.dynamicRoundColumns) {
        // Another column that is neither a known round nor team_name may still
        // be a round that is already in the tournament, which Lintel cannot see
        // here. Tabbycat will accept it if the round exists.
        continue;
      }
      issues.push({
        file: upload.filename,
        field: heading,
        severity: "error",
        message:
          `"${heading}" is not a column Tabbycat ${version} accepts in ${spec.filename}. ` +
          `Accepted columns: ${columnNames(spec).join(", ")}. ` +
          `Tabbycat stops the whole import when it meets an unknown heading.`,
      });
    }
    for (const column of spec.columns) {
      if (column.required && !header.includes(column.name)) {
        issues.push({
          file: upload.filename,
          field: column.name,
          severity: "error",
          message: `Missing required column "${column.name}".`,
        });
      }
    }

    const listedTeams = byKind.get("teams");

    upload.rows.forEach((row, index) => {
      const rowNumber = index + 2;
      for (const column of spec.columns) {
        if (!header.includes(column.name)) continue;
        const value = cell(row, header, column.name);

        if (value === "") {
          if (column.required) {
            issues.push({
              file: upload.filename,
              row: rowNumber,
              field: column.name,
              severity: "error",
              message: `Row ${rowNumber}: "${column.name}" is required and cannot be blank.`,
            });
          }
          continue;
        }

        if (column.maxLength !== undefined && value.length > column.maxLength) {
          issues.push({
            file: upload.filename,
            row: rowNumber,
            field: column.name,
            severity: "error",
            message:
              `Row ${rowNumber}: "${value}" is ${value.length} characters long, ` +
              `but Tabbycat stores at most ${column.maxLength} in "${column.name}".`,
          });
        }

        switch (column.type) {
          case "int": {
            if (!/^[+-]?\d+$/.test(value)) {
              issues.push(intError(upload, rowNumber, column.name, value, "a whole number"));
              break;
            }
            const number = Number(value);
            if (column.min !== undefined && number < column.min) {
              issues.push({
                file: upload.filename,
                row: rowNumber,
                field: column.name,
                severity: "error",
                message: `Row ${rowNumber}: "${column.name}" must be ${column.min} or more.`,
              });
            }
            break;
          }
          case "float": {
            if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(value) || Number.isNaN(Number(value))) {
              issues.push(intError(upload, rowNumber, column.name, value, "a number"));
            }
            break;
          }
          case "bool": {
            if (parseImporterBoolean(value) === null) {
              issues.push({
                file: upload.filename,
                row: rowNumber,
                field: column.name,
                severity: "error",
                message:
                  `Row ${rowNumber}: "${column.name}" must be yes or no ` +
                  `(Tabbycat also accepts true/false and 1/0). Got "${value}".`,
              });
            }
            break;
          }
          case "choice": {
            const allowed = (column.choices ?? []).map((choice) => choice.toLowerCase());
            if (!allowed.includes(value.toLowerCase().replace(/-/g, " "))) {
              issues.push({
                file: upload.filename,
                row: rowNumber,
                field: column.name,
                severity: "error",
                message:
                  `Row ${rowNumber}: "${column.name}" cannot be "${value}". ` +
                  `Use one of: ${(column.choices ?? []).filter(Boolean).join(", ")}.`,
              });
            }
            break;
          }
          case "slug": {
            if (!/^[-a-zA-Z0-9_]+$/.test(value)) {
              issues.push({
                file: upload.filename,
                row: rowNumber,
                field: column.name,
                severity: "error",
                message: `Row ${rowNumber}: "${column.name}" may only contain letters, numbers, hyphens and underscores.`,
              });
            }
            break;
          }
          case "email": {
            if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) {
              issues.push({
                file: upload.filename,
                row: rowNumber,
                field: column.name,
                severity: "error",
                message: `Row ${rowNumber}: "${value}" is not a valid email address.`,
              });
            }
            break;
          }
          case "url": {
            if (!/^https?:\/\/\S+$/i.test(value)) {
              issues.push({
                file: upload.filename,
                row: rowNumber,
                field: column.name,
                severity: "error",
                message: `Row ${rowNumber}: "${value}" is not a full http(s) URL.`,
              });
            }
            break;
          }
          case "ref":
          case "refList": {
            const target = column.ref;
            const refColumn = column.refColumn;
            if (!target || !refColumn) break;
            const universe = referenceUniverse(byKind, target, refColumn);
            // Only check against files in this upload: a value may already
            // exist in the tournament, which Lintel cannot see from here.
            if (!universe) break;
            const parts = column.type === "refList" ? value.split(",") : [value];
            for (const part of parts) {
              const candidate = part.trim();
              if (candidate !== "" && !universe.values.has(candidate)) {
                issues.push({
                  file: upload.filename,
                  row: rowNumber,
                  field: column.name,
                  severity: "error",
                  message:
                    `Row ${rowNumber}: "${candidate}" is not in ${target}.csv ` +
                    `(column "${refColumn}"). Add it there, or fix the spelling.`,
                });
              }
            }
            break;
          }
          default:
            break;
        }
      }

      // Cross-field rules Tabbycat enforces in Model.clean().
      if (upload.kind === "teams") {
        const reference = cell(row, header, "reference");
        const prefix = cell(row, header, "use_institution_prefix");
        const usesPrefix = prefix !== "" && parseImporterBoolean(prefix) === true;
        if (reference === "" && !usesPrefix) {
          issues.push({
            file: upload.filename,
            row: rowNumber,
            field: "reference",
            severity: "error",
            message:
              `Row ${rowNumber}: a team needs a "reference", or "use_institution_prefix" set to yes with an institution.`,
          });
        }
        if (usesPrefix && cell(row, header, "institution") === "") {
          issues.push({
            file: upload.filename,
            row: rowNumber,
            field: "institution",
            severity: "error",
            message: `Row ${rowNumber}: a team that uses its institution's prefix needs an "institution".`,
          });
        }
      }

      if (upload.kind === "rounds") {
        const stage = cell(row, header, "stage").toLowerCase();
        const drawType = cell(row, header, "draw_type").toLowerCase();
        const breakCategory = cell(row, header, "break_category");
        const elimination = stage === "elimination" || stage === "break" || stage === "e" || stage === "b";
        const eliminationDraw = drawType === "elimination" || drawType === "break" || drawType === "e" || drawType === "b";
        if (elimination && breakCategory === "") {
          issues.push({
            file: upload.filename,
            row: rowNumber,
            field: "break_category",
            severity: "error",
            message: `Row ${rowNumber}: an elimination round needs a "break_category" (its slug).`,
          });
        }
        if (elimination !== eliminationDraw) {
          issues.push({
            file: upload.filename,
            row: rowNumber,
            field: "draw_type",
            severity: "error",
            message:
              `Row ${rowNumber}: elimination rounds must use the "elimination" draw type, ` +
              `and preliminary rounds must not.`,
          });
        }
        if (!elimination && breakCategory !== "") {
          issues.push({
            file: upload.filename,
            row: rowNumber,
            field: "break_category",
            severity: "warning",
            message: `Row ${rowNumber}: a preliminary round should not have a break category.`,
          });
        }
      }

      if (upload.kind === "motions") {
        const rounds = cell(row, header, "rounds");
        const abbreviations = new Set(roundAbbreviationList(byKind.get("rounds")));
        if (rounds !== "" && abbreviations.size > 0) {
          for (const abbreviation of rounds.split(";").map((part) => part.trim())) {
            if (abbreviation !== "" && !abbreviations.has(abbreviation)) {
              issues.push({
                file: upload.filename,
                row: rowNumber,
                field: "rounds",
                severity: "error",
                message:
                  `Row ${rowNumber}: "${abbreviation}" is not a round abbreviation in rounds.csv. ` +
                  `Tabbycat matches motions to rounds by abbreviation, not by name.`,
              });
            }
          }
        }
      }

      if (upload.kind === "speakers" || upload.kind === "adjudicators") {
        const institution = cell(row, header, "institution");
        if (institution !== "" && !byKind.has("institutions")) {
          issues.push({
            file: upload.filename,
            row: rowNumber,
            field: "institution",
            severity: "warning",
            message:
              `Row ${rowNumber}: Tabbycat does not create institutions from ${spec.filename}. ` +
              `"${institution}" must already exist in the tournament.`,
          });
        }
      }

      if (upload.kind === "teams" && listedTeams) {
        void listedTeams;
      }
    });

    // Duplicate rows in one file.
    const seen = new Set<string>();
    upload.rows.forEach((row, index) => {
      const key = row.map((value) => value.trim().toLowerCase()).join("\u0001");
      if (seen.has(key)) {
        issues.push({
          file: upload.filename,
          row: index + 2,
          severity: "warning",
          message: `Row ${index + 2} is identical to an earlier row; Tabbycat will skip it.`,
        });
      }
      seen.add(key);
    });
  }

  return {
    ok: !issues.some((issue) => issue.severity === "error"),
    checkedAt: Date.now(),
    files,
    issues,
  };
}

function intError(
  upload: UploadInput,
  rowNumber: number,
  field: string,
  value: string,
  expectation: string,
): ValidationIssue {
  return {
    file: upload.filename,
    row: rowNumber,
    field,
    severity: "error",
    message: `Row ${rowNumber}: "${field}" must be ${expectation}. Got "${value}".`,
  };
}

function roundAbbreviationList(upload: UploadInput | undefined): string[] {
  if (!upload) return [];
  const index = upload.header.indexOf("abbreviation");
  if (index < 0) return [];
  return upload.rows
    .map((row) => (row[index] ?? "").trim())
    .filter((value) => value !== "");
}

/**
 * Turn uploaded files (already recognised by kind) into parsed rows and run the
 * whole check. Kept as one entry point so the API, the job worker and the
 * assistant all validate the same way.
 */
export function validateFilesForVersion(
  files: { filename: string; kind: ImportItemKind; text: string }[],
  version: string,
): ValidationReport {
  const issues: ValidationIssue[] = [];
  const uploads: UploadInput[] = [];

  for (const file of files) {
    if (file.text.includes("\u0000")) {
      issues.push({ file: file.filename, severity: "error", message: "File contains null bytes; expected UTF-8 CSV." });
      continue;
    }
    const hadTrailingBlankLine = /\n\s*$/.test(file.text);
    const parsed: ParsedCsv = parseCsv(file.text);
    if (parsed.header.length === 0 || parsed.rows.length === 0) {
      issues.push({ file: file.filename, severity: "error", message: "File has no data rows." });
      continue;
    }
    if (!hadTrailingBlankLine) {
      issues.push({
        file: file.filename,
        severity: "warning",
        message: "Tabbycat expects CSV files to end with a blank line; Lintel adds one.",
      });
    }
    uploads.push({ ...file, header: parsed.header, rows: parsed.rows, hadTrailingBlankLine });
  }

  const report = validateParsedUploads(uploads, version);
  return { ...report, issues: [...issues, ...report.issues] };
}
