import { describe, expect, test } from "bun:test";
import { parseCsv, serializeCsv, validateUploads, detectKind, detectKindFromHeader, KIND_SPECS } from "../../src/server/setup/csv";

const VERSION = "v2.12.1";

const institutions = `code,name
NARN,University of Narnia
ARCH,University of Archenland

`;
const teams = `reference,institution,use_institution_prefix
A,NARN,TRUE
B,ARCH,TRUE

`;
const speakers = `name,institution,team_name,use_institution_prefix
Alice Ford,NARN,A,TRUE
Bernd Muller,NARN,A,TRUE

`;
const adjudicators = `name,institution,base_score
Janique Bastiaansen,NARN,5

`;
const venues = `name,priority
Room 1,10

`;
const rounds = `name,abbreviation,stage,draw_type,silent,break_category,weight
Round 1,R1,preliminary,random,FALSE,,1
Round 2,R2,preliminary,power paired,FALSE,,1

`;
const motions = `rounds,reference,text
R1,Gendered fashion,This House regrets fashion lines
R2,Offside,This House would abolish the offside rule

`;

function check(files: { filename: string; text: string }[], version = VERSION) {
  return validateUploads(files, version);
}

describe("csv parsing", () => {
  test("parses quoted fields, embedded commas and CRLF", () => {
    const { header, rows } = parseCsv('a,b\r\n"hello, world","line\nbreak"\r\n');
    expect(header).toEqual(["a", "b"]);
    expect(rows.length).toBe(1);
    expect(rows[0]![0]).toBe("hello, world");
    expect(rows[0]![1]).toContain("break");
  });

  test("detects supported kinds from filenames", () => {
    expect(detectKind("institutions.csv")).toBe("institutions");
    expect(detectKind("SPEAKERS.CSV")).toBe("speakers");
    expect(detectKind("venue_categories.csv")).toBe("venue_categories");
    expect(detectKind("evil.sh")).toBeNull();
    expect(detectKind("random.csv")).toBeNull();
  });

  test("recognises a file from its headings, not only its name", () => {
    const { header } = parseCsv(institutions);
    expect(detectKindFromHeader(header, VERSION)).toBe("institutions");
    expect(detectKindFromHeader(["reference", "institution"], VERSION)).toBe("teams");
  });

  test("column definitions come from the Tabbycat version, not a guess", () => {
    // A reference is required unless the team uses its institution's prefix,
    // so it is a conditional row rule rather than a required column.
    expect(KIND_SPECS.teams.optional).toContain("reference");
    // v2.12.1 Team has no `categories` or `code` field; passing either aborts
    // Tabbycat's whole import.
    expect(KIND_SPECS.teams.optional).not.toContain("categories");
    expect(KIND_SPECS.venues.required).toContain("priority");
  });
});

