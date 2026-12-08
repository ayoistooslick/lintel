import { getDb } from "../../src/server/db";
import { runMigrations } from "../../src/server/db/migrate";
import { hashPassword } from "../../src/server/lib/crypto";
import { newId } from "../../src/server/lib/ids";
import { createApp } from "../../src/server/http/app";
import type { Hono } from "hono";
import type { AppEnv } from "../../src/server/http/app";

export function freshDb(): void {
  runMigrations();
  const db = getDb();
  for (const table of [
    "job_events",
    "jobs",
    "setup_requests",
    "uploads",
    "backups",
    "maintenance_tasks",
    "schedules",
    "sessions",
    "audit_events",
    "ai_usage",
    "ai_replies",
    "instances",
    "users",
  ]) {
    db.query(`DELETE FROM ${table}`).run();
  }
}

export interface TestUser {
  id: string;
  email: string;
  cookie: string;
  role: "user" | "admin";
}

export async function createUser(
  app: Hono<AppEnv>,
  opts: { email?: string; password?: string; role?: "user" | "admin" } = {},
): Promise<TestUser> {
  const email = opts.email ?? `user-${newId("u").slice(2)}@example.test`;
  const password = opts.password ?? "hunter2hunter2";
  const res = await app.request("/api/auth/register", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-forwarded-for": `10.8.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}`,
    },
    body: JSON.stringify({ email, name: "Test User", password }),
  });
  if (res.status !== 201) {
    throw new Error(`register failed: ${res.status} ${await res.text()}`);
  }
  const setCookie = res.headers.get("set-cookie") ?? "";
  const cookie = setCookie.split(";")[0]!;
  const body = (await res.json()) as { user: { id: string; role: "user" | "admin" } };
  if (opts.role && opts.role !== body.user.role) {
    getDb().query("UPDATE users SET role = ? WHERE id = ?").run(opts.role, body.user.id);
  }
  return { id: body.user.id, email, cookie, role: opts.role ?? body.user.role };
}

export function makeApp(): Hono<AppEnv> {
  return createApp();
}

export async function api(
  app: Hono<AppEnv>,
  method: string,
  path: string,
  opts: { body?: unknown; user?: TestUser; headers?: Record<string, string> } = {},
): Promise<Response> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  if (opts.user) headers["cookie"] = opts.user.cookie;
  // Unique caller identity per request unless a test pins one, so in-process
  // rate-limit buckets do not leak between tests.
  if (!headers["x-forwarded-for"]) headers["x-forwarded-for"] = `10.9.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}`;
  return app.request(path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
}

export function insertUserDirect(email: string, role: "user" | "admin" = "user"): string {
  const id = newId("usr");
  getDb()
    .query(
      `INSERT INTO users (id, email, name, password_hash, role, disabled, created_at, updated_at)
       VALUES (?, ?, 'Direct', ?, ?, 0, ?, ?)`,
    )
    .run(id, email, hashPassword("password12345"), role, Date.now(), Date.now());
  return id;
}
