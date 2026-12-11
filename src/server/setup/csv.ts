/**
 * CSV entry points used by the API, the worker and the assistant.
 *
 * The rules themselves live in `compat.ts`, keyed by the tournament's actual
 * Tabbycat version. This module keeps the small, stable surface callers already
 * use and refuses to guess when a file's kind is unclear.
 *
 * Tabbycat v2.12.1's anorak importer is the source of truth. Two things are
 * deliberately *not* offered here because that importer cannot accept them:
 *
 *   - speaker categories (no anorak file; a speaker's categories are a
 *     many-to-many field, and a CSV column that is not a model field aborts the
 *     whole run);
 *   - adjudicator scores as a separate file (they are the `base_score` column
 *     of adjudicators.csv).
 *
 * See `UNSUPPORTED_NOTES` for the messages shown to organisers.
 */

import { config } from "../config";
import type { ValidationReport } from "../../shared/types";
import {
  IMPORT_ITEM_KINDS,
  detectKind as detectKindForVersion,
  detectKindFromHeader as detectKindFromHeaderFor,
  importSchemaFor,
  validateFilesForVersion,
  type ImportItemKind,
  type ImportSpec,
} from "./compat";

export { parseCsv, serializeCsv } from "./parse";
export type { ParsedCsv } from "./parse";
export {
  IMPORT_ITEM_KINDS,
  UNSUPPORTED_NOTES,
  importSchemaFor,
  supportedImportVersions,
  type ImportItemKind,
  type ImportSpec,
} from "./compat";

/** The version Lintel checks against when a caller has no instance at hand. */
export function defaultImportVersion(): string {
  const explicit = config.defaultTabbycatVersion;
  return importSchemaFor(explicit) ? explicit : "v2.12.1";
}

export function detectKind(filename: string): ImportItemKind | null {
  return detectKindForVersion(filename);
}

export function detectKindFromHeader(header: string[], version = defaultImportVersion()): ImportItemKind | null {
  return detectKindFromHeaderFor(header, version);
}

/**
 * Required and optional columns, for prompt text and upload recognition.
 * Derived from the same versioned definitions the check uses, so help text can
 * never drift from what is enforced.
 */
export const KIND_SPECS: Record<ImportItemKind, { required: string[]; optional: string[] }> = (() => {
  const schema = importSchemaFor(defaultImportVersion())!;
  const out = {} as Record<ImportItemKind, { required: string[]; optional: string[] }>;
  for (const kind of IMPORT_ITEM_KINDS) {
    const spec: ImportSpec = schema[kind];
    out[kind] = {
      required: spec.columns.filter((column) => column.required).map((column) => column.name),
      optional: spec.columns.filter((column) => !column.required).map((column) => column.name),
    };
  }
  return out;
})();

/**
 * Early validation for uploaded files.
 *
 * `version` must be the tournament's own Tabbycat version: an unknown version
 * is refused rather than checked with another version's rules.
 */
export function validateUploads(
  files: { filename: string; text: string }[],
  version = defaultImportVersion(),
): ValidationReport {
  const parsed: { filename: string; kind: ImportItemKind; text: string }[] = [];
  const issues: ValidationReport["issues"] = [];

  for (const file of files) {
    const kind = detectKind(file.filename);
    if (!kind) {
      issues.push({
        file: file.filename,
        severity: "error",
        message:
          `Unsupported file "${file.filename}". ` +
          `Supported: ${IMPORT_ITEM_KINDS.map((item) => `${item}.csv`).join(", ")}.`,
      });
      continue;
    }
    parsed.push({ ...file, kind });
  }

  if (parsed.length === 0) {
    return { ok: false, checkedAt: Date.now(), files: [], issues };
  }

  const report = validateFilesForVersion(parsed, version);
  return {
    ...report,
    ok: report.ok && !issues.some((issue) => issue.severity === "error"),
    issues: [...issues, ...report.issues],
  };
}
