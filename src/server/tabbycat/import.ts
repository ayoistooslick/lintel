/**
 * Importing real data into a real Tabbycat instance.
 *
 * Two jobs live here, both built on Tabbycat's own `importtournament` command:
 *
 *   1. `checkImportWithTabbycat` asks the instance itself to import the files
 *      inside a transaction and then rolls that transaction back. The real
 *      importer, the real models and full_clean() decide whether the data is
 *      acceptable, and nothing is written. This is the authoritative check the
 *      UI runs after Lintel's fast local check.
 *
 *   2. `runImport` performs the import for real with `--keep-existing`, so a
 *      retry skips rows that already exist instead of creating duplicates, and
 *      reports what each file actually created.
 *
 * Tabbycat exits non-zero when a row fails (strict mode) and logs the reason in
 * one regular format, so the output is parsed into per-file, per-row messages
 * instead of being shown as a traceback.
 */
import path from "node:path";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { newId } from "../lib/ids";
import { runCommand, runCommandOrThrow } from "./exec";
import { instanceEnv, instancePaths } from "./runtime";
import { runInstanceScript } from "./python";
import { venvDir } from "./prepare";
import type { InstanceRow } from "../instances/service";
import type { ImportItemKind } from "../setup/compat";
import type { ValidationIssue } from "../../shared/types";

const MARKER = "LINTEL_IMPORT_CHECK:";

export interface ImportFile {
  kind: ImportItemKind;
  text: string;
}

export interface ImportOutcome {
  ok: boolean;
  /** One line per file, from Tabbycat's own count report. */
  files: { kind: ImportItemKind; created: number; skipped: number; errors: number }[];
  issues: ValidationIssue[];
  /** Tabbycat's raw output, kept for the job log and the import report. */
  output: string;
  error: string | null;
}

/** Map Tabbycat's verbose model names back to the file they came from. */
const MODEL_TO_KIND: Record<string, ImportItemKind> = {
  institution: "institutions",
  institutions: "institutions",
  region: "regions",
  regions: "regions",
  team: "teams",
  teams: "teams",
  speaker: "speakers",
  speakers: "speakers",
  adjudicator: "adjudicators",
  adjudicators: "adjudicators",
  room: "venues",
  rooms: "venues",
  "room category": "venue_categories",
  "room categories": "venue_categories",
  "break category": "break_categories",
  "break categories": "break_categories",
  round: "rounds",
  rounds: "rounds",
  motion: "motions",
  motions: "motions",
};

const IMPORTER_ERROR = /^line (\d+), creating (.+?), in field '([^']+)': (.+)$/;
const IMPORTER_ERROR_NO_FIELD = /^line (\d+), creating ([^:]+): (.+)$/;
const IMPORTED_LINE = /^Imported (.+?), hit (\d+) errors?$/;
const SKIPPED_LINE = /^\(skipped (\d+) (.+?)\)$/;
const UNKNOWN_HEADER = /unrecognized column header in this file: (\w+)/i;

/**
 * Parse one `importtournament` run. Exported so the format is covered by tests
 * without needing a live instance.
 */
