import path from "node:path";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { config } from "../config";
import { getDb, now } from "../db";
import { newId } from "../lib/ids";
import { validationFailed } from "../lib/errors";
import {
  KIND_SPECS,
  IMPORT_ITEM_KINDS,
  detectKind,
  detectKindFromHeader,
  parseCsv,
  validateUploads,
  type ImportItemKind,
} from "../setup/csv";

/**
 * Chat attachments are stored in full on the server.
 *
 * The model is given a short, deterministic summary (what kind of data each
 * file holds, its columns, row count, validation problems and a few sample
 * rows) plus an upload id. Importing then reads the original file from disk, so
 * a large teams or speakers list is never truncated, and the model never has
 * to retype rows it did not need to see.
 */

export interface StoredAttachment {
  uploadId: string;
  filename: string;
  kind: ImportItemKind | null;
  sizeBytes: number;
  rows: number;
  header: string[];
  issues: { severity: string; row?: number; field?: string; message: string }[];
  preview: string[][];
  duplicate: boolean;
  note: string;
}

function safeFilename(name: string): string {
  const base = path.basename(name).replace(/[^A-Za-z0-9._-]/g, "_");
  return base.slice(0, 120) || "upload.csv";
}

function sniffKind(header: string[]): ImportItemKind | null {
  const direct = detectKindFromHeader(header);
  if (direct) return direct;
  // Score by how many required columns are present, so an imperfect file
  // (for example exported with extra columns or different case) is still
  // recognised as the right kind.
  let best: { kind: ImportItemKind; score: number } | null = null;
  for (const kind of IMPORT_ITEM_KINDS) {
    const required = KIND_SPECS[kind].required;
    const score = required.filter((col) => header.includes(col)).length / required.length;
    if (score >= 0.75 && (!best || score > best.score)) best = { kind, score };
  }
  return best?.kind ?? null;
}

export function isChatReadable(filename: string): boolean {
  return /\.(csv|txt|md)$/i.test(filename);
}

export function isSpreadsheet(filename: string): boolean {
  return /\.(xlsx|xls|ods)$/i.test(filename);
}

/**
 * Store one attachment for an account. Returns the id the assistant can pass to
 * its import tool. The same bytes uploaded twice are reused instead of creating
 * a second copy or a second import.
 */
