import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { api, createUser, freshDb, makeApp } from "./helpers";
import { config } from "../../src/server/config";
import { COARENA_FREE_MODELS } from "../../src/server/ai/models";
import { beginOperation } from "../../src/server/ai/operations";
import { TOOL_DEFINITIONS } from "../../src/server/ai/tools";
import { createInstanceRow } from "../../src/server/instances/service";
import { getDb } from "../../src/server/db";


const MESSAGES = [{ role: "user" as const, content: "Prepare the tournament." }];

const original = {
  baseUrl: config.aiBaseUrl,
  apiKey: config.aiApiKey,
  model: config.aiModel,
  fallbacks: [...config.aiFallbackModels],
  stream: config.aiStream,
};

beforeEach(async () => {
  await freshDb();
});

afterEach(() => {
  config.aiBaseUrl = original.baseUrl;
  config.aiApiKey = original.apiKey;
  config.aiModel = original.model;
  config.aiFallbackModels = [...original.fallbacks];
  config.aiStream = original.stream;
});

describe("assistant upgrade endpoints and tool catalog", () => {
  test("status reports only the free model chain and streams", async () => {
    config.aiBaseUrl = "https://coarena.ai/api/v1";
    config.aiApiKey = "test-key";
    config.aiModel = "gpt-6-2-sol";
    config.aiFallbackModels = ["gpt-6-1-sol", "gpt-6-1-terra", "gpt-6-luna"];
    config.aiStream = true;

    const app = makeApp();
    const user = await createUser(app, { email: "ai-status@example.test" });
    const res = await api(app, "GET", "/api/ai/status", { user });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      available: boolean;
      model: string;
      fallbackModels: string[];
      models: string[];
      streaming: boolean;
    };
    expect(body.available).toBe(true);
    expect(body.model).toBe("gpt-6-2-sol");
    expect(body.fallbackModels).toEqual(["gpt-6-1-sol", "gpt-6-1-terra", "gpt-6-luna"]);
    expect(body.models.every((model) => (COARENA_FREE_MODELS as readonly string[]).includes(model))).toBe(true);
    expect(body.streaming).toBe(true);
  });

  test("the catalog exposes real participant, round, motion, draw and recommendation actions", async () => {
    const byName = new Map(TOOL_DEFINITIONS.map((def) => [def.function.name, def]));
    for (const name of [
      "create_tournament",
      "add_institutions",
      "add_teams",
      "add_adjudicators",
      "save_venues",
      "list_participants",
      "create_round",
      "save_motion",
      "delete_motion",
      "release_motions",
      "mark_round_available",
      "create_draw",
      "publish_draw",
      "list_standings",
      "get_recommendations",
    ]) {
      expect(byName.has(name)).toBe(true);
    }
    // Destructive tools require explicit confirmation in their schema.
    for (const name of ["delete_institution", "delete_team", "delete_adjudicator", "delete_venue"]) {
      const schema = byName.get(name)!.function.parameters as {
        required?: string[];
        properties?: Record<string, unknown>;
      };
      expect(schema.required ?? []).toContain("confirm");
      expect(schema.properties).toHaveProperty("confirm");
    }
    // Instance-level destructive operations stay out of the model's reach.
    for (const forbidden of ["delete_instance", "restore_backup", "update_version", "reset_admin_password"]) {
      expect(byName.has(forbidden)).toBe(false);
    }
  });

  test("tournament context is owner-only and never invents data while an instance is unavailable", async () => {
    const app = makeApp();
    const owner = await createUser(app, { email: "ctx-owner@example.test" });
    const other = await createUser(app, { email: "ctx-other@example.test" });
    const slug = `ctx-${Math.random().toString(36).slice(2, 10)}`;
    const instance = await createInstanceRow({
      userId: owner.id,
      name: "Context Cup",
      slug,
      version: config.defaultTabbycatVersion,
      rounds: 1,
      dir: `/tmp/ctx-${slug}`,
    });
    await getDb().run("UPDATE instances SET status = 'deploying' WHERE id = ?", instance.id);

    const forbidden = await api(app, "GET", `/api/ai/context?instanceId=${instance.id}`, { user: other });
    expect(forbidden.status).toBe(403);

    const own = await api(app, "GET", `/api/ai/context?instanceId=${instance.id}`, { user: owner });
    expect(own.status).toBe(200);
    const body = (await own.json()) as {
      instance: { id: string; name: string };
      overview: unknown;
      recommendations: unknown[];
    };
    expect(body.instance.id).toBe(instance.id);
    expect(body.instance.name).toBe("Context Cup");
    // Not running yet: no fake stats and no invented recommendations.
    expect(body.overview).toBeNull();
    expect(body.recommendations).toEqual([]);

    const empty = await api(app, "GET", "/api/ai/context", { user: owner });
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ instance: null, overview: null, recommendations: [] });
  });

  test("stopping an operation is scoped to its owner and leaves finished work unchanged", async () => {
    const app = makeApp();
    const owner = await createUser(app, { email: "cancel-owner@example.test" });
    const other = await createUser(app, { email: "cancel-other@example.test" });
    const { operation } = await beginOperation({
      userId: owner.id,
      requestKey: "req-cancel",
      conversationId: "conv-cancel",
      instanceId: null,
      messages: MESSAGES,
      attachments: [],
    });

    const blocked = await api(app, "POST", `/api/ai/operations/${operation.id}/cancel`, { user: other });
    expect(blocked.status).toBe(400);

    const canceled = await api(app, "POST", `/api/ai/operations/${operation.id}/cancel`, { user: owner });
    expect(canceled.status).toBe(200);
    const body = (await canceled.json()) as {
      operation: { status: string; errorKind: string; error: string; steps: unknown[] };
    };
    expect(body.operation.status).toBe("canceled");
    expect(body.operation.errorKind).toBe("canceled");
    expect(body.operation.error).toBe("Generation stopped.");

    // Canceling again returns the same finished operation.
    const again = await api(app, "POST", `/api/ai/operations/${operation.id}/cancel`, { user: owner });
    expect(again.status).toBe(200);
    const repeated = (await again.json()) as { operation: { status: string; finishedAt: number } };
    expect(repeated.operation.status).toBe("canceled");
  });
});
