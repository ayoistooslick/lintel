import { beforeEach, describe, expect, test } from "bun:test";
import { createApp } from "../../src/server/http/app";
import { freshDb } from "./helpers";

describe("request correlation ids", () => {
  beforeEach(async () => {
    await freshDb();
  });

  test("returns a generated request id and echoes a supplied safe id", async () => {
    const app = createApp();
    const generated = await app.request("/api/meta");
    expect(generated.status).toBe(200);
    expect(generated.headers.get("x-request-id")).toMatch(/^req_[0-9a-f-]{36}$/);

    const supplied = await app.request("/api/meta", {
      headers: { "x-request-id": "support-ticket-123" },
    });
    expect(supplied.headers.get("x-request-id")).toBe("support-ticket-123");

    const unsafe = await app.request("/api/meta", {
      headers: { "x-request-id": "bad id with spaces and <script>" },
    });
    expect(unsafe.headers.get("x-request-id")).toMatch(/^req_[0-9a-f-]{36}$/);
  });

  test("error responses also carry a request id", async () => {
    const app = createApp();
    const res = await app.request("/api/does-not-exist");
    expect(res.status).toBe(404);
    expect(res.headers.get("x-request-id")).toMatch(/^req_/);
  });
});
