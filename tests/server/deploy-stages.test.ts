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

function instance(userId: string, dir: string) {
  return createInstanceRow({
    userId,
    name: "Ottawa WSDC",
    slug: `ottawa-${Math.random().toString(36).slice(2, 8)}`,
    version: config.defaultTabbycatVersion,
    rounds: 4,
    dir,
  });
}

describe("deployment stage reporting", () => {
  beforeEach(() => freshDb());

  test("each stage is recorded in order with a human label", () => {
    const userId = insertUserDirect("stages@example.test");
    const row = instance(userId, mkdtempSync(path.join(tmpdir(), "lintel-stage-")));
    resetDeployStages(row.id);
    recordDeployStage(row.id, "record");
    recordDeployStage(row.id, "database");
    recordDeployStage(row.id, "code");

    const report = readDeployStage(getInstance(row.id)!);
    expect(report.stage).toBe("code");
    expect(report.label).toBe("Tabbycat code checked out");
    expect(report.history.map((entry) => entry.stage)).toEqual(["record", "database", "code"]);
    expect(report.history.every((entry) => entry.ok)).toBe(true);
    expect(toInstanceDto(getInstance(row.id)!).deployStage.stage).toBe("code");
  });

  test("a failure names the stage that broke, not just failed", () => {
    const userId = insertUserDirect("stages-fail@example.test");
    const row = instance(userId, mkdtempSync(path.join(tmpdir(), "lintel-stage-")));
    recordDeployStage(row.id, "record");
    recordDeployStage(row.id, "frontend");
    failDeployStage(row.id, "frontend", "build-vue exited with code 134");

    const report = readDeployStage(getInstance(row.id)!);
    expect(report.stage).toBe("frontend");
    expect(report.history.at(-1)?.ok).toBe(false);
    expect(getInstance(row.id)?.last_error).toContain("build-vue");
  });

  test("a new deployment clears the previous history", () => {
    const userId = insertUserDirect("stages-reset@example.test");
    const row = instance(userId, mkdtempSync(path.join(tmpdir(), "lintel-stage-")));
    recordDeployStage(row.id, "record");
    recordDeployStage(row.id, "start");
    resetDeployStages(row.id);
    const report = readDeployStage(getInstance(row.id)!);
    expect(report.stage).toBeNull();
    expect(report.history).toEqual([]);
  });
});

describe("rebuild safety", () => {
  beforeEach(() => freshDb());

  test("a failed first deployment rebuilds from a clean database", () => {
    const userId = insertUserDirect("rebuild-first@example.test");
    const dir = mkdtempSync(path.join(tmpdir(), "lintel-rebuild-"));
    const row = instance(userId, dir);
    const safety = canRebuildInstance(row);
    expect(safety.safe).toBe(true);
    expect(safety.preservesData).toBe(false);
  });

  test("a previously deployed tournament keeps its data when rebuilt", () => {
    const userId = insertUserDirect("rebuild-keeps@example.test");
    const dir = mkdtempSync(path.join(tmpdir(), "lintel-rebuild-"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "deployed.json"), JSON.stringify({ ok: true }));
    const row = { ...instance(userId, dir), status: "failed" as const };
    const safety = canRebuildInstance(row);
    expect(safety.safe).toBe(true);
    expect(safety.preservesData).toBe(true);
    expect(safety.reason).toContain("keeps the tournament database");
  });

  test("a deployment in progress is not rebuilt on top of itself", () => {
    const userId = insertUserDirect("rebuild-busy@example.test");
    const dir = mkdtempSync(path.join(tmpdir(), "lintel-rebuild-"));
    const row = { ...instance(userId, dir), status: "deploying" as const };
    const safety = canRebuildInstance(row);
    expect(safety.safe).toBe(false);
    expect(safety.reason).toContain("currently deploying");
  });
});
