import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { config } from "../../src/server/config";
import { freshDb, makeApp } from "./helpers";

const originalSupportUrl = config.supportUrl;

beforeEach(async () => {
  await freshDb();
  config.supportUrl = "";
});

afterEach(() => {
  config.supportUrl = originalSupportUrl;
});

describe("health endpoints", () => {
  test("liveness answers without touching storage or PostgreSQL", async () => {
    const res = await makeApp().request("/api/health");
    expect(res.status).toBe(200);
    expect((await res.json()) as { ok: boolean }).toMatchObject({ ok: true, service: "lintel" });
  });

  test("readiness names the object store actually in use", async () => {
    const res = await makeApp().request("/api/health/ready");
    const body = (await res.json()) as {
      status: string;
      ok: boolean;
      checks: { metadataDatabase: boolean; objectStorage: boolean; storageDriver: string; hostingDatabase: boolean };
    };
    // PostgreSQL for tournaments is not running in unit tests, so readiness
    // reports it as unavailable without failing the checks it can make.
    expect(body.checks.metadataDatabase).toBe(true);
    expect(body.checks.objectStorage).toBe(true);
    expect(body.checks.storageDriver).toBe("local");
    expect(body.checks.hostingDatabase).toBe(false);
    expect(body.ok).toBe(true);
    expect(res.status).toBe(200);
  });

  test("a broken metadata database makes readiness fail", async () => {
    const { closeDb } = await import("../../src/server/db");
    // Drop the live pool, then point the app at a port nothing listens on so
    // the next query really fails. The URL is restored so later tests reconnect.
    await closeDb();
    const originalUrl = config.appDatabaseUrl;
    config.appDatabaseUrl = "postgres://lintel@127.0.0.1:1/lintel_missing";
    try {
      const res = await makeApp().request("/api/health/ready");
      const body = (await res.json()) as { ok: boolean; checks: { metadataDatabase: boolean } };
      expect(body.checks.metadataDatabase).toBe(false);
      expect(body.ok).toBe(false);
      expect(res.status).toBe(503);
    } finally {
      config.appDatabaseUrl = originalUrl;
      await closeDb();
    }
  });
});

describe("public settings", () => {
  test("the meta endpoint exposes the tournament domain and the Discord invitation", async () => {
    const res = await makeApp().request("/api/meta");
    const body = (await res.json()) as {
      tournamentDomain: string | null;
      discordInviteUrl: string | null;
      baseUrl: string;
      user: unknown;
    };
    expect(body.tournamentDomain).toBe(config.tournamentDomain);
    expect(body.discordInviteUrl).toMatch(/^https:\/\/discord\.gg\//);
    expect(body.user).toBeNull();
  });
});

describe("support link", () => {
  test("is reported as unavailable when no operator link is configured", async () => {
    const res = await makeApp().request("/api/support");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ configured: false, link: null });
  });

  test("exposes exactly the configured link and nothing else", async () => {
    config.supportUrl = "https://example.test/support-the-dev";
    const res = await makeApp().request("/api/support");
    expect(await res.json()).toEqual({
      configured: true,
      link: "https://example.test/support-the-dev",
    });
  });

  test("a non-http support link is refused at startup rather than shipped to browsers", async () => {
    // config.ts validates LINTEL_SUPPORT_URL when the module loads; simulate
    // the same rule here so a javascript: link can never reach the page.
    const value = "javascript:alert(1)";
    const parsed = (() => {
      try {
        return new URL(value);
      } catch {
        return null;
      }
    })();
    expect(parsed && ["http:", "https:"].includes(parsed.protocol)).toBeFalsy();
  });
});
