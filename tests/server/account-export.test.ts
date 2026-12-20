import { beforeEach, describe, expect, test } from "bun:test";
import { getDb } from "../../src/server/db";
import { createApp } from "../../src/server/http/app";
import { api, createUser, freshDb } from "./helpers";

describe("account data export", () => {
  beforeEach(async () => {
    await freshDb();
  });

  test("requires an authenticated account", async () => {
    const response = await createApp().request("/api/account/export");
    expect(response.status).toBe(401);
  });

  test("exports only the signed-in account's data and excludes credentials", async () => {
    const app = createApp();
    const owner = await createUser(app, { email: "export-owner@example.test" });
    const other = await createUser(app, { email: "export-other@example.test" });
    const db = getDb();
    const now = Date.now();

    await db.run(
      "UPDATE users SET name = ?, timezone = ? WHERE id = ?",
      "Export Owner",
      "Africa/Lagos",
      owner.id,
    );
    await db.run(
      `INSERT INTO ai_usage (user_id, local_day, used, updated_at)
       VALUES (?, '2026-12-20', 3, ?), (?, '2026-12-20', 9, ?)`,
      owner.id,
      now,
      other.id,
      now,
    );
    await db.run(
      `INSERT INTO notification_preferences (
         user_id, enabled, tournament_updates, deployment_failures, ai_replies,
         expiry_reminders, billing_events, account_errors, updated_at
       ) VALUES (?, 1, 1, 1, 1, 1, 1, 1, ?)`,
      owner.id,
      now,
    );

    const response = await api(app, "GET", "/api/account/export", { user: owner });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("content-disposition")).toMatch(
      /^attachment; filename="lintel-account-\d{4}-\d{2}-\d{2}\.json"$/,
    );
    expect(response.headers.get("cache-control")).toContain("no-store");

    const data = (await response.json()) as {
      account: { id: string; email: string; name: string; timezone: string };
      aiUsage: { local_day: string; used: number }[];
      notificationPreferences: { enabled: boolean } | null;
      sessions: { id: string; user_agent: string }[];
      exclusions: string[];
    };
    expect(data.account).toMatchObject({
      id: owner.id,
      email: owner.email,
      name: "Export Owner",
      timezone: "Africa/Lagos",
    });
    expect(data.aiUsage).toEqual([expect.objectContaining({ local_day: "2026-12-20", used: 3 })]);
    expect(data.notificationPreferences?.enabled).toBe(true);
    expect(data.sessions.length).toBeGreaterThan(0);
    expect(data.sessions[0]).not.toHaveProperty("token_hash");
    expect(data.exclusions.join(" ")).toContain("Tournament database contents");

    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain(other.email);
    expect(serialized).not.toContain("password_hash");
    expect(serialized).not.toContain("token_hash");
    expect(serialized).not.toContain(owner.cookie);
  });
});
