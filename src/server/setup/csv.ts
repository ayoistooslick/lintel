import type { ValidationIssue, ValidationReport } from "../../shared/types";

/** Minimal RFC-4180 CSV parser (quotes, embedded commas/newlines, CRLF). */
export function parseCsv(text: string): { header: string[]; rows: string[][] } {
  const rows: string[][] = [];
  let field = "";
  let row: string[] = [];
  let inQuotes = false;
  const src = text.replace(/^﻿/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field.replace(/\r$/, ""));
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field.replace(/\r$/, ""));
    rows.push(row);
  }
  // Drop fully-empty trailing rows (the "must end with a blank line" rule).
  const nonEmpty = rows.filter((r) => r.some((c) => c.trim() !== ""));
  if (nonEmpty.length === 0) return { header: [], rows: [] };
  const header = nonEmpty[0]!.map((h) => h.trim().toLowerCase());
  return { header, rows: nonEmpty.slice(1) };
}

export type ImportItemKind =
  | "institutions"
  | "teams"
  | "speakers"
  | "adjudicators"
  | "venues"
  | "rounds"
  | "motions"
  | "break_categories"
  | "regions"
  | "venue_categories";

export const IMPORT_ITEM_KINDS: ImportItemKind[] = [
  "institutions",
  "teams",
  "speakers",
  "adjudicators",
  "venues",
  "rounds",
  "motions",
  "break_categories",
  "regions",
  "venue_categories",
];

interface KindSpec {
  required: string[];
  optional: string[];
}

/** Column expectations of Tabbycat's anorak importer (see data/minimal8team). */
export const KIND_SPECS: Record<ImportItemKind, KindSpec> = {
  institutions: { required: ["code", "name"], optional: ["abbreviation", "region", "long_code", "emoji"] },
  teams: { required: ["reference", "institution"], optional: ["categories", "emoji", "use_institution_prefix", "code", "region"] },
  speakers: { required: ["name", "team_name"], optional: ["institution", "use_institution_prefix", "email", "gender", "pronouns", "category", "phone", "anonymous"] },
  adjudicators: { required: ["name"], optional: ["institution", "base_score", "email", "gender", "pronouns", "categories", "adj_core", "phone"] },
  // Tabbycat's Venue.priority is a NOT NULL integer with no default, so a
  // blank priority cell fails the import (see data/test/errors/venues.csv).
  venues: { required: ["name", "priority"], optional: ["capacity", "categories", "notes"] },
  rounds: {
    required: ["name", "abbreviation", "stage", "draw_type"],
    optional: ["silent", "break_category", "weight", "opens", "feedback", "motions_locked", "sequence"],
  },
  motions: { required: ["rounds", "reference", "text"], optional: ["info_slide"] },
  break_categories: { required: ["name", "slug", "seq", "break_size", "is_general", "priority"], optional: ["rule"] },
  regions: { required: ["name"], optional: ["seq"] },
  venue_categories: { required: ["name"], optional: ["display", "seq"] },
};

export interface ParsedUpload {
  filename: string;
  kind: ImportItemKind;
  header: string[];
  rows: string[][];
  hadTrailingBlankLine: boolean;
}

export function detectKind(filename: string): ImportItemKind | null {
  const base = filename.toLowerCase().replace(/\.csv$/, "");
  return (IMPORT_ITEM_KINDS as string[]).includes(base) ? (base as ImportItemKind) : null;
}

/**
 * Recognise a file's data kind from its header row. Used when a file's name
 * does not say what it holds (for example a chat attachment called
 * `export.csv`), so organisers do not have to rename files correctly.
 */
export function detectKindFromHeader(header: string[]): ImportItemKind | null {
  const normalised = header.map((h) => h.trim().toLowerCase());
  let best: { kind: ImportItemKind; score: number } | null = null;
  for (const kind of IMPORT_ITEM_KINDS) {
    const required = KIND_SPECS[kind].required;
    const score = required.filter((col) => normalised.includes(col)).length / required.length;
    if (score === 1 && (!best || score > best.score)) best = { kind, score };
  }
  return best?.kind ?? null;
}

