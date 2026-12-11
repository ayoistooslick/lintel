/**
 * Minimal RFC-4180 CSV parser (quotes, embedded commas/newlines, CRLF).
 *
 * Kept separate from the importer compatibility definitions so both the check
 * and the importer use exactly the same reading of a file.
 */
export interface ParsedCsv {
  header: string[];
  rows: string[][];
}

export function parseCsv(text: string): ParsedCsv {
  const rows: string[][] = [];
  let field = "";
  let row: string[] = [];
  let inQuotes = false;
  const src = text.replace(/^\uFEFF/, "");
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
  // Drop fully-empty rows (the "must end with a blank line" rule).
  const nonEmpty = rows.filter((cells) => cells.some((cell) => cell.trim() !== ""));
  if (nonEmpty.length === 0) return { header: [], rows: [] };
  const header = nonEmpty[0]!.map((heading) => heading.trim().toLowerCase());
  return { header, rows: nonEmpty.slice(1) };
}

/**
 * Serialize rows back to CSV for the anorak importer. Values are quoted when
 * needed, and a trailing blank line is always appended because Tabbycat's
 * importer requires it.
 */
export function serializeCsv(header: string[], rows: string[][]): string {
  const escape = (value: string) => (/[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
  const lines = [header.map(escape).join(",")];
  for (const row of rows) lines.push(row.map(escape).join(","));
  return lines.join("\n") + "\n\n";
}
