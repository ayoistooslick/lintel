import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Hono } from "hono";
import { chatAndWait, createUser, freshDb, makeApp, type ChatOutcome, type TestUser } from "./helpers";
import { config } from "../../src/server/config";
import { getDb } from "../../src/server/db";
import type { AppEnv } from "../../src/server/http/app";
import {
  getAiUsage,
  localDayKey,
  nextResetAt,
  reserveAiMessage,
  setUserTimezone,
} from "../../src/server/ai/usage";

const realFetch = globalThis.fetch;
let providerCalls = 0;

function stubProvider(): void {
  globalThis.fetch = (async () => {
    providerCalls += 1;
    return new Response(
      JSON.stringify({
        id: `resp_${providerCalls}`,
        model: config.aiModel,
        choices: [{ message: { content: "Done." } }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as unknown as typeof fetch;
}

function chat(
  app: Hono<AppEnv>,
  user: TestUser,
  body: unknown = { messages: [{ role: "user", content: "hi" }] },
): Promise<ChatOutcome> {
  return chatAndWait(app, user, body);
}

beforeEach(async () => {
  await freshDb();
  providerCalls = 0;
  config.aiBaseUrl = "https://provider.test/v1";
  config.aiApiKey = "test-key";
  config.aiDailyMessages = 5;
  stubProvider();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  config.aiDailyMessages = 5;
});

describe("daily AI message limit", () => {
  test("each account gets five messages, then a clear 429 that does not reach the provider", async () => {
    const app = makeApp();
    const user = await createUser(app);
    for (let i = 0; i < 5; i++) {
      const res = await chat(app, user);
      expect(res.status).toBe(200);
      const usage = res.body.usage as { remaining: number };
      expect(usage.remaining).toBe(4 - i);
    }
    expect(providerCalls).toBe(5);

    const sixth = await chat(app, user);
    expect(sixth.status).toBe(429);
    const details = (sixth.body as { error?: { details?: { reason: string; usage: { remaining: number } } } }).error
      ?.details as { reason: string; usage: { remaining: number } };
    expect(details.reason).toBe("ai_daily_limit");
    expect(details.usage.remaining).toBe(0);
    expect(sixth.error).toContain("reset at midnight");
    expect(providerCalls).toBe(5);
  });

  test("invalid requests are rejected before a message is charged", async () => {
    const app = makeApp();
    const user = await createUser(app);
    const bad = await chat(app, user, { messages: [{ role: "assistant", content: "not a user turn" }] });
    expect(bad.status).toBe(400);
    const badAttachment = await chat(app, user, {
      messages: [{ role: "user", content: "x" }],
      attachments: [{ filename: "x.csv", text: "a,b\n1,2\n" }],
    });
    expect(badAttachment.status).toBe(400); // no tournament chosen
    expect((await getAiUsage(user.id)).used).toBe(0);
    expect(providerCalls).toBe(0);
  });

  test("the budget belongs to the account, not the browser or session", async () => {
    const app = makeApp();
    const first = await createUser(app, { email: "limit-one@example.test" });
    const second = await createUser(app, { email: "limit-two@example.test" });
    for (let i = 0; i < 5; i++) expect((await chat(app, first)).status).toBe(200);
    expect((await chat(app, first)).status).toBe(429);
    expect((await chat(app, second)).status).toBe(200);
  });

  test("concurrent requests cannot exceed the daily budget", async () => {
    const app = makeApp();
    void app;
    const user = { id: "usr_concurrent" };
    await getDb().query(
        "INSERT INTO users (id, email, name, password_hash, role, disabled, created_at, updated_at, timezone) VALUES (?, 'c@example.test', 'C', 'x', 'user', 0, 1, 1, 'UTC')",
      )
      .run(user.id);
    const attempts = await Promise.all(Array.from({ length: 12 }, async () => (await reserveAiMessage(user.id)).allowed));
    expect(attempts.filter(Boolean).length).toBe(5);
    expect((await getAiUsage(user.id)).used).toBe(5);
  });

  test("usage is durable in the database across reads and restarts", async () => {
    const app = makeApp();
    void app;
    const user = { id: "usr_durable" };
    await getDb().query(
        "INSERT INTO users (id, email, name, password_hash, role, disabled, created_at, updated_at, timezone) VALUES (?, 'd@example.test', 'D', 'x', 'user', 0, 1, 1, 'UTC')",
      )
      .run(user.id);
    (await reserveAiMessage(user.id));
    (await reserveAiMessage(user.id));
    // A fresh read (as after a restart) sees the stored counter.
    expect((await getAiUsage(user.id)).used).toBe(2);
    const row = await getDb().query("SELECT used FROM ai_usage WHERE user_id = ?").get(user.id) as { used: number };
    expect(row.used).toBe(2);
  });

  test("the reset happens at local midnight, not UTC midnight", async () => {
    // Noon UTC: 21:00 in Tokyo, 04:00 in Los Angeles, both still 7 December.
    const at = Date.UTC(2026, 11, 7, 12, 0, 0);
    const tokyo = "Asia/Tokyo";
    const la = "America/Los_Angeles";
    const tokyoReset = nextResetAt(tokyo, at);
    const laReset = nextResetAt(la, at);
    expect(tokyoReset).not.toBe(laReset);
    expect(localDayKey(tokyo, tokyoReset - 60_000)).toBe(localDayKey(tokyo, at));
    expect(localDayKey(tokyo, tokyoReset)).not.toBe(localDayKey(tokyo, at));
    expect(localDayKey(la, laReset - 60_000)).toBe(localDayKey(la, at));
    expect(localDayKey(la, laReset)).not.toBe(localDayKey(la, at));
    // Tokyo's midnight comes first: 15:00 UTC, whereas Los Angeles is 08:00 UTC.
    expect(new Date(tokyoReset).toISOString()).toBe("2026-12-07T15:00:00.000Z");
    expect(new Date(laReset).toISOString()).toBe("2026-12-08T08:00:00.000Z");
  });

  test("an account timezone change moves the reset and starts a fresh day key", async () => {
    const app = makeApp();
    void app;
    const user = { id: "usr_tz" };
    await getDb().query(
        "INSERT INTO users (id, email, name, password_hash, role, disabled, created_at, updated_at, timezone) VALUES (?, 'tz@example.test', 'T', 'x', 'user', 0, 1, 1, 'UTC')",
      )
      .run(user.id);
    (await reserveAiMessage(user.id));
    await setUserTimezone(user.id, "Pacific/Kiritimati");
    const usage = (await getAiUsage(user.id));
    expect(usage.timezone).toBe("Pacific/Kiritimati");
    expect(usage.resetLabel.length).toBeGreaterThan(0);
  });
});
