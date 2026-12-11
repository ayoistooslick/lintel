import { describe, expect, test } from "bun:test";
import { parseImporterIssues, parseImporterOutput } from "../../src/server/tabbycat/import";
import type { ImportItemKind } from "../../src/server/setup/compat";

const ORDER: ImportItemKind[] = ["institutions", "teams", "speakers"];

/**
 * These exercise the parser with Tabbycat v2.12.1's real log format, taken from
 * importer/importers/base.py (`TournamentDataImporterError.Entry`) and the
 * `importtournament` command's count report.
 */
describe("Tabbycat import output", () => {
  test("counts are read per model from the importer's own report", () => {
    const output = [
      "Importing institutions.csv",
      "Imported 4 institutions, hit 0 errors",
      "Importing teams.csv",
      "Imported 8 teams, hit 0 errors",
      "(skipped 2 teams)",
    ].join("\n");
    const files = parseImporterOutput(output, ORDER);
    expect(files.find((f) => f.kind === "institutions")?.created).toBe(4);
    expect(files.find((f) => f.kind === "teams")?.created).toBe(8);
    expect(files.find((f) => f.kind === "teams")?.skipped).toBe(2);
    expect(files.find((f) => f.kind === "speakers")?.created).toBe(0);
  });

  test("a row error names its file, row and field", () => {
    const output =
      "line 7, creating speaker, in field 'name': This field cannot be blank.";
    const issues = parseImporterIssues(output, ORDER);
    expect(issues.length).toBe(1);
    expect(issues[0]!.file).toBe("speakers.csv");
    expect(issues[0]!.row).toBe(7);
    expect(issues[0]!.field).toBe("name");
    expect(issues[0]!.message).toContain("cannot be blank");
  });

  test("an error without a field still keeps its row and model", () => {
    const issues = parseImporterIssues("line 3, creating team: Duplicate Team(reference='A')", ORDER);
    expect(issues[0]!.file).toBe("teams.csv");
    expect(issues[0]!.row).toBe(3);
    expect(issues[0]!.field).toBeUndefined();
  });

  test("an unknown heading becomes an actionable message", () => {
    const issues = parseImporterIssues(
      "There's an unrecognized column header in this file: categories",
      ["teams"],
    );
    expect(issues[0]!.field).toBe("categories");
    expect(issues[0]!.message).toContain("does not accept the column");
  });

  test("colour codes in Tabbycat's output do not hide the message", () => {
    const output = "\u001b[0;36mImported 2 institutions, hit 0 errors\u001b[0m";
    expect(parseImporterOutput(output, ORDER).find((f) => f.kind === "institutions")?.created).toBe(2);
  });
});
