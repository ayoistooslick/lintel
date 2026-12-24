import { afterEach, describe, expect, test } from "bun:test";
import {
  COARENA_FREE_MODELS,
  DEFAULT_AI_FALLBACK_MODELS,
  DEFAULT_AI_MODEL,
  freeModelId,
  isCoarenaBaseUrl,
  resolveAiModels,
} from "../../src/server/ai/models";
import { AiCanceledError, chatCompletion } from "../../src/server/ai/agent";
import { buildTournamentRecommendations } from "../../src/server/ai/context";
import { config } from "../../src/server/config";

const original = {
  baseUrl: config.aiBaseUrl,
  apiKey: config.aiApiKey,
  model: config.aiModel,
  fallbacks: [...config.aiFallbackModels],
  stream: config.aiStream,
  timeout: config.aiAttemptTimeoutMs,
};
const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  config.aiBaseUrl = original.baseUrl;
  config.aiApiKey = original.apiKey;
  config.aiModel = original.model;
  config.aiFallbackModels = [...original.fallbacks];
  config.aiStream = original.stream;
  config.aiAttemptTimeoutMs = original.timeout;
});

function configureFreeChain(): void {
  config.aiBaseUrl = "https://coarena.ai/api/v1";
  config.aiApiKey = "test-key";
  config.aiModel = "gpt-6-2-sol";
  config.aiFallbackModels = ["gpt-6-1-sol", "gpt-6-1-terra", "gpt-6-luna"];
  config.aiStream = true;
  config.aiAttemptTimeoutMs = 5_000;
}

describe("Coarena free model selection", () => {
  test("defaults to gpt-6-2-sol with the other free models as fallbacks", () => {
    const resolved = resolveAiModels({ baseUrl: "https://coarena.ai/api/v1" });
    expect(resolved.primary).toBe("gpt-6-2-sol");
    expect(resolved.fallbacks).toEqual(["gpt-6-1-sol", "gpt-6-1-terra", "gpt-6-luna"]);
    expect(resolved.candidates).toEqual([...COARENA_FREE_MODELS]);
    expect(resolved.ignored).toEqual([]);
    expect(DEFAULT_AI_MODEL).toBe("gpt-6-2-sol");
    expect(DEFAULT_AI_FALLBACK_MODELS).toEqual(["gpt-6-1-sol", "gpt-6-1-terra", "gpt-6-luna"]);
  });

  test("ignores the retired DeepSeek id and paid ids on Coarena", () => {
    const retired = resolveAiModels({
      baseUrl: "https://coarena.ai/api/v1",
      primary: "deepseek-v4-1-flash-1017",
    });
    expect(retired.primary).toBe("gpt-6-2-sol");
    expect(retired.ignored).toContain("deepseek-v4-1-flash-1017");
    expect(retired.warnings.join(" ")).toContain("not one of Coarena's free models");

    const paid = resolveAiModels({
      baseUrl: "https://coarena.ai/api/v1",
      primary: "gpt-6-2-astra",
      fallbacks: "gpt-6-3-astra,gpt-6-1-terra,gpt-6-astra",
    });
    expect(paid.primary).toBe("gpt-6-2-sol");
    expect(paid.ignored).toEqual(["gpt-6-2-astra", "gpt-6-3-astra", "gpt-6-astra"]);
    // Explicit free fallbacks are kept; the remaining free models are still
    // available when the configured chain is refused entirely.
    expect(paid.fallbacks).toEqual(["gpt-6-1-terra"]);
    const onlyPaidFallbacks = resolveAiModels({
      baseUrl: "https://coarena.ai/api/v1",
      primary: "gpt-6-1-sol",
      fallbacks: "gpt-6-2-astra",
    });
    expect(onlyPaidFallbacks.candidates).toEqual(["gpt-6-1-sol", "gpt-6-2-sol", "gpt-6-1-terra", "gpt-6-luna"]);
  });

  test("accepts free model aliases and never includes duplicates", () => {
    expect(freeModelId("openai/gpt-6-2-sol")).toBe("gpt-6-2-sol");
    expect(freeModelId("gpt-6.2-sol")).toBe("gpt-6-2-sol");
    expect(freeModelId("gpt-6-2-astra")).toBeNull();
    const resolved = resolveAiModels({
      baseUrl: "https://coarena.ai/api/v1",
      primary: "gpt-6-1-terra",
      fallbacks: "gpt-6-2-sol,gpt-6-2-sol,gpt-6-1-sol,gpt-6-luna",
    });
    expect(resolved.primary).toBe("gpt-6-1-terra");
    expect(resolved.fallbacks).toEqual(["gpt-6-2-sol", "gpt-6-1-sol", "gpt-6-luna"]);
  });

  test("leaves a non-Coarena OpenAI-compatible endpoint configurable", () => {
    const custom = resolveAiModels({
      baseUrl: "http://localhost:11434/v1",
      primary: "my-local-model",
      fallbacks: "backup-model",
    });
    expect(custom.primary).toBe("my-local-model");
    expect(custom.fallbacks).toEqual(["backup-model"]);
    expect(custom.ignored).toEqual([]);
    expect(isCoarenaBaseUrl("https://coarena.ai/api/v1")).toBe(true);
    expect(isCoarenaBaseUrl("https://example.test/v1")).toBe(false);
  });
});

