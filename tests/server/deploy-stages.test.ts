import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { config } from "../../src/server/config";
import { createInstanceRow, getInstance, toInstanceDto } from "../../src/server/instances/service";
import {
  canRebuildInstance,
  failDeployStage,
  readDeployStage,
  recordDeployStage,
  resetDeployStages,
} from "../../src/server/instances/stages";
import { freshDb, insertUserDirect } from "./helpers";

async function instance(userId: string, dir: string) {
  return await createInstanceRow({
    userId,
    name: "Ottawa WSDC",
    slug: `ottawa-${Math.random().toString(36).slice(2, 8)}`,
    version: config.defaultTabbycatVersion,
    rounds: 4,
    dir,
  });
}

describe("deployment stage reporting", () => {
  beforeEach(async () => await freshDb());

  test("each stage is recorded in order with a human label", async () => {
    const userId = await insertUserDirect("stages@example.test");
    const row = await instance(userId, mkdtempSync(path.join(tmpdir(), "lintel-stage-")));
    await resetDeployStages(row.id);
    await recordDeployStage(row.id, "record");
    await recordDeployStage(row.id, "database");
    await recordDeployStage(row.id, "code");

    const report = readDeployStage((await getInstance(row.id))!);
    expect(report.stage).toBe("code");
    expect(report.label).toBe("Tabbycat code checked out");
    expect(report.history.map((entry) => entry.stage)).toEqual(["record", "database", "code"]);
    expect(report.history.every((entry) => entry.ok)).toBe(true);
    expect(toInstanceDto((await getInstance(row.id))!).deployStage.stage).toBe("code");
  });

  test("a failure names the stage that broke, not just failed", async () => {
    const userId = await insertUserDirect("stages-fail@example.test");
    const row = await instance(userId, mkdtempSync(path.join(tmpdir(), "lintel-stage-")));
    await recordDeployStage(row.id, "record");
    await recordDeployStage(row.id, "frontend");
    await failDeployStage(row.id, "frontend", "build-vue exited with code 134");

    const report = readDeployStage((await getInstance(row.id))!);
    expect(report.stage).toBe("frontend");
    expect(report.history.at(-1)?.ok).toBe(false);
    expect(report.history.at(-1)?.label).toBe("Front-end assets prepared failed");
    expect((await getInstance(row.id))?.last_error).toContain("build-vue");
  });

  test("a new deployment clears the previous history", async () => {
    const userId = await insertUserDirect("stages-reset@example.test");
    const row = await instance(userId, mkdtempSync(path.join(tmpdir(), "lintel-stage-")));
    await recordDeployStage(row.id, "record");
    await recordDeployStage(row.id, "start");
    await resetDeployStages(row.id);
    const report = readDeployStage((await getInstance(row.id))!);
    expect(report.stage).toBeNull();
    expect(report.history).toEqual([]);
  });
});

describe("rebuild safety", () => {
  beforeEach(async () => await freshDb());

  test("a failed first deployment rebuilds from a clean database", async () => {
    const userId = await insertUserDirect("rebuild-first@example.test");
    const dir = mkdtempSync(path.join(tmpdir(), "lintel-rebuild-"));
    const row = await instance(userId, dir);
    const safety = canRebuildInstance(row);
    expect(safety.safe).toBe(true);
    expect(safety.preservesData).toBe(false);
  });

  test("a previously deployed tournament keeps its data when rebuilt", async () => {
    const userId = await insertUserDirect("rebuild-keeps@example.test");
    const dir = mkdtempSync(path.join(tmpdir(), "lintel-rebuild-"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "deployed.json"), JSON.stringify({ ok: true }));
    const row = { ...(await instance(userId, dir)), status: "failed" as const };
    const safety = canRebuildInstance(row);
    expect(safety.safe).toBe(true);
    expect(safety.preservesData).toBe(true);
    expect(safety.reason).toContain("keeps the tournament database");
  });

  test("a late failed first deployment keeps its data even without deployed.json", async () => {
    const userId = await insertUserDirect("rebuild-late-fail@example.test");
    const dir = mkdtempSync(path.join(tmpdir(), "lintel-rebuild-"));
    const row = await instance(userId, dir);
    await recordDeployStage(row.id, "record");
    await recordDeployStage(row.id, "database");
    await recordDeployStage(row.id, "tournament");
    await recordDeployStage(row.id, "health");
    await failDeployStage(row.id, "health", "health check failed");
    const failed = { ...(await getInstance(row.id))!, status: "failed" as const };
    const safety = canRebuildInstance(failed);
    expect(safety.safe).toBe(true);
    expect(safety.preservesData).toBe(true);
    expect(safety.reason).toContain("keeps the tournament database");
  });

  test("a deployment in progress is not rebuilt on top of itself", async () => {
    const userId = await insertUserDirect("rebuild-busy@example.test");
    const dir = mkdtempSync(path.join(tmpdir(), "lintel-rebuild-"));
    const row = { ...(await instance(userId, dir)), status: "deploying" as const };
    const safety = canRebuildInstance(row);
    expect(safety.safe).toBe(false);
    expect(safety.reason).toContain("currently deploying");
  });
});
