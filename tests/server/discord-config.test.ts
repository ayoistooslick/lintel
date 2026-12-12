import { describe, expect, test } from "bun:test";
import { approvedDiscordInvite } from "../../src/server/config";

describe("Discord invitation validation", () => {
  test("accepts the Lintel invitation on discord.gg", () => {
    expect(approvedDiscordInvite("https://discord.gg/wCGzg6dBP")).toBe(
      "https://discord.gg/wCGzg6dBP",
    );
  });

  test("accepts a discord.com invite path", () => {
    expect(approvedDiscordInvite("https://discord.com/invite/abc123")).toBe(
      "https://discord.com/invite/abc123",
    );
  });

  test("refuses another domain, plain HTTP and a non-invite path", () => {
    expect(approvedDiscordInvite("https://evil.example/discord")).toBe("");
    expect(approvedDiscordInvite("http://discord.gg/wCGzg6dBP")).toBe("");
    expect(approvedDiscordInvite("https://discord.com/channels/1/2")).toBe("");
    expect(approvedDiscordInvite("javascript:alert(1)")).toBe("");
    expect(approvedDiscordInvite("not a url")).toBe("");
    expect(approvedDiscordInvite("  ")).toBe("");
  });
});