describe("streaming provider client with free fallback", () => {
  test("streams text token by token and falls back from a rate-limited primary", async () => {
    configureFreeChain();
    const requested: string[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { model: string };
      requested.push(body.model);
      if (requested.length === 1) {
        return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
          status: 429,
          headers: { "content-type": "application/json" },
        });
      }
      const sse = [
        `data: ${JSON.stringify({ id: "chatcmpl-1", model: "gpt-6-1-sol", choices: [{ delta: { content: "Hello " } }] })}`,
        "",
        `data: ${JSON.stringify({ id: "chatcmpl-1", model: "gpt-6-1-sol", choices: [{ delta: { content: "world" } }] })}`,
        "",
        "data: [DONE]",
        "",
      ].join("\n");
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    const deltas: string[] = [];
    const turn = await chatCompletion([{ role: "user", content: "Hello?" }], [], {
      onDelta: (delta) => deltas.push(delta),
    });
    expect(requested).toEqual(["gpt-6-2-sol", "gpt-6-1-sol"]);
    expect(turn.model).toBe("gpt-6-1-sol");
    expect(turn.content).toBe("Hello world");
    expect(turn.attempts).toBe(2);
    expect(deltas.join("")).toBe("Hello world");
  });

  test("rejects a paid model returned by Coarena and tries the next free model", async () => {
    configureFreeChain();
    let calls = 0;
    const requested: string[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      requested.push((JSON.parse(String(init?.body)) as { model: string }).model);
      const payload =
        calls === 1
          ? { id: "paid-1", model: "gpt-6-2-astra", choices: [{ message: { content: "paid reply" } }] }
          : { id: "free-1", model: "gpt-6-1-sol", choices: [{ message: { content: "free reply" } }] };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const turn = await chatCompletion([{ role: "user", content: "Hello?" }], [], { stream: false });
    expect(calls).toBe(2);
    expect(requested).toEqual(["gpt-6-2-sol", "gpt-6-1-sol"]);
    expect(turn.content).toBe("free reply");
    expect(turn.model).toBe("gpt-6-1-sol");
  });

  test("never accepts a paid model reply, even when every free attempt returns one", async () => {
    configureFreeChain();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response(
        JSON.stringify({ id: "paid", model: "gpt-6-2-astra", choices: [{ message: { content: "no" } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    await expect(chatCompletion([{ role: "user", content: "Hello?" }], [], { stream: false })).rejects.toThrow(
      /not on Coarena's free list/,
    );
    expect(calls).toBe(4);
  });

  test("a malformed stream response falls back instead of surfacing raw provider data", async () => {
    configureFreeChain();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("data: {not json}\n\n", {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response(
        JSON.stringify({ id: "ok", model: "gpt-6-1-sol", choices: [{ message: { content: "Recovered" } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    const turn = await chatCompletion([{ role: "user", content: "Hello?" }], [], {});
    expect(calls).toBe(2);
    expect(turn.content).toBe("Recovered");
    expect(turn.model).toBe("gpt-6-1-sol");
  });

  test("stopping generation aborts the request and throws AiCanceledError", async () => {
    configureFreeChain();
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      })) as typeof fetch;
    const controller = new AbortController();
    const pending = chatCompletion([{ role: "user", content: "Hello?" }], [], {
      signal: controller.signal,
      onDelta: () => undefined,
    });
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toBeInstanceOf(AiCanceledError);
  });
});

describe("data-backed recommendations", () => {
  test("points at missing people, rooms, rounds and failing pages with actionable prompts", () => {
    const overview = {
      tournament: { name: "Regent Open", slug: "regent-open", shortName: "RO", active: true },
      counts: {
        institutions: 0,
        teams: 3,
        speakers: 6,
        adjudicators: 0,
        venues: 0,
        rounds: 1,
        motions: 1,
        debates: 0,
        ballots: 0,
        confirmedBallots: 0,
      },
      rounds: [
        {
          id: 1,
          seq: 1,
          name: "Round 1",
          abbreviation: "R1",
          stage: "preliminary",
          drawType: "power_paired",
          drawStatus: "none",
          motionsReleased: "none",
          debateCount: 0,
          availableTeams: 2,
          availableAdjudicators: 0,
          availableVenues: 0,
          startsAt: null,
        },
      ],
      publicMotionsEnabled: true,
      motionsEnabled: true,
      publicPages: [{ label: "Home", path: "/", status: 500, ok: false, error: "server error" }],
    };
    const recs = buildTournamentRecommendations(overview as any);
    const ids = recs.map((r) => r.id);
    expect(ids).toContain("page-/");
    expect(ids).toContain("adjudicators");
    expect(ids).toContain("venues");
    // Without adjudicators and rooms the draw cannot run, so it is not suggested yet.
    expect(ids).not.toContain("round-1-draw");
    expect(ids).not.toContain("teams");
    expect(recs[0]!.severity).toBe("high");
  });

  test("suggests preparing a draw only when people, rooms and available teams exist", () => {
    const base = {
      tournament: { name: "Regent Open", slug: "regent-open", shortName: "RO", active: true },
      counts: {
        institutions: 1,
        teams: 4,
        speakers: 8,
        adjudicators: 2,
        venues: 2,
        rounds: 1,
        motions: 1,
        debates: 0,
        ballots: 0,
        confirmedBallots: 0,
      },
      publicMotionsEnabled: true,
      motionsEnabled: true,
      publicPages: [],
    };
    const round = {
      id: 1,
      seq: 1,
      name: "Round 1",
      abbreviation: "R1",
      stage: "preliminary",
      drawType: "power_paired",
      drawStatus: "none",
      motionsReleased: "none",
      debateCount: 0,
      availableTeams: 4,
      availableAdjudicators: 2,
      availableVenues: 2,
      startsAt: null,
    };
    const ready = buildTournamentRecommendations({ ...base, rounds: [round] } as any);
    const draw = ready.find((r) => r.id === "round-1-draw");
    expect(draw?.detail).toContain("4 teams are available");
    expect(draw?.prompt).toContain("Generate the draft draw");

    const unavailable = buildTournamentRecommendations({
      ...base,
      rounds: [{ ...round, availableTeams: 1 }],
    } as any);
    expect(unavailable.find((r) => r.id === "round-1-availability")?.detail).toContain("1 of 4 teams are available");
    expect(unavailable.some((r) => r.id === "round-1-draw")).toBe(false);
  });

  test("only recommends publishing a draw that really exists", () => {
    const overview = {
      tournament: { name: "Regent Open", slug: "regent-open", shortName: "RO", active: true },
      counts: {
        institutions: 1,
        teams: 4,
        speakers: 8,
        adjudicators: 2,
        venues: 2,
        rounds: 1,
        motions: 1,
        debates: 2,
        ballots: 0,
        confirmedBallots: 0,
      },
      rounds: [
        {
          id: 1,
          seq: 1,
          name: "Round 1",
          abbreviation: "R1",
          stage: "preliminary",
          drawType: "power_paired",
          drawStatus: "draft",
          motionsReleased: "none",
          debateCount: 2,
          availableTeams: 4,
          availableAdjudicators: 2,
          availableVenues: 2,
          startsAt: null,
        },
      ],
      publicMotionsEnabled: true,
      motionsEnabled: true,
      publicPages: [],
    };
    const recs = buildTournamentRecommendations(overview as any);
    const ids = recs.map((r) => r.id);
    expect(ids).toContain("round-1-publish");
    expect(ids).toContain("results");
    expect(recs.find((r) => r.id === "round-1-publish")?.detail).toContain("2 debates");
    expect(ids).not.toContain("teams");
    expect(ids).not.toContain("adjudicators");
  });
});