describe("upload validation", () => {
  test("a complete anorak dataset validates cleanly", () => {
    const report = check([
      { filename: "institutions.csv", text: institutions },
      { filename: "teams.csv", text: teams },
      { filename: "speakers.csv", text: speakers },
      { filename: "adjudicators.csv", text: adjudicators },
      { filename: "venues.csv", text: venues },
      { filename: "rounds.csv", text: rounds },
      { filename: "motions.csv", text: motions },
    ]);
    expect(report.issues.filter((i) => i.severity === "error")).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.files.length).toBe(7);
  });

  test("missing required columns produce errors", () => {
    const report = check([{ filename: "institutions.csv", text: "code\nNARN\n\n" }]);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.field === "name" && i.severity === "error")).toBe(true);
  });

  test("a column Tabbycat does not know is an error, not a note", () => {
    // Tabbycat aborts the entire run on an unrecognised heading, so Lintel
    // cannot call this a warning.
    const report = check([{ filename: "teams.csv", text: "reference,categories\nA,Open\n\n" }], "v2.12.1");
    expect(report.ok).toBe(false);
    const issue = report.issues.find((i) => i.field === "categories");
    expect(issue?.severity).toBe("error");
    expect(issue?.message).toContain("Tabbycat stops the whole import");
  });

  test("column names from another Tabbycat version are rejected in this one", () => {
    // `abbreviation` and `long_code` are not Institution fields in v2.12.1.
    const report = check(
      [{ filename: "institutions.csv", text: "code,name,abbreviation\nNARN,Narnia,NARN\n\n" }],
      VERSION,
    );
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.field === "abbreviation" && i.severity === "error")).toBe(true);
  });

  test("empty required cells error with the row number", () => {
    const report = check([{ filename: "venues.csv", text: "name,priority,url\nRoom 1,,https://example.test/map\n\n" }]);
    expect(report.ok).toBe(false);
    const emptyCell = report.issues.find((i) => i.field === "priority");
    expect(emptyCell?.row).toBe(2);
    expect(emptyCell?.severity).toBe("error");
  });

  test("values longer than the database column are caught before import", () => {
    // The original production bug: a 26-character value in a 25-character
    // column failed only inside PostgreSQL.
    const longName = "x".repeat(21);
    const report = check([{ filename: "institutions.csv", text: `code,name\n${longName},University\n\n` }]);
    expect(report.ok).toBe(false);
    const issue = report.issues.find((i) => i.field === "code");
    expect(issue?.message).toContain("at most 20");
  });

  test("choices, booleans and numbers follow Tabbycat's own accepted values", () => {
    const bad = check([
      {
        filename: "rounds.csv",
        text: "name,abbreviation,stage,draw_type,silent\nRound 1,R1,inrounds,swiss,maybe\n\n",
      },
    ]);
    expect(bad.ok).toBe(false);
    expect(bad.issues.some((i) => i.field === "stage")).toBe(true);
    expect(bad.issues.some((i) => i.field === "draw_type")).toBe(true);
    expect(bad.issues.some((i) => i.field === "silent")).toBe(true);
  });

  test("an elimination round needs a break category and the elimination draw type", () => {
    const report = check([
      { filename: "rounds.csv", text: "name,abbreviation,stage,draw_type\nSemi,S,elimination,random\n\n" },
    ]);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.field === "break_category")).toBe(true);
    expect(report.issues.some((i) => i.field === "draw_type")).toBe(true);

    const fixed = check([
      {
        filename: "rounds.csv",
        text: "name,abbreviation,stage,draw_type,break_category\nSemi,S,elimination,elimination,open\n\n",
      },
    ]);
    expect(fixed.ok).toBe(true);
    expect(fixed.issues.filter((i) => i.severity === "error")).toEqual([]);
  });

  test("cross-file references are checked (institution codes, round abbreviations)", () => {
    const badSpeakers = `name,institution,team_name\nAlice Nowhere,MISSING,A\n\n`;
    const badMotions = `rounds,reference,text\nRound 2,Test,Some text\n\n`;
    const report = check([
      { filename: "institutions.csv", text: institutions },
      { filename: "teams.csv", text: teams },
      { filename: "speakers.csv", text: badSpeakers },
      { filename: "rounds.csv", text: rounds },
      { filename: "motions.csv", text: badMotions },
    ]);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.message.includes('"MISSING" is not in institutions.csv'))).toBe(true);
    expect(report.issues.some((i) => i.message.includes('"Round 2" is not a round abbreviation'))).toBe(true);
  });

  test("a team needs a reference or an institution prefix", () => {
    const report = check([{ filename: "teams.csv", text: "reference,institution\n,NARN\n\n" }]);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.field === "reference")).toBe(true);
  });

  test("an unknown Tabbycat version is refused instead of guessed", () => {
    const report = check([{ filename: "institutions.csv", text: institutions }], "v9.9.9");
    expect(report.ok).toBe(false);
    expect(report.issues[0]!.message).toContain("no verified import definitions");
  });

  test("unsupported filenames are rejected", () => {
    const report = check([{ filename: "payload.csv", text: "a\n1\n" }]);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.message.includes("Unsupported file"))).toBe(true);
  });

  test("missing trailing blank line is a warning and serializer always adds one", () => {
    const report = check([{ filename: "venues.csv", text: "name,priority\nRoom 1,5" }]);
    expect(report.ok).toBe(true);
    expect(report.issues.some((i) => i.message.includes("blank line"))).toBe(true);
    const out = serializeCsv(["name", "priority"], [["Room 1", "5"]]);
    expect(out.endsWith("\n\n")).toBe(true);
  });

  test("duplicate rows within a file warn", () => {
    const dupe = `name,priority\nRoom 1,5\nRoom 1,5\n\n`;
    const report = check([{ filename: "venues.csv", text: dupe }]);
    expect(report.issues.some((i) => i.message.includes("identical to an earlier row"))).toBe(true);
  });

  test("serializeCsv escapes commas and quotes", () => {
    const out = serializeCsv(["text"], [['He said "no", twice']]);
    const reparsed = parseCsv(out);
    expect(reparsed.rows[0]![0]).toBe('He said "no", twice');
  });
});
