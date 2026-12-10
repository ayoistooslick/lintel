import { beforeEach, describe, expect, test } from "bun:test";
import { getDb } from "../../src/server/db";
import { newId } from "../../src/server/lib/ids";
import {
  beginOperation,
  executeToolOnce,
  getOperation,
  listOperations,
  recoverInterruptedOperations,
  toOperationDto,
} from "../../src/server/ai/operations";
import { createInstanceRow, getInstance } from "../../src/server/instances/service";
import { config } from "../../src/server/config";
import { executeTool, ToolError } from "../../src/server/ai/tools";
import { freshDb, insertUserDirect } from "./helpers";

const MESSAGES = [{ role: "user" as const, content: "Create a tournament for Ottawa WSDC." }];

describe("durable assistant operations", () => {
  beforeEach(async () => await freshDb());

  test("the same request key returns the existing operation, not a second one", async () => {
    const userId = await insertUserDirect("ops-dedupe@example.test");
    const first = await beginOperation({
      userId,
      requestKey: "req-ottawa-wsdc",
      conversationId: "conv-1",
      instanceId: null,
      messages: MESSAGES,
      attachments: [],
    });
    const retry = await beginOperation({
      userId,
      requestKey: "req-ottawa-wsdc",
      conversationId: "conv-1",
      instanceId: null,
      messages: MESSAGES,
      attachments: [],
    });
    expect(first.created).toBe(true);
    expect(retry.created).toBe(false);
    expect(retry.operation.id).toBe(first.operation.id);
    expect((await getDb().query("SELECT COUNT(*) AS c FROM ai_operations WHERE user_id = ?").get(userId)) as { c: number }).toEqual({ c: 1 });
  });

  test("operations are scoped to their owner and listed per conversation", async () => {
    const owner = await insertUserDirect("ops-owner@example.test");
    const other = await insertUserDirect("ops-other@example.test");
    const { operation } = await beginOperation({
      userId: owner,
      requestKey: "req-owner",
      conversationId: "conv-owner",
      instanceId: null,
      messages: MESSAGES,
      attachments: [],
    });
    expect((await getOperation(owner, operation.id))?.id).toBe(operation.id);
    expect(await getOperation(other, operation.id)).toBeNull();
    expect((await listOperations(owner, "conv-owner")).map((op) => op.id)).toEqual([operation.id]);
    expect(await listOperations(owner, "conv-other")).toEqual([]);
  });

  test("a repeated tool call returns the recorded result instead of acting again", async () => {
    const userId = await insertUserDirect("ops-tools@example.test");
    const { operation } = await beginOperation({
      userId,
      requestKey: "req-tool",
      conversationId: "conv-tool",
      instanceId: null,
      messages: MESSAGES,
      attachments: [],
    });
    let runs = 0;
    const run = async () => {
      runs += 1;
      return "tournament created";
    };
    const args = JSON.stringify({ name: "Ottawa WSDC" });
    expect(await executeToolOnce(operation.id, "create_tournament", args, run)).toBe("tournament created");
    expect(await executeToolOnce(operation.id, "create_tournament", args, run)).toBe("tournament created");
    expect(runs).toBe(1);

    // Different arguments are a different action and do run.
    expect(await executeToolOnce(operation.id, "create_tournament", JSON.stringify({ name: "Other" }), run)).toBe(
      "tournament created",
    );
    expect(runs).toBe(2);
  });

  test("a recorded tool failure is replayed without running the tool again", async () => {
    const userId = await insertUserDirect("ops-failure@example.test");
    const { operation } = await beginOperation({
      userId,
      requestKey: "req-failure",
      conversationId: "conv-failure",
      instanceId: null,
      messages: MESSAGES,
      attachments: [],
    });
    let runs = 0;
    const failing = async () => {
      runs += 1;
      throw new Error("PostgreSQL is not reachable");
    };
    await expect(executeToolOnce(operation.id, "create_tournament", "{}", failing)).rejects.toThrow(
      "PostgreSQL is not reachable",
    );
    await expect(executeToolOnce(operation.id, "create_tournament", "{}", failing)).rejects.toThrow(
      "PostgreSQL is not reachable",
    );
    expect(runs).toBe(1);
  });

  test("a restart closes running operations with their completed steps", async () => {
    const userId = await insertUserDirect("ops-restart@example.test");
    const { operation } = await beginOperation({
      userId,
      requestKey: "req-restart",
      conversationId: "conv-restart",
      instanceId: null,
      messages: MESSAGES,
      attachments: [],
    });
    await getDb().query("UPDATE ai_operations SET status = 'running', steps = ? WHERE id = ?")
      .run(JSON.stringify([{ tool: "create_tournament", summary: "Tournament created", ok: true }]), operation.id);

    const recovered = await recoverInterruptedOperations();
    expect(recovered.recovered).toBe(1);

    const after = toOperationDto((await getOperation(userId, operation.id))!);
    expect(after.status).toBe("failed");
    expect(after.errorKind).toBe("server_restart");
    expect(after.error).toContain("Tournament created");
    expect(after.steps).toHaveLength(1);

    // A second pass has nothing left to close.
    expect((await recoverInterruptedOperations()).recovered).toBe(0);
  });

  test("operations queued but never started are also closed after a restart", async () => {
    const userId = await insertUserDirect("ops-queued@example.test");
    const { operation } = await beginOperation({
      userId,
      requestKey: "req-queued",
      conversationId: "conv-queued",
      instanceId: null,
      messages: MESSAGES,
      attachments: [],
    });
    expect((await getOperation(userId, operation.id))?.status).toBe("queued");
    await recoverInterruptedOperations();
    const after = (await getOperation(userId, operation.id))!;
    expect(after.status).toBe("failed");
    expect(after.error).toMatch(/Send the message again/i);
  });
});

describe("idempotent tournament creation at the tool level", () => {
  beforeEach(async () => await freshDb());

  test("asking twice for the same tournament returns the first one", async () => {
    const userId = await insertUserDirect("tool-dedupe@example.test");
    const existing = await createInstanceRow({
      userId,
      name: "Ottawa WSDC",
      slug: "ottawa-wsdc",
      version: config.defaultTabbycatVersion,
      rounds: 4,
      dir: `/tmp/lintel-test-${newId("")}`,
    });

    const result = await executeTool("create_tournament", JSON.stringify({ name: "Ottawa WSDC" }), userId);
    expect(result).toContain("already exists");
    expect(result).toContain("/t/ottawa-wsdc/");
    expect((await getInstance(existing.id))?.id).toBe(existing.id);
    expect((await getDb().query("SELECT COUNT(*) AS c FROM instances WHERE user_id = ?").get(userId)) as { c: number }).toEqual({ c: 1 });
  });

  test("another account cannot claim an existing address", async () => {
    const owner = await insertUserDirect("tool-owner@example.test");
    const other = await insertUserDirect("tool-other@example.test");
    await createInstanceRow({
      userId: owner,
      name: "Ottawa WSDC",
      slug: "ottawa-wsdc",
      version: config.defaultTabbycatVersion,
      rounds: 4,
      dir: `/tmp/lintel-test-${newId("")}`,
    });
    await expect(
      executeTool("create_tournament", JSON.stringify({ name: "Ottawa WSDC" }), other),
    ).rejects.toBeInstanceOf(ToolError);
    expect((await getDb().query("SELECT COUNT(*) AS c FROM instances WHERE slug = ?").get("ottawa-wsdc")) as { c: number }).toEqual({ c: 1 });
  });
});
