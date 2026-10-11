import { Database } from "bun:sqlite";
import { config } from "../config";
import { PostgresCompat } from "./postgresCompat";

let db: Database | PostgresCompat | null = null;

export function getDb(): Database | PostgresCompat {
  if (db) return db;
  const metadataUrl = process.env.LINTEL_METADATA_DATABASE_URL;
  if (metadataUrl) {
    db = new PostgresCompat(metadataUrl);
    db.repairIntegerColumns();
    return db;
  }
  db = new Database(config.dbPath, { create: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA synchronous = NORMAL;");
  return db;
}

export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}

/** Open an arbitrary SQLite database (e.g. an instance's Tabbycat database). */
export function openSqlite(path: string): Database {
  const handle = new Database(path, { readonly: true });
  return handle;
}

export type Row = Record<string, unknown>;

export function now(): number {
  return Date.now();
}

export function json(value: unknown): string {
  return JSON.stringify(value ?? null);
}

export function parseJson<T>(value: string | null | undefined, fallback: T): T {
  if (value === null || value === undefined || value === "") return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}
