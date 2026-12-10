import { describe, expect, test } from "bun:test";
import { parseCsv, serializeCsv, validateUploads, detectKind } from "../../src/server/setup/csv";

const institutions = `code,name
NARN,University of Narnia
ARCH,University of Archenland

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

describe("csv parsing", () => {
  test("parses quoted fields, embedded commas and CRLF", async () => {
    const { header, rows } = parseCsv('a,b\r\n"hello, world","line\nbreak"\r\n');
    expect(header).toEqual(["a", "b"]);
    expect(rows.length).toBe(1);
    expect(rows[0]![0]).toBe("hello, world");
    expect(rows[0]![1]).toContain("break");
  });

  test("detects supported kinds from filenames", async () => {
    expect(detectKind("institutions.csv")).toBe("institutions");
    expect(detectKind("SPEAKERS.CSV")).toBe("speakers");
    expect(detectKind("evil.sh")).toBeNull();
    expect(detectKind("random.csv")).toBeNull();
  });
});

describe("upload validation", () => {
  test("a complete anorak dataset validates cleanly", async () => {
    const report = validateUploads([
      { filename: "institutions.csv", text: institutions },
      { filename: "speakers.csv", text: speakers },
      { filename: "adjudicators.csv", text: adjudicators },
      { filename: "venues.csv", text: venues },
      { filename: "rounds.csv", text: rounds },
      { filename: "motions.csv", text: motions },
    ]);
    expect(report.ok).toBe(true);
    expect(report.files.length).toBe(6);
    expect(report.issues.filter((i) => i.severity === "error").length).toBe(0);
  });

  test("missing required columns produce errors", async () => {
    const report = validateUploads([{ filename: "institutions.csv", text: "code\nNARN\n\n" }]);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.field === "name" && i.severity === "error")).toBe(true);
  });

  test("unknown columns warn, empty required cells error with row numbers", async () => {
    const report = validateUploads([
      { filename: "venues.csv", text: "name,priority,teleport\nRoom 1,,5\n\n" }],
    );
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.field === "teleport" && i.severity === "warning")).toBe(true);
    const emptyCell = report.issues.find((i) => i.field === "priority");
    expect(emptyCell?.row).toBe(2);
    expect(emptyCell?.severity).toBe("error");
  });

  test("cross-file references are checked (institution codes, round names)", async () => {
    const badSpeakers = `name,institution,team_name
Alice Nowhere,MISSING,A

`;
    const badMotions = `rounds,reference,text
R9,Test,Some text

`;
    const report = validateUploads([
      { filename: "institutions.csv", text: institutions },
      { filename: "speakers.csv", text: badSpeakers },
      { filename: "rounds.csv", text: rounds },
      { filename: "motions.csv", text: badMotions },
    ]);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.message.includes('institution "MISSING"'))).toBe(true);
    expect(report.issues.some((i) => i.message.includes('round "R9"'))).toBe(true);
  });

  test("unsupported filenames are rejected", async () => {
    const report = validateUploads([{ filename: "payload.csv", text: "a\n1\n" }]);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.message.includes("Unsupported file"))).toBe(true);
  });

  test("missing trailing blank line is a warning and serializer always adds one", async () => {
    const text = "name,priority\nRoom 1,5";
    const report = validateUploads([{ filename: "venues.csv", text }]);
    expect(report.ok).toBe(true);
    expect(report.issues.some((i) => i.message.includes("blank line"))).toBe(true);
    const out = serializeCsv(["name", "priority"], [["Room 1", "5"]]);
    expect(out.endsWith("\n\n")).toBe(true);
  });

  test("duplicate rows within a file warn", async () => {
    const dupe = `name,priority
Room 1,5
Room 1,5

`;
    const report = validateUploads([{ filename: "venues.csv", text: dupe }]);
    expect(report.issues.some((i) => i.message.includes("duplicates"))).toBe(true);
  });

  test("serializeCsv escapes commas and quotes", async () => {
    const out = serializeCsv(["text"], [['He said "no", twice']]);
    const reparsed = parseCsv(out);
    expect(reparsed.rows[0]![0]).toBe('He said "no", twice');
  });
});
