import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  api,
  chatAndWait,
  createUser,
  freshDb,
  makeApp,
  waitForOperation,
  type ChatOutcome,
  type TestUser,
} from "./helpers";
import { config } from "../../src/server/config";
import { createInstanceRow, getInstance } from "../../src/server/instances/service";
import { getDb } from "../../src/server/db";
import { newId } from "../../src/server/lib/ids";
import type { Hono } from "hono";
import type { AppEnv } from "../../src/server/http/app";

async function runningInstance(userId: string, slug: string) {
  const instance = await createInstanceRow({
    userId,
    name: "Chat Tourn",
    slug,
    version: config.defaultTabbycatVersion,
    rounds: 4,
    dir: `/tmp/ai-${slug}`,
  });
  await getDb().query("UPDATE instances SET status = 'running', pid = 4242, health_status = 'healthy' WHERE id = ?")
    .run(instance.id);
  return (await getInstance(instance.id))!;
}

/**
 * Stub the globals so no real provider is contacted. Tests below intentionally
 * cover the agent machinery and route guards; actual provider behaviour is not
 * mocked beyond the OpenAI-compatible response shape.
 */
type FakeResponse =
  | { content: string; toolCalls?: { name: string; args: unknown }[] }
  | { error: number; body: string };

let providerQueue: FakeResponse[] = [];
let providerCalls = 0;
let capturedBodies: { messages?: unknown; tools?: unknown; model?: unknown }[] = [];

const realFetch = globalThis.fetch;

