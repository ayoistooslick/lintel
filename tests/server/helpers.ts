import { getDb } from "../../src/server/db";
import { runMigrations } from "../../src/server/db/migrate";
import { ensurePlans, getPlan } from "../../src/server/billing/service";
import { hashPassword } from "../../src/server/lib/crypto";
import { newId } from "../../src/server/lib/ids";
import { createApp } from "../../src/server/http/app";
import type { Hono } from "hono";
import type { AppEnv } from "../../src/server/http/app";
import type { AiOperationDto } from "../../src/shared/types";

/**
 * Empty every application table between tests. PostgreSQL is the only store,
 * so this is the same database the running server uses.
 */
export async function freshDb(): Promise<void> {
  assertTestDatabase();
  await runMigrations();
  const db = getDb();
  for (const table of [
    "notification_deliveries",
    "push_subscriptions",
    "notification_preferences",
    "instance_expiry_reminders",
    "ai_operation_calls",
    "ai_operations",
    "job_events",
    "jobs",
    "setup_requests",
    "uploads",
    "backups",
    "maintenance_tasks",
    "schedules",
    "sessions",
    "auth_tokens",
    "audit_events",
    "ai_usage",
    "ai_replies",
    "instances",
    "invitations",
    "onboarding_progress",
    "billing_payments",
    "billing_webhook_events",
    "billing_subscriptions",
    "billing_plans",
    "users",
  ]) {
    await db.run(`DELETE FROM ${table}`);
  }
}

export function assertTestDatabase(): void {
  const url = process.env.LINTEL_TEST_DATABASE_URL ?? "";
  if (!url || process.env.LINTEL_TEST_DATABASE_CONFIRM !== "1") {
    throw new Error("Refusing to delete application data without a dedicated test database.");
  }
  const name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
  if (!/(^|[_-])test([_-]|$)/i.test(name)) {
    throw new Error(`Refusing to delete data in non-test database "${name}".`);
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
  opts: { email?: string; password?: string; role?: "user" | "admin"; plan?: "free" | "weekly" | "monthly" } = {},
): Promise<TestUser> {
  const email = opts.email ?? `user-${newId("u").slice(2)}@example.test`;
  const password = opts.password ?? "hunter2hunter2";
  const res = await app.request("/api/auth/register", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-forwarded-for": `10.8.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}`,
    },
    body: JSON.stringify({ email, name: "Test User", password, plan: opts.plan }),
  });
  if (res.status !== 201) {
    throw new Error(`register failed: ${res.status} ${await res.text()}`);
  }
  const setCookie = res.headers.get("set-cookie") ?? "";
  const cookie = setCookie.split(";")[0]!;
  const body = (await res.json()) as { user: { id: string; role: "user" | "admin" } };
  // Test accounts behave like accounts that finished email verification, so
  // existing feature tests exercise the normal authenticated API.
  await getDb().run(
    "UPDATE users SET email_verified_at = COALESCE(email_verified_at, created_at) WHERE id = ?",
    body.user.id,
  );
  if (opts.role && opts.role !== body.user.role) {
    await getDb().run("UPDATE users SET role = ? WHERE id = ?", opts.role, body.user.id);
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
  if (!headers["x-forwarded-for"]) {
    headers["x-forwarded-for"] = `10.9.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}`;
  }
  return app.request(path, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
}

/**
 * Send a chat message and wait for its durable operation to settle.
 *
 * The route answers 202 as soon as the operation is recorded; the turn runs in
 * the background. These helpers keep the older test expectations (a reply, its
 * steps, a status that reflects provider failures) meaningful.
 */
export interface ChatOutcome {
  /** 202 accepted, or the error status from the route itself. */
  status: number;
  operation: AiOperationDto | null;
  reply: string | null;
  steps: { tool: string; summary: string; ok: boolean }[];
  attachments: { filename: string; rows: number; kind: string | null }[];
  error: string | null;
  errorKind: string | null;
  /** The first response body, including usage at the moment of acceptance. */
  body: { usage?: unknown; error?: { code: string; message: string } };
}

export async function waitForOperation(
  app: Hono<AppEnv>,
  user: TestUser,
  operationId: string,
  timeoutMs = 15_000,
): Promise<AiOperationDto> {
  const deadline = Date.now() + timeoutMs;
  let last: AiOperationDto | null = null;
  while (Date.now() < deadline) {
    const res = await api(app, "GET", `/api/ai/operations/${operationId}`, { user });
    if (res.status === 200) {
      const body = (await res.json()) as { operation: AiOperationDto };
      last = body.operation;
      if (last.status !== "queued" && last.status !== "running") return last;
    }
    await Bun.sleep(25);
  }
  if (last) return last;
  throw new Error(`operation ${operationId} did not settle in ${timeoutMs}ms`);
}

export async function chatAndWait(
  app: Hono<AppEnv>,
  user: TestUser,
  body: unknown,
): Promise<ChatOutcome> {
  const res = await api(app, "POST", "/api/ai/chat", { user, body });
  const payload = (await res.json().catch(() => ({}))) as ChatOutcome["body"] & {
    operation?: AiOperationDto;
  };
  if (!res.ok || !payload.operation) {
    return {
      status: res.status,
      operation: null,
      reply: null,
      steps: [],
      attachments: [],
      error: payload.error?.message ?? null,
      errorKind: payload.error?.code ?? null,
      body: payload,
    };
  }
  const operation = await waitForOperation(app, user, payload.operation.id);
  const result = operation.result;
  return {
    // A provider failure keeps its old meaning: the request could not be served.
    status:
      operation.status === "succeeded"
        ? 200
        : operation.errorKind === "provider" || operation.errorKind === "timeout"
          ? 503
          : 200,
    operation,
    reply: result?.reply ?? null,
    steps: operation.steps,
    attachments: result?.attachments ?? [],
    error: operation.error,
    errorKind: operation.errorKind,
    body: payload,
  };
}

export async function activateSubscription(
  user: TestUser,
  currency: "USD" | "NGN" = "NGN",
): Promise<void> {
  await ensurePlans();
  const plan = await getPlan(currency);
  const ts = Date.now();
  const periodEnd = ts + 30 * 24 * 60 * 60 * 1000;
  await getDb().run(
    `INSERT INTO billing_subscriptions
      (id, user_id, plan_id, currency, amount_minor, status, current_period_start, current_period_end, next_payment_date, cancel_at_period_end, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, 0, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET
       plan_id = excluded.plan_id,
       currency = excluded.currency,
       amount_minor = excluded.amount_minor,
       status = 'active',
       current_period_start = excluded.current_period_start,
       current_period_end = excluded.current_period_end,
       next_payment_date = excluded.next_payment_date,
       updated_at = excluded.updated_at`,
    `sub_${user.id}`,
    user.id,
    plan.id,
    currency,
    plan.amount_minor,
    ts,
    periodEnd,
    periodEnd,
    ts,
    ts,
  );
}

export async function insertUserDirect(email: string, role: "user" | "admin" = "user"): Promise<string> {
  const id = newId("usr");
  await getDb().run(
    `INSERT INTO users (id, email, name, password_hash, role, disabled, created_at, updated_at, email_verified_at, account_status)
     VALUES (?, ?, 'Direct', ?, ?, 0, ?, ?, ?, 'active')`,
    id,
    email,
    hashPassword("password12345"),
    role,
    Date.now(),
    Date.now(),
    Date.now(),
  );
  return id;
}
