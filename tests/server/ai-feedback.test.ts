import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { api, createUser, freshDb, makeApp } from "./helpers";
import { config } from "../../src/server/config";
import { getDb } from "../../src/server/db";
import { recordAiReply } from "../../src/server/ai/usage";

const realFetch = globalThis.fetch;
let feedbackBodies: string[] = [];
let feedbackStatus = 200;

beforeEach(async () => {
  await freshDb();
  feedbackBodies = [];
  feedbackStatus = 200;
  config.aiBaseUrl = "https://coarena.test/v1";
  config.aiApiKey = "feedback-test-key";
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes("feedback")) {
      feedbackBodies.push(typeof init?.body === "string" ? init.body : "");
      return new Response(JSON.stringify({ ok: feedbackStatus < 300 }), { status: feedbackStatus });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  feedbackStatus = 200;
});

describe("AI reply feedback", () => {
  test("only the account that received a reply can rate it", async () => {
    const app = makeApp();
    const owner = await createUser(app, { email: "feedback-owner@example.test" });
    const other = await createUser(app, { email: "feedback-other@example.test" });
    await recordAiReply(owner.id, "resp_owned", config.aiModel);

    const denied = await api(app, "POST", "/api/ai/feedback", {
      user: other,
      body: { requestId: "resp_owned", rating: "up" },
    });
    expect(denied.status).toBe(403);

    const accepted = await api(app, "POST", "/api/ai/feedback", {
      user: owner,
      body: { requestId: "resp_owned", rating: "down", tags: ["wrong"], note: "Wrong tournament." },
    });
    expect(accepted.status).toBe(200);
    const body = (await accepted.json()) as { forwarded: boolean };
    expect(body.forwarded).toBe(true);

    const sent = JSON.parse(feedbackBodies[0]!) as Record<string, unknown>;
    expect(sent.request_id).toBe("resp_owned");
    expect(sent.rating).toBe("down");
    expect(sent.tags).toEqual(["wrong"]);
    // Nothing about the account or a tournament is sent to the provider.
    expect(JSON.stringify(sent)).not.toContain(owner.email);
    expect(JSON.stringify(sent)).not.toContain("instance");
    expect(Object.keys(sent).sort()).toEqual(["note", "rating", "request_id", "tags"]);

    const stored = await getDb().query("SELECT rating FROM ai_replies WHERE request_id = ?").get("resp_owned") as {
      rating: string;
    };
    expect(stored.rating).toBe("down");
  });

  test("a provider failure does not break the assistant or lose the local rating", async () => {
    const app = makeApp();
    const user = await createUser(app);
    await recordAiReply(user.id, "resp_saved", config.aiModel);
    feedbackStatus = 500;
    const res = await api(app, "POST", "/api/ai/feedback", {
      user,
      body: { requestId: "resp_saved", rating: "up" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { saved: boolean; forwarded: boolean; message: string };
    expect(body.saved).toBe(true);
    expect(body.forwarded).toBe(false);
    expect(body.message).toContain("saved in Lintel");
    const stored = await getDb().query("SELECT rating FROM ai_replies WHERE request_id = ?").get("resp_saved") as {
      rating: string;
    };
    expect(stored.rating).toBe("up");
  });

  test("ratings for replies Lintel never saw are rejected", async () => {
    const app = makeApp();
    const user = await createUser(app);
    const res = await api(app, "POST", "/api/ai/feedback", {
      user,
      body: { requestId: "made-up-id", rating: "up" },
    });
    expect(res.status).toBe(403);
    expect(feedbackBodies.length).toBe(0);
  });
});
