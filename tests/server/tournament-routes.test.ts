import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Hono } from "hono";
import { activateSubscription, api, createUser, freshDb, makeApp, type TestUser } from "./helpers";
import { config } from "../../src/server/config";
import { createInstanceRow, getInstance } from "../../src/server/instances/service";
import { getDb } from "../../src/server/db";
import { executeTool, TOOL_DEFINITIONS } from "../../src/server/ai/tools";
import type { AppEnv } from "../../src/server/http/app";

/**
 * These tests cover the contract around tournament operations: who may call
 * them, what is rejected before anything is run, and that the assistant cannot
 * perform a destructive action without an explicit confirmation flag. The
 * operations themselves are exercised against a real Tabbycat instance in
 * tests/integration and during deployment verification.
 */

let app: Hono<AppEnv>;
let owner: TestUser;

async function instance(userId: string, slug: string, status = "running") {
  const row = await createInstanceRow({
    userId,
    name: slug.slice(0, 25),
    slug,
    version: config.defaultTabbycatVersion,
    rounds: 3,
    dir: `/tmp/tournament-routes-${slug}`,
  });
  await getDb().run("UPDATE instances SET status = ?, pid = 9999 WHERE id = ?", status, row.id);
  return (await getInstance(row.id))!;
}

beforeEach(async () => {
  await freshDb();
  app = makeApp();
  owner = await createUser(app);
  // Managing tournament content is a paid operation now; these tests cover the
  // contract after access, not the refusal itself (see subscription-gates).
  await activateSubscription(owner, "NGN");
});

afterEach(() => {
  // Nothing global is patched in this file.
});

describe("tournament endpoints", () => {
  test("another account cannot read a tournament's content", async () => {
    const other = await createUser(app);
    const row = await instance(owner.id, "someone-elses-cup");
    for (const path of [
      `/api/instances/${row.id}/tournament`,
      `/api/instances/${row.id}/motions`,
      `/api/instances/${row.id}/participants`,
      `/api/instances/${row.id}/standings`,
    ]) {
      const res = await api(app, "GET", path, { user: other });
      expect(res.status).toBe(403);
    }
  });

  test("an unknown tournament is a clear 404", async () => {
    const res = await api(app, "GET", "/api/instances/ins_missing/tournament", { user: owner });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain("does not exist");
  });

  test("a tournament that is not ready refuses content actions with a reason", async () => {
    const row = await instance(owner.id, "still-deploying", "deploying");
    const res = await api(app, "GET", `/api/instances/${row.id}/motions`, { user: owner });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain("deploying");
  });

  test("motion input is validated before the tournament is contacted", async () => {
    const row = await instance(owner.id, "validation-cup");
    const res = await api(app, "POST", `/api/instances/${row.id}/motions`, {
      user: owner,
      body: { reference: "", text: "", roundIds: [] },
    });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: { message: string; details?: unknown } };
    expect(JSON.stringify(body.error).toLowerCase()).toContain("reference");
  });

  test("a draw action must be one of the supported actions", async () => {
    const row = await instance(owner.id, "draw-validation");
    const res = await api(app, "POST", `/api/instances/${row.id}/draw`, {
      user: owner,
      body: { roundId: 1, action: "delete-everything" },
    });
    expect(res.status).toBe(422);
  });
});

describe("assistant tournament tool safety", () => {
  test("the tool catalog exposes the Tabbycat operations", () => {
    const names = new Set(TOOL_DEFINITIONS.map((definition) => definition.function.name));
    for (const required of [
      "get_tournament_overview",
      "list_rounds",
      "create_round",
      "list_motions",
      "save_motion",
      "delete_motion",
      "release_motions",
      "mark_round_available",
      "create_draw",
      "publish_draw",
      "list_standings",
      "list_participants",
      "add_venue",
      "check_public_pages",
    ]) {
      expect(names.has(required)).toBe(true);
    }
  });

  test("destructive actions require an explicit confirmation before they run", async () => {
    const row = await instance(owner.id, "confirm-cup");
    for (const [name, args] of [
      ["delete_motion", { instanceId: row.id, motionId: 1 }],
      ["publish_draw", { instanceId: row.id, roundNumber: 1 }],
      ["create_draw", { instanceId: row.id, roundNumber: 1 }],
    ] as const) {
      await expect(executeTool(name, JSON.stringify(args), owner.id)).rejects.toThrow(/confirm/i);
    }
  });

  test("the assistant cannot name another account's tournament", async () => {
    const other = await createUser(app);
    const row = await instance(owner.id, "not-yours-cup");
    await expect(
      executeTool("list_motions", JSON.stringify({ instanceId: row.id }), other.id),
    ).rejects.toThrow(/not one of yours/i);
  });

  test("an unknown tool is refused instead of guessed", async () => {
    await expect(
      executeTool("drop_tournament_tables", JSON.stringify({}), owner.id),
    ).rejects.toThrow(/Unknown operation/i);
  });
});