export function parseImporterOutput(output: string, order: ImportItemKind[]): ImportOutcome["files"] {
  const files: ImportOutcome["files"] = order.map((kind) => ({ kind, created: 0, skipped: 0, errors: 0 }));
  const byKind = new Map(files.map((entry) => [entry.kind, entry]));
  for (const rawLine of output.split("\n")) {
    const line = rawLine.replace(/\u001b\[[0-9;]*m/g, "").trim();
    const imported = IMPORTED_LINE.exec(line);
    if (imported) {
      // "Imported 3 institutions, 1 team, hit 0 errors" carries several model
      // counts on one line, so every pair is read separately.
      const errors = Number(imported[2]);
      for (const pair of imported[1]!.split(",")) {
        const m = /^\s*(\d+) (.+)$/.exec(pair);
        if (!m) continue;
        const kind = MODEL_TO_KIND[m[2]!.trim().toLowerCase()];
        const entry = kind ? byKind.get(kind) : undefined;
        if (entry) {
          entry.created += Number(m[1]);
          entry.errors += errors;
        }
      }
      continue;
    }
    const skipped = SKIPPED_LINE.exec(line);
    if (skipped) {
      const entry = byKind.get(MODEL_TO_KIND[skipped[2]!.toLowerCase()] as ImportItemKind);
      if (entry) entry.skipped += Number(skipped[1]);
    }
  }
  return files;
}

/** Turn Tabbycat's error lines into issues with file, row and field. */
export function parseImporterIssues(output: string, order: ImportItemKind[]): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  for (const rawLine of output.split("\n")) {
    const line = rawLine.replace(/\u001b\[[0-9;]*m/g, "").trim();
    if (line === "") continue;
    const withField = IMPORTER_ERROR.exec(line);
    if (withField) {
      const model = withField[2]!.trim().toLowerCase();
      issues.push({
        file: MODEL_TO_KIND[model] ? `${MODEL_TO_KIND[model]}.csv` : undefined,
        row: Number(withField[1]),
        field: withField[3],
        severity: "error",
        message: `Row ${withField[1]}: ${withField[4]}`,
      });
      continue;
    }
    const withoutField = IMPORTER_ERROR_NO_FIELD.exec(line);
    if (withoutField) {
      const model = withoutField[2]!.trim().toLowerCase();
      issues.push({
        file: MODEL_TO_KIND[model] ? `${MODEL_TO_KIND[model]}.csv` : undefined,
        row: Number(withoutField[1]),
        severity: "error",
        message: `Row ${withoutField[1]}: ${withoutField[3]}`,
      });
      continue;
    }
    const header = UNKNOWN_HEADER.exec(line);
    if (header) {
      const column = header[1]!;
      const file = order.find((kind) => kind === column) ?? null;
      issues.push({
        file: file ? `${file}.csv` : undefined,
        field: column,
        severity: "error",
        message: `Tabbycat does not accept the column "${column}" in this file, so it stopped. Remove or rename it.`,
      });
    }
  }
  return issues;
}

/**
 * Write the files exactly as Tabbycat's importer expects: one `<kind>.csv` per
 * data type, an `.importer` marker, and a trailing blank line.
 */
export function writeImportDirectory(instance: InstanceRow, name: string, files: ImportFile[]): string {
  const dir = path.join(instancePaths(instance).importDir, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, ".importer"), "anorak\n");
  for (const file of files) {
    const normalized = file.text.replace(/\s*$/, "\n\n");
    writeFileSync(path.join(dir, `${file.kind}.csv`), normalized);
  }
  return dir;
}

const CHECK_SCRIPT = String.raw`
import io
import json
import os
import sys
import traceback

MARKER = "LINTEL_IMPORT_CHECK:"


def emit(payload):
    print(MARKER + json.dumps(payload, default=str))
    sys.stdout.flush()


def main():
    payload_path = sys.argv[1]
    with open(payload_path) as handle:
        payload = json.load(handle)
    project_dir = os.environ["LINTEL_PROJECT_DIR"]
    if project_dir not in sys.path:
        sys.path.insert(0, project_dir)
    os.environ.setdefault("DJANGO_SETTINGS_MODULE", "lintel_settings")

    import django
    django.setup()

    from django.core.management import call_command
    from django.db import transaction
    from io import StringIO

    slug = os.environ["LINTEL_TOURNAMENT_SLUG"]
    out = StringIO()
    err = StringIO()
    fatal = None
    # The import runs for real and is then rolled back. The real importer,
    # interpreters, duplicate handling and full_clean() are exercised, so a
    # value Tabbycat would reject is rejected here too, and nothing is saved.
    try:
        with transaction.atomic():
            try:
                # importtournament recreates Tabbycat's built-in permission
                # groups even with --keep-existing. The real import removes
                # those groups first; mirror that operation in this rollback
                # transaction or every existing tournament fails its dry run on
                # the already-present Equity group before uploaded rows run.
                from django.utils.translation import gettext as _t
                from users.groups import all_groups
                from users.models import Group
                names = [_t(group.name) for group in all_groups()]
                Group.objects.filter(tournament__slug=slug, name__in=names).delete()
                call_command(
                    "importtournament",
                    payload["dir"],
                    *payload["items"],
                    importer="anorak",
                    keep_existing=True,
                    strict=False,
                    slug=slug,
                    stdout=out,
                    stderr=err,
                    verbosity=1,
                )
            finally:
                transaction.set_rollback(True)
    except Exception as error:
        fatal = str(error) or error.__class__.__name__

    emit({
        "ok": fatal is None,
        "error": fatal,
        "stdout": out.getvalue()[-20000:],
        "stderr": err.getvalue()[-8000:],
        "detail": traceback.format_exc()[-3000:] if fatal else "",
    })


try:
    main()
except Exception as error:
    emit({"ok": False, "error": str(error) or error.__class__.__name__,
          "stdout": "", "stderr": "", "detail": traceback.format_exc()[-3000:]})
`;