export function storeChatAttachment(input: {
  userId: string;
  instanceId: string;
  filename: string;
  text: string;
}): StoredAttachment {
  const filename = safeFilename(input.filename);
  if (!isChatReadable(filename)) {
    if (isSpreadsheet(filename)) {
      throw validationFailed(
        `"${filename}" is a spreadsheet. Save the sheet as CSV and attach that file instead.`,
      );
    }
    throw validationFailed(`"${filename}" is not a supported file. Attach a .csv, .txt or .md file.`);
  }
  if (input.text.includes("\u0000")) {
    throw validationFailed(`"${filename}" contains binary data, so it cannot be read as a text file.`);
  }
  const text = input.text.replace(/\r\n/g, "\n");
  if (text.trim() === "") throw validationFailed(`"${filename}" is empty.`);

  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > config.aiMaxAttachmentBytes) {
    throw validationFailed(
      `"${filename}" is ${(bytes / 1024).toFixed(0)} KB. Files attached in chat can be up to ${Math.round(config.aiMaxAttachmentBytes / 1024)} KB.`,
    );
  }

  const isCsv = filename.toLowerCase().endsWith(".csv");
  let kind: ImportItemKind | null = null;
  let header: string[] = [];
  let rows: string[][] = [];
  if (isCsv) {
    kind = detectKind(filename);
    const parsed = parseCsv(text);
    header = parsed.header;
    rows = parsed.rows;
    kind = kind ?? sniffKind(header);
    // Store the file under its kind so Tabbycat's importer can be sure what it
    // is receiving; a CSV we cannot classify is still kept for inspection.
  }

  const issues = kind
    ? validateUploads([{ filename: `${kind}.csv`, text }]).issues
    : [];
  if (!isCsv) {
    const parsed = parseCsv(text);
    header = parsed.header;
    rows = parsed.rows;
  }

  const sha256 = createHash("sha256").update(text).digest("hex");
  const existing = getDb()
    .query(
      "SELECT id, filename, path, kind, size_bytes FROM uploads WHERE user_id = ? AND instance_id = ? AND sha256 = ? LIMIT 1",
    )
    .get(input.userId, input.instanceId, sha256) as
    | { id: string; filename: string; path: string; kind: string; size_bytes: number }
    | undefined;

  const previewRows = rows.slice(0, 5).map((row) => row.map((cell) => cell.slice(0, 80)));
  if (existing) {
    const existingKind = (IMPORT_ITEM_KINDS as string[]).includes(existing.kind)
      ? (existing.kind as ImportItemKind)
      : null;
    const existingIssues = existingKind
      ? validateUploads([{ filename: `${existingKind}.csv`, text }]).issues
      : issues;
    return {
      uploadId: existing.id,
      filename: existing.filename,
      kind: existingKind,
      sizeBytes: existing.size_bytes,
      rows: rows.length,
      header,
      issues: existingIssues,
      preview: previewRows,
      duplicate: true,
      note: "This exact file was already attached earlier, so Lintel reused it instead of storing another copy.",
    };
  }

  const uploadId = newId("upl");
  const dir = path.join(config.uploadsDir, input.instanceId);
  mkdirSync(dir, { recursive: true });
  const storedName = kind ? `${kind}.csv` : filename;
  const target = path.join(dir, `${uploadId}-${kind ?? "notes"}.csv`);
  writeFileSync(target, text, "utf8");
  getDb()
    .query(
      `INSERT INTO uploads (id, user_id, instance_id, filename, path, kind, size_bytes, created_at, sha256)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(uploadId, input.userId, input.instanceId, storedName, target, kind ?? "notes", bytes, now(), sha256);

  let note = "";
  if (!kind) {
    note = isCsv
      ? "Lintel could not tell what kind of tournament data this CSV holds. Read its columns and decide, or ask the person to name it teams.csv, speakers.csv and so on."
      : "This is a notes file, not tournament data. It will not be imported unless it describes a CSV.";
  }

  return {
    uploadId,
    filename: storedName,
    kind,
    sizeBytes: bytes,
    rows: rows.length,
    header,
    issues,
    preview: previewRows,
    duplicate: false,
    note,
  };
}

/** Read a stored upload, enforcing that it belongs to this account and instance. */
export function readUploadForImport(input: {
  userId: string;
  instanceId: string;
  uploadId: string;
  /** The model may name the kind when a CSV's header was not recognised. */
  kind?: ImportItemKind;
}): { uploadId: string; filename: string; kind: ImportItemKind; text: string } {
  const row = getDb()
    .query("SELECT id, filename, path, kind, instance_id, user_id FROM uploads WHERE id = ?")
    .get(input.uploadId) as
    | { id: string; filename: string; path: string; kind: string; instance_id: string; user_id: string }
    | undefined;
  if (!row || row.user_id !== input.userId || row.instance_id !== input.instanceId) {
    throw validationFailed("That file is not attached to this tournament. Attach it again and retry.");
  }
  const effectiveKind = input.kind ?? ((IMPORT_ITEM_KINDS as string[]).includes(row.kind) ? (row.kind as ImportItemKind) : null);
  if (!effectiveKind) {
    throw validationFailed(
      `Lintel does not know what kind of data "${row.filename}" contains. Read its columns, decide which kind it is, and pass that kind when importing it.`,
    );
  }
  if (!existsSync(row.path)) {
    throw validationFailed(`The stored copy of "${row.filename}" is missing. Attach the file again.`);
  }
  const text = readFileSync(row.path, "utf8");
  return { uploadId: row.id, filename: `${effectiveKind}.csv`, kind: effectiveKind, text };
}