function installProviderStub(): void {
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    providerCalls += 1;
    if (typeof init?.body === "string") {
      capturedBodies.push(JSON.parse(init.body) as { messages?: unknown; tools?: unknown; model?: unknown });
    }
    const spec = providerQueue.shift();
    if (!spec) throw new Error("provider stub queue empty");
    if ("error" in spec) {
      return new Response(spec.body, { status: spec.error, headers: { "content-type": "application/json" } });
    }
    const payload = {
      choices: [
        {
          message: {
            content: spec.content,
            ...(spec.toolCalls
              ? {
                  tool_calls: spec.toolCalls.map((c, i) => ({
                    id: `call_${i}`,
                    function: { name: c.name, arguments: JSON.stringify(c.args) },
                  })),
                }
              : {}),
          },
        },
      ],
    };
    return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

const InitialAiConfig = { key: config.aiApiKey, base: config.aiBaseUrl };

beforeEach(async () => {
  await freshDb();
  providerQueue = [];
  providerCalls = 0;
  capturedBodies = [];
  // Tests stub the provider itself, so the gate must accept the fake endpoint.
  config.aiBaseUrl = "https://provider.test/v1";
  config.aiApiKey = "test-key";
  installProviderStub();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  config.aiBaseUrl = InitialAiConfig.base;
  config.aiApiKey = InitialAiConfig.key;
});

async function chat(app: Hono<AppEnv>, user: TestUser, body: unknown): Promise<ChatOutcome> {
  return chatAndWait(app, user, body);
}

describe("ai assistant", () => {
  test("the endpoint requires sign-in", async () => {
    const app = makeApp();
    const res = await app.request("/api/ai/chat", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "10.5.1.1" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(401);
    expect(providerCalls).toBe(0);
  });

  test("it refuses politely when no provider is configured", async () => {
    const app = makeApp();
    const user = await createUser(app);
    const previous = config.aiBaseUrl;
    config.aiBaseUrl = "";
    try {
      const res = await chat(app, user, { messages: [{ role: "user", content: "hi" }] });
      expect(res.status).toBe(503);
      expect(res.errorKind).toBe("service_unavailable");
      expect(res.error).toContain("LINTEL_AI_BASE_URL");
    } finally {
      config.aiBaseUrl = previous;
    }
  });

  test("a hosted provider without an API key reports itself as not configured", async () => {
    const app = makeApp();
    const user = await createUser(app);
    config.aiApiKey = "";
    const status = await api(app, "GET", "/api/ai/status", { user });
    expect(status.status).toBe(200);
    const body = (await status.json()) as { available: boolean; note: string };
    expect(body.available).toBe(false);
    expect(body.note).toContain("LINTEL_AI_API_KEY");
  });

  test("a hosted provider without an API key reports itself as not configured", async () => {
    const app = makeApp();
    const user = await createUser(app);
    const previous = { base: config.aiBaseUrl, key: config.aiApiKey };
    config.aiBaseUrl = "https://openrouter.ai/api/v1"; // hosted: key required
    config.aiApiKey = "";
    try {
      const status = await api(app, "GET", "/api/ai/status", { user });
      expect(status.status).toBe(200);
      const body = (await status.json()) as { available: boolean; note: string };
      expect(body.available).toBe(false);
      expect(body.note).toContain("LINTEL_AI_API_KEY");
    } finally {
      config.aiBaseUrl = previous.base;
      config.aiApiKey = previous.key;
    }
  });

  test("provider outages become honest, actionable messages", async () => {
    const app = makeApp();
    const user = await createUser(app);
    providerQueue.push({ error: 502, body: JSON.stringify({ error: "upstream" }) });
    const res = await chat(app, user, { messages: [{ role: "user", content: "hi" }] });
    expect(res.status).toBe(503);
    expect(res.errorKind).toBe("provider");
    expect(res.error).toContain("AI provider");
  });

  test("tools run against the user's real tournaments and report steps", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: `ai-${newId("a").slice(2)}@example.test` });
    await runningInstance(user.id, "ai-visible-tourn");

    providerQueue.push(
      { content: "", toolCalls: [{ name: "find_tournaments", args: {} }] },
      { content: "You have one tournament: Chat Tourn (ai-visible-tourn), currently running.", toolCalls: [] },
    );

    const res = await chat(app, user, { messages: [{ role: "user", content: "List my tournaments" }] });
    expect(res.status).toBe(200);
    expect(providerCalls).toBe(2);
    expect(res.steps.length).toBe(1);
    expect(res.steps[0]!.tool).toBe("find_tournaments");
    expect(res.steps[0]!.ok).toBe(true);
    expect(res.reply).toContain("ai-visible-tourn");

    // The tool result must have been visible to the model as a tool message.
    const secondRequest = capturedBodies[1] as {
      messages: { role: string; content: string; tool_calls?: { id: string; type: string }[] }[];
    };
    const toolIndex = secondRequest.messages.findIndex(
      (m) => m.role === "tool" && m.content.includes("ai-visible-tourn"),
    );
    expect(toolIndex).toBeGreaterThan(0);
    // OpenAI-compatible providers reject an orphan tool result: the assistant
    // message immediately before it must carry the matching tool_calls.
    const assistant = secondRequest.messages[toolIndex - 1]!;
    expect(assistant.role).toBe("assistant");
    expect(assistant.tool_calls?.[0]?.id).toBe("call_0");
    expect(assistant.tool_calls?.[0]?.type).toBe("function");
    expect(capturedBodies[0]!.model).toBe(config.aiModel);
  });

  test("one user cannot point the assistant at another user's tournament", async () => {
    const app = makeApp();
    const attacker = await createUser(app, { email: "ai-attacker@example.test" });
    const owner = await createUser(app, { email: "ai-owner@example.test" });
    const instance = await runningInstance(owner.id, "ai-private-tourn");

    providerQueue.push(
      { content: "", toolCalls: [{ name: "get_tournament_status", args: { instanceId: instance.id } }] },
      { content: " responded", toolCalls: [] },
    );

    const res = await chat(app, attacker, { messages: [{ role: "user", content: `Status of ${instance.id}` }] });
    expect(res.status).toBe(200);
    // The tool refused, and the model saw the refusal instead of tournament data.
    expect(res.steps[0]!.ok).toBe(false);
    expect(res.reply).toContain("responded");

    // Direct ownership guard on the conversation binding itself:
    const direct = await chat(app, attacker, {
      instanceId: instance.id,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(direct.status).toBe(403);
  });

  test("the assistant cannot delete, restore or upgrade tournaments", async () => {
    await import("../../src/server/ai/tools").then((m) => {
      const names = m.TOOL_DEFINITIONS.map((d) => d.function.name);
      expect(names).toContain("find_tournaments");
      for (const dangerous of ["delete_instance", "restore_backup", "update_version", "reset_admin_password"]) {
        expect(names).not.toContain(dangerous);
      }
    });
  });

  test("bad model JSON and payload errors are rejected before any tool runs", async () => {
    const app = makeApp();
    const user = await createUser(app);
    const res = await chat(app, user, { messages: [{ role: "assistant", content: "no user message" }] });
    expect(res.status).toBe(400);
    expect(providerCalls).toBe(0);

    const bad = await chat(app, user, { messages: [{ role: "user", content: "x" }], attachments: [{ filename: "", size: -5 }] });
    expect(bad.status).toBe(422);
  });

  test("invalid CSV data is refused by the pipeline, never imported", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: `ai-csv-${newId("a").slice(2)}@example.test` });
    const instance = await runningInstance(user.id, "ai-csv-tourn");

    providerQueue.push(
      {
        content: "",
        toolCalls: [
          {
            name: "import_csv",
            args: {
              instanceId: instance.id,
              files: [{ kind: "teams", csv: "wrong,header\nfoo,bar\n" }],
            },
          },
        ],
      },
      { content: "I could not import that.", toolCalls: [] },
    );

    const res = await chat(app, user, { messages: [{ role: "user", content: "import teams" }] });
    expect(res.status).toBe(200);
    expect(res.steps[0]!.ok).toBe(false);

    // Nothing was written: no uploads, no import request, no job.
    const jobs = await getDb().query("SELECT COUNT(*) AS c FROM jobs WHERE type = 'setup.import'").get() as { c: number };
    expect(jobs.c).toBe(0);
    const uploads = await getDb().query("SELECT COUNT(*) AS c FROM uploads").get() as { c: number };
    expect(uploads.c).toBe(0);
  });

  test("dropping the connection and retrying does not run the same turn twice", async () => {
    const app = makeApp();
    const user = await createUser(app, { email: `ai-drop-${newId("a").slice(2)}@example.test` });
    providerQueue.push({ content: "Created the tournament.", toolCalls: [] });
    const body = {
      requestId: "req-dropped-connection",
      conversationId: "conv-drop",
      messages: [{ role: "user", content: "Create a tournament for Ottawa WSDC." }],
    };

    // The phone goes dark here: the response is never read by the client.
    const first = await api(app, "POST", "/api/ai/chat", { user, body });
    expect(first.status).toBe(202);
    const started = (await first.json()) as { operation: { id: string } };

    // Reconnecting and polling by operation id recovers the answer.
    const recovered = await waitForOperation(app, user, started.operation.id);
    expect(recovered.status).toBe("succeeded");
    expect(recovered.result?.reply).toContain("Created the tournament");
    expect(providerCalls).toBe(1);

    // Sending the same message again returns the same operation; the model is
    // not called a second time and no second tournament is created.
    const retry = await chatAndWait(app, user, body);
    expect(retry.operation?.id).toBe(started.operation.id);
    expect(providerCalls).toBe(1);

    // The conversation history can be listed to recover results missed while
    // the app was closed.
    const list = await api(app, "GET", "/api/ai/operations?conversationId=conv-drop", { user });
    expect(list.status).toBe(200);
    const listed = (await list.json()) as { operations: { id: string; status: string }[] };
    expect(listed.operations).toHaveLength(1);
    expect(listed.operations[0]!.status).toBe("succeeded");
  });

  test("the model receives CSV header expectations in its system prompt", async () => {
    const app = makeApp();
    const user = await createUser(app);
    providerQueue.push({ content: "ok", toolCalls: [] });
    await chat(app, user, { messages: [{ role: "user", content: "hi" }] });
    const first = capturedBodies[0] as { messages: { role: string; content: string }[] };
    const system = first.messages[0]!;
    expect(system.role).toBe("system");
    expect(system.content).toContain("teams: required columns");
    expect(system.content).toContain("speakers");
  });
});
