import { describe, expect, test } from "bun:test";
import { decryptSecret, encryptSecret, hashPassword, hashToken, verifyPassword } from "../../src/server/lib/crypto";
import { rateLimit } from "../../src/server/lib/ratelimit";
import { isValidSlug, slugify } from "../../src/server/lib/ids";
import { redact } from "../../src/server/lib/logger";

describe("password hashing", () => {
  test("hashes and verifies with scrypt", async () => {
    const hash = hashPassword("correct horse battery staple");
    expect(hash.startsWith("scrypt$")).toBe(true);
    expect(verifyPassword("correct horse battery staple", hash)).toBe(true);
    expect(verifyPassword("wrong", hash)).toBe(false);
  });

  test("salts are unique per hash", async () => {
    const a = hashPassword("same-password-here");
    const b = hashPassword("same-password-here");
    expect(a).not.toBe(b);
    expect(verifyPassword("same-password-here", a)).toBe(true);
    expect(verifyPassword("same-password-here", b)).toBe(true);
  });

  test("rejects malformed stored hashes", async () => {
    expect(verifyPassword("x", "not-a-hash")).toBe(false);
    expect(verifyPassword("x", "scrypt$1$2$3$bad")).toBe(false);
  });
});

describe("secret encryption at rest", () => {
  test("round-trips and fails on tampering", async () => {
    const secret = "tabbycat-admin-password-123";
    const encrypted = encryptSecret(secret);
    expect(encrypted).not.toContain(secret);
    expect(decryptSecret(encrypted)).toBe(secret);
    const tampered = encrypted.slice(0, -4) + "AAAA";
    expect(() => decryptSecret(tampered)).toThrow();
  });
});

describe("token hashing", () => {
  test("is deterministic sha256", async () => {
    expect(hashToken("abc")).toBe(hashToken("abc"));
    expect(hashToken("abc")).not.toBe(hashToken("abd"));
  });
});

describe("rate limiter", () => {
  test("allows up to the limit then blocks with retry-after", async () => {
    const key = `unit-${Math.random()}`;
    for (let i = 0; i < 3; i++) {
      expect(rateLimit(key, 3, 60_000).ok).toBe(true);
    }
    const blocked = rateLimit(key, 3, 60_000);
    expect(blocked.ok).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
  });
});

describe("ids and slugs", () => {
  test("slugify produces valid slugs", async () => {
    const slug = slugify("Northern Open 2026!");
    expect(isValidSlug(slug)).toBe(true);
    expect(slug).toBe("northern-open-2026");
  });
});

describe("log redaction", () => {
  test("redacts secret-looking keys", async () => {
    const out = redact({ password: "hunter2", nested: { apiKey: "abc" }, name: "ok" }) as Record<string, unknown>;
    expect(out["password"]).toBe("[redacted]");
    expect((out["nested"] as Record<string, unknown>)["apiKey"]).toBe("[redacted]");
    expect(out["name"]).toBe("ok");
  });
});