export function validateUploads(files: { filename: string; text: string }[]): ValidationReport {
  const issues: ValidationIssue[] = [];
  const parsed: ParsedUpload[] = [];
  const filesSummary: ValidationReport["files"] = [];

  for (const file of files) {
    const kind = detectKind(file.filename);
    if (!kind) {
      issues.push({
        file: file.filename,
        severity: "error",
        message: `Unsupported file "${file.filename}". Supported: ${IMPORT_ITEM_KINDS.map((k) => k + ".csv").join(", ")}`,
      });
      continue;
    }
    if (parsed.some((p) => p.kind === kind)) {
      issues.push({ file: file.filename, severity: "error", message: `Duplicate file for ${kind}` });
      continue;
    }
    if (file.text.includes("\u0000")) {
      issues.push({ file: file.filename, severity: "error", message: "File contains null bytes; expected UTF-8 CSV" });
      continue;
    }
    const hadTrailingBlankLine = /\n\s*$/.test(file.text);
    const { header, rows } = parseCsv(file.text);
    if (header.length === 0 || rows.length === 0) {
      issues.push({ file: file.filename, severity: "error", message: "File has no data rows" });
      continue;
    }
    if (!hadTrailingBlankLine) {
      issues.push({
        file: file.filename,
        severity: "warning",
        message: "Tabbycat expects CSV files to end with a blank line; it will be added automatically",
      });
    }

    const spec = KIND_SPECS[kind];
    for (const col of spec.required) {
      if (!header.includes(col)) {
        issues.push({ file: file.filename, severity: "error", field: col, message: `Missing required column "${col}"` });
      }
    }
    for (const col of header) {
      if (!spec.required.includes(col) && !spec.optional.includes(col)) {
        issues.push({
          file: file.filename,
          severity: "warning",
          field: col,
          message: `Column "${col}" is not recognized by the anorak importer and will be ignored`,
        });
      }
    }
    const colIndex = (name: string) => header.indexOf(name);
    rows.forEach((row, idx) => {
      for (const col of spec.required) {
        const i = colIndex(col);
        if (i >= 0 && (row[i] ?? "").trim() === "") {
          issues.push({
            file: file.filename,
            row: idx + 2,
            field: col,
            severity: "error",
            message: `Row ${idx + 2}: required column "${col}" is empty`,
          });
        }
      }
      if (row.length > header.length + 1) {
        issues.push({ file: file.filename, row: idx + 2, severity: "warning", message: `Row ${idx + 2} has more cells than the header` });
      }
    });

    // Duplicates within a file.
    const keyOf = (row: string[]) => row.map((c) => c.trim().toLowerCase()).join("\u0001");
    const seen = new Set<string>();
    rows.forEach((row, idx) => {
      const key = keyOf(row);
      if (seen.has(key)) {
        issues.push({ file: file.filename, row: idx + 2, severity: "warning", message: `Row ${idx + 2} duplicates an earlier row` });
      }
      seen.add(key);
    });

    parsed.push({ filename: file.filename, kind, header, rows, hadTrailingBlankLine });
    filesSummary.push({ filename: file.filename, rows: rows.length, kind });
  }

  // Referential checks across files.
  const byKind = new Map<ImportItemKind, ParsedUpload>();
  for (const p of parsed) byKind.set(p.kind, p);

  const institutionsFile = byKind.get("institutions");
  const institutionCodes = new Set<string>();
  if (institutionsFile) {
    const i = institutionsFile.header.indexOf("code");
    for (const row of institutionsFile.rows) institutionCodes.add((row[i] ?? "").trim());
  }

  const checkRef = (kind: ImportItemKind, column: string, universe: Set<string>, universeName: string, required: boolean) => {
    const file = byKind.get(kind);
    if (!file || universe.size === 0) return;
    const idx = file.header.indexOf(column);
    if (idx < 0) return;
    file.rows.forEach((row, ridx) => {
      const value = (row[idx] ?? "").trim();
      if (value === "") {
        if (required) {
          issues.push({ file: file.filename, row: ridx + 2, field: column, severity: "error", message: `Row ${ridx + 2}: ${column} "${value}" does not exist in ${universeName}` });
        }
        return;
      }
      if (!universe.has(value)) {
        issues.push({
          file: file.filename,
          row: ridx + 2,
          field: column,
          severity: "error",
          message: `Row ${ridx + 2}: ${column} "${value}" does not exist in ${universeName}`,
        });
      }
    });
  };

  checkRef("speakers", "institution", institutionCodes, "institutions.csv (code column)", false);
  checkRef("adjudicators", "institution", institutionCodes, "institutions.csv (code column)", false);
  checkRef("teams", "institution", institutionCodes, "institutions.csv (code column)", true);

  // Motions reference rounds by name or abbreviation.
  const roundsFile = byKind.get("rounds");
  if (roundsFile && byKind.has("motions")) {
    const roundRefs = new Set<string>();
    const nameIdx = roundsFile.header.indexOf("name");
    const abbrIdx = roundsFile.header.indexOf("abbreviation");
    for (const row of roundsFile.rows) {
      if (nameIdx >= 0) roundRefs.add((row[nameIdx] ?? "").trim());
      if (abbrIdx >= 0) roundRefs.add((row[abbrIdx] ?? "").trim());
    }
    const motions = byKind.get("motions")!;
    const roundsIdx = motions.header.indexOf("rounds");
    motions.rows.forEach((row, ridx) => {
      const value = (row[roundsIdx] ?? "").trim();
      if (!roundRefs.has(value)) {
        issues.push({
          file: motions.filename,
          row: ridx + 2,
          field: "rounds",
          severity: "error",
          message: `Row ${ridx + 2}: round "${value}" does not match any round name or abbreviation in rounds.csv`,
        });
      }
    });
  }

  const ok = !issues.some((i) => i.severity === "error");
  return { ok, checkedAt: Date.now(), files: filesSummary, issues };
}

/**
 * Serialize validated rows back to CSV for the anorak importer. Values are
 * quoted when needed; a trailing blank line is always appended because
 * Tabbycat's importer requires it.
 */
export function serializeCsv(header: string[], rows: string[][]): string {
  const escape = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const lines = [header.map(escape).join(",")];
  for (const row of rows) lines.push(row.map(escape).join(","));
  return lines.join("\n") + "\n\n";
}