/**
 * Run the import against the instance and roll it back. Returns the issues
 * Tabbycat itself found. A failure to run the check at all is reported as
 * `available: false` so callers can say so instead of claiming the data passed.
 */
export async function checkImportWithTabbycat(
  instance: InstanceRow,
  files: ImportFile[],
): Promise<{ available: boolean; ok: boolean; issues: ValidationIssue[]; error: string | null; output: string }> {
  const order = files.map((file) => file.kind);
  const dir = writeImportDirectory(instance, `check-${newId("chk").slice(4)}`, files);
  try {
    const response = await runInstanceScript<{
      ok: boolean;
      error: string | null;
      stdout: string;
      stderr: string;
      detail?: string;
    }>({
      instance,
      script: CHECK_SCRIPT,
      args: [],
      marker: MARKER,
      payload: { dir, items: order },
      timeoutMs: 300_000,
    });
    const output = `${response.stdout}\n${response.stderr}`;
    const issues = parseImporterIssues(output, order);
    if (response.error) {
      issues.unshift({
        severity: "error",
        message: `Tabbycat could not import these files: ${response.error}`,
      });
    }
    return {
      available: true,
      ok: response.ok && issues.length === 0,
      issues,
      error: response.error,
      output: output.slice(-16000),
    };
  } catch (err) {
    return {
      available: false,
      ok: false,
      issues: [],
      error: err instanceof Error ? err.message : String(err),
      output: "",
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Delete the default permission groups before a re-import.
 *
 * `importtournament` recreates them on every run, even with `--keep-existing`,
 * so a second import hits the unique (name, tournament) constraint. Custom
 * groups are left alone.
 */
async function removeRecreatableGroups(instance: InstanceRow): Promise<void> {
  const python = path.join(venvDir(instance.tabbycat_version), "bin", "python");
  await runCommandOrThrow(
    python,
    [
      "manage.py",
      "shell",
      "-c",
      [
        "from django.utils.translation import gettext as _t",
        "from users.groups import all_groups",
        "from users.models import Group",
        "names = [_t(g.name) for g in all_groups()]",
        `Group.objects.filter(tournament__slug=${JSON.stringify(instance.slug)}, name__in=names).delete()`,
      ].join("\n"),
    ],
    { cwd: instancePaths(instance).djangoDir, timeoutMs: 60_000, env: instanceEnv(instance) },
  );
}

/** Perform the import for real, keeping existing rows and skipping duplicates. */
export async function runImport(
  instance: InstanceRow,
  files: ImportFile[],
  emit: (message: string, opts?: { level?: "debug" | "info" | "warning" | "error"; step?: string }) => void,
): Promise<ImportOutcome> {
  const order = files.map((file) => file.kind);
  const dir = writeImportDirectory(instance, newId("imp").slice(4), files);
  try {
    emit(`Importing ${order.join(", ")} into ${instance.slug}`, { step: "import" });
    await removeRecreatableGroups(instance);
    const python = path.join(venvDir(instance.tabbycat_version), "bin", "python");
    const result = await runCommand(
      python,
      [
        "manage.py",
        "importtournament",
        // Options before the positional path and items: argparse rejects
        // positional arguments that follow option flags.
        "--importer",
        "anorak",
        "--keep-existing",
        "--slug",
        instance.slug,
        dir,
        ...order,
      ],
      {
        cwd: instancePaths(instance).djangoDir,
        timeoutMs: 600_000,
        env: instanceEnv(instance),
        onLine: (line) => emit(line, { level: "debug", step: "import" }),
      },
    );
    const output = `${result.stdout}\n${result.stderr}`;
    const issues = parseImporterIssues(output, order);
    const counts = parseImporterOutput(output, order);
    if (result.code !== 0) {
      const reason =
        issues[0]?.message ??
        (result.stderr.trim().split("\n").filter(Boolean).at(-1) ?? "Tabbycat refused the import");
      return { ok: false, files: counts, issues, output: output.slice(-16000), error: reason };
    }
    if (issues.length > 0) {
      return {
        ok: false,
        files: counts,
        issues,
        output: output.slice(-16000),
        error: `${issues.length} row(s) were rejected by Tabbycat`,
      };
    }
    return { ok: true, files: counts, issues: [], output: output.slice(-16000), error: null };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
