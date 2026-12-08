import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { api, createUser, freshDb, makeApp } from "./helpers";
import { config } from "../../src/server/config";
import { createInstanceRow, getInstance } from "../../src/server/instances/service";
import { getDb } from "../../src/server/db";
import { storeChatAttachment, readUploadForImport } from "../../src/server/ai/attachments";
import { executeTool } from "../../src/server/ai/tools";
import { getAiUsage } from "../../src/server/ai/usage";

const realFetch = globalThis.fetch;
let providerBodies: string[] = [];
let providerCalls = 0;

function stubProvider(content = "Imported."): void {
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    providerCalls += 1;
    providerBodies.push(typeof init?.body === "string" ? init.body : "");
    return new Response(
      JSON.stringify({
        id: `resp_${providerCalls}`,
        model: config.aiModel,
        choices: [{ message: { content } }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
}

function teamsCsv(rows: number): string {
  const lines = ["reference,institution"];
  for (let i = 1; i <= rows; i++) lines.push(`Team ${i},Inst ${i}`);
  return lines.join("\n") + "\n";
}

function instanceFor(userId: string, slug: string) {
  const instance = createInstanceRow({
    userId,
    name: "Attachment Tournament",
    slug,
    version: config.defaultTabbycatVersion,
    rounds: 4,
    dir: `/tmp/attachments-${slug}`,
  });
  getDb()
    .query("UPDATE instances SET status = 'running', pid = 999999, health_status = 'healthy' WHERE id = ?")
    .run(instance.id);
  return getInstance(instance.id)!;
}

beforeEach(() => {
  freshDb();
  providerBodies = [];
  providerCalls = 0;
  config.aiBaseUrl = "https://provider.test/v1";
  config.aiApiKey = "test-key";
  stubProvider();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  config.aiApiKey = "test-key";
  config.aiMaxAttachmentBytes = 2 * 1024 * 1024;
});

describe("chat attachments", () => {
  test("a large CSV is stored in full, counted in full and not clipped into the prompt", async () => {
    const app = makeApp();
    const user = await createUser(app);
    const instance = instanceFor(user.id, "attach-full");
    const csv = teamsCsv(500);

    const stored = await storeChatAttachment({
      userId: user.id,
      instanceId: instance.id,
      filename: "teams.csv",
      text: csv,
    });
    expect(stored.kind).toBe("teams");
    expect(stored.rows).toBe(500);
    expect(stored.sizeBytes).toBeGreaterThan(8_000);

    // The exact uploaded bytes live on the server, including the last row.
    const row = getDb().query("SELECT path FROM uploads WHERE id = ?").get(stored.uploadId) as { path: string };
    const onDisk = readFileSync(row.path, "utf8");
    expect(onDisk).toContain("Team 500,Inst 500");
    expect(onDisk).toBe(csv.replace(/\r\n/g, "\n"));

    const res = await api(app, "POST", "/api/ai/chat", {
      user,
      body: {
        instanceId: instance.id,
        messages: [{ role: "user", content: "Import this teams list." }],
        attachments: [{ filename: "teams.csv", size: csv.length, text: csv }],
      },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      attachments: { filename: string; rows: number; kind: string }[];
      usage: { remaining: number };
    };
    expect(body.attachments[0]!.rows).toBe(500);
    expect(body.attachments[0]!.kind).toBe("teams");
    expect(body.usage.remaining).toBe(4);

    // The model gets a summary plus the upload id, not 500 rows of CSV.
    expect(providerBodies[0]).toContain(stored.uploadId);
    expect(providerBodies[0]).toContain("data rows: 500");
    expect(providerBodies[0]).not.toContain("Team 500,Inst 500");
  });

  test("the same file uploaded twice reuses the stored copy", async () => {
    const app = makeApp();
    void app;
    const user = { id: "" };
    const created = createUserSync();
    user.id = created;
    const instance = instanceFor(user.id, "attach-dupe");
    const first = await storeChatAttachment({
      userId: user.id,
      instanceId: instance.id,
      filename: "teams.csv",
      text: teamsCsv(3),
    });
    const second = await storeChatAttachment({
      userId: user.id,
      instanceId: instance.id,
      filename: "teams.csv",
      text: teamsCsv(3),
    });
    expect(second.duplicate).toBe(true);
    expect(second.uploadId).toBe(first.uploadId);
    const count = getDb().query("SELECT COUNT(*) AS c FROM uploads").get() as { c: number };
    expect(count.c).toBe(1);
  });

  test("files are tied to their owner and tournament", async () => {
    const app = makeApp();
    const owner = await createUser(app, { email: "attach-owner@example.test" });
    const attacker = await createUser(app, { email: "attach-attacker@example.test" });
    const instance = instanceFor(owner.id, "attach-owner-tourn");
    const other = instanceFor(attacker.id, "attach-attacker-tourn");
    const stored = await storeChatAttachment({
      userId: owner.id,
      instanceId: instance.id,
      filename: "teams.csv",
      text: teamsCsv(2),
    });

    await expect(
      readUploadForImport({ userId: attacker.id, instanceId: other.id, uploadId: stored.uploadId }),
    ).rejects.toThrow(/not attached to this tournament/i);

    const result = await executeTool(
      "import_uploaded_files",
      JSON.stringify({
        instanceId: other.id,
        files: [{ uploadId: stored.uploadId, kind: "teams" }],
      }),
      attacker.id,
    ).then(
      () => "unexpected success",
      (err: Error) => err.message,
    );
    expect(result).toMatch(/not attached to this tournament/i);
  });

  test("invalid rows are reported with row numbers and nothing is imported", async () => {
    const app = makeApp();
    const user = await createUser(app);
    const instance = instanceFor(user.id, "attach-invalid");
    const stored = await storeChatAttachment({
      userId: user.id,
      instanceId: instance.id,
      filename: "teams.csv",
      // reference is required: row 3 leaves it empty.
      text: "reference,institution\nA,Institution 1\n,Institution 2\n",
    });
    expect(stored.issues.some((issue) => issue.severity === "error")).toBe(true);

    const output = await executeTool(
      "import_uploaded_files",
      JSON.stringify({ instanceId: instance.id, files: [{ uploadId: stored.uploadId, kind: "teams" }] }),
      user.id,
    );
    expect(output).toContain("Nothing was imported");
    expect(output).toContain("row 3");
    const jobs = getDb().query("SELECT COUNT(*) AS c FROM jobs WHERE type = 'setup.import'").get() as { c: number };
    expect(jobs.c).toBe(0);
  });

  test("spreadsheets are refused with a clear next step, and are not charged", async () => {
    const app = makeApp();
    const user = await createUser(app);
    const instance = instanceFor(user.id, "attach-xlsx");
    const res = await api(app, "POST", "/api/ai/chat", {
      user,
      body: {
        instanceId: instance.id,
        messages: [{ role: "user", content: "import this" }],
        attachments: [{ filename: "teams.xlsx", size: 100, text: "binary" }],
      },
    });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain("Save");
    expect(getAiUsage(user.id).used).toBe(0);
    expect(providerCalls).toBe(0);
  });

  test("oversized attachments are rejected before the provider runs", async () => {
    const app = makeApp();
    const user = await createUser(app);
    const instance = instanceFor(user.id, "attach-big");
    const previous = config.aiMaxAttachmentBytes;
    config.aiMaxAttachmentBytes = 1_000;
    try {
      const res = await api(app, "POST", "/api/ai/chat", {
        user,
        body: {
          instanceId: instance.id,
          messages: [{ role: "user", content: "import this" }],
          attachments: [{ filename: "teams.csv", text: teamsCsv(100) }],
        },
      });
      expect(res.status).toBe(422);
      expect(getAiUsage(user.id).used).toBe(0);
      expect(providerCalls).toBe(0);
    } finally {
      config.aiMaxAttachmentBytes = previous;
    }
  });
});

function createUserSync(): string {
  const id = `usr_${Math.random().toString(36).slice(2)}`;
  getDb()
    .query(
      "INSERT INTO users (id, email, name, password_hash, role, disabled, created_at, updated_at, timezone) VALUES (?, ?, 'Test', 'x', 'user', 0, 1, 1, 'UTC')",
    )
    .run(id, `${id}@example.test`);
  return id;
}
