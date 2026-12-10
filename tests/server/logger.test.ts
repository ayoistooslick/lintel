import { describe, expect, test } from "bun:test";
import { redact } from "../../src/server/lib/logger";

describe("log redaction", () => {
  test("redacts sensitive keys", async () => {
    const out = redact({ password: "x", nested: { apiKey: "y" }, ok: 7 }) as Record<string, unknown>;
    expect(out.password).toBe("[redacted]");
    expect((out.nested as Record<string, unknown>).apiKey).toBe("[redacted]");
    expect(out.ok).toBe(7);
  });

  test("redacts passwords embedded in command arguments", async () => {
    const out = redact({
      command: "psql",
      args: ["-tAc", "CREATE ROLE lintel LOGIN SUPERUSER PASSWORD 'derived-secret';"],
      cwd: "/tmp",
    }) as { command: string; args: string[]; cwd: string };
    expect(out.args[1]).not.toContain("derived-secret");
    expect(out.args[1]).toContain("PASSWORD '[redacted]'");
    expect(out.command).toBe("psql");
    expect(out.cwd).toBe("/tmp");
  });

  test("redacts environment-style credentials", async () => {
    expect(redact({ note: "PGPASSWORD=hunter2 psql -h db" })).toEqual({
      note: "PGPASSWORD=[redacted] psql -h db",
    });
    expect(redact({ note: "--password=abc123" })).toEqual({ note: "--password=[redacted]" });
  });

  test("leaves ordinary prose untouched", async () => {
    expect(redact({ note: "the password changed yesterday" })).toEqual({
      note: "the password changed yesterday",
    });
  });
});
