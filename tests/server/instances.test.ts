import { beforeEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { config } from "../../src/server/config";
import { getDb } from "../../src/server/db";
import {
  allocatePort,
  assertValidSlug,
  createInstanceRow,
  getInstance,
  listInstancesForUser,
  toInstanceDto,
} from "../../src/server/instances/service";
import { freshDb, insertUserDirect } from "./helpers";

describe("instances service", () => {
  beforeEach(() => freshDb());

  test("slug validation accepts reasonable slugs and rejects reserved or malformed ones", () => {
    expect(() => assertValidSlug("open-2026")).not.toThrow();
    expect(() => assertValidSlug("a")).toThrow();
    expect(() => assertValidSlug("-bad")).toThrow();
    expect(() => assertValidSlug("has_underscore")).toThrow();
    expect(() => assertValidSlug("api")).toThrow();
    expect(() => assertValidSlug("admin")).toThrow();
  });

  test("createInstanceRow allocates unique ports from the configured range", () => {
    const userId = insertUserDirect("ports@example.test");
    const first = createInstanceRow({
      userId,
      name: "First",
      slug: "first-tourn",
      version: config.defaultTabbycatVersion,
      rounds: 5,
      dir: path.join(config.instancesDir, "first-tourn"),
    });
    expect(first.port).toBe(config.portRangeStart);
    const second = createInstanceRow({
      userId,
      name: "Second",
      slug: "second-tourn",
      version: config.defaultTabbycatVersion,
      rounds: 5,
      dir: path.join(config.instancesDir, "second-tourn"),
    });
    expect(second.port).toBe(config.portRangeStart + 1);
    expect(allocatePort()).toBeGreaterThan(second.port);
  });

  test("duplicate slugs are rejected", () => {
    const userId = insertUserDirect("dup@example.test");
    createInstanceRow({
      userId,
      name: "One",
      slug: "dupe",
      version: config.defaultTabbycatVersion,
      rounds: 5,
      dir: "/tmp/x",
    });
    expect(() =>
      createInstanceRow({
        userId,
        name: "Two",
        slug: "dupe",
        version: config.defaultTabbycatVersion,
        rounds: 5,
        dir: "/tmp/y",
      }),
    ).toThrow();
  });

  test("per-user instance cap is enforced", () => {
    const userId = insertUserDirect("capped@example.test");
    for (let i = 0; i < config.maxInstances; i++) {
      createInstanceRow({
        userId,
        name: `T${i}`,
        slug: `cap-${i}`,
        version: config.defaultTabbycatVersion,
        rounds: 5,
        dir: `/tmp/cap-${i}`,
      });
    }
    expect(() =>
      createInstanceRow({
        userId,
        name: "One Too Many",
        slug: "cap-over",
        version: config.defaultTabbycatVersion,
        rounds: 5,
        dir: "/tmp/over",
      }),
    ).toThrow();
  });

  test("DTO never exposes secrets and reflects state", () => {
    const userId = insertUserDirect("dto@example.test");
    const instance = createInstanceRow({
      userId,
      name: "DTO Tourney",
      slug: "dto-tourn",
      version: config.defaultTabbycatVersion,
      rounds: 7,
      dir: "/tmp/dto",
    });
    getDb().query("UPDATE instances SET admin_password_enc = 'ciphertext' WHERE id = ?").run(instance.id);
    const dto = toInstanceDto(getInstance(instance.id)!);
    expect(dto.slug).toBe("dto-tourn");
    expect(dto.urlPath).toBe("/t/dto-tourn/");
    expect(dto.rounds).toBe(7);
    expect(dto.hasAdminCredentials).toBe(true);
    expect(JSON.stringify(dto)).not.toContain("ciphertext");
    expect(JSON.stringify(dto)).not.toContain("password");
  });

  test("listing is scoped to the owner and excludes deleted rows", () => {
    const alice = insertUserDirect("alice2@example.test");
    const bob = insertUserDirect("bob2@example.test");
    const mine = createInstanceRow({
      userId: alice,
      name: "Mine",
      slug: "mine-tourn",
      version: config.defaultTabbycatVersion,
      rounds: 5,
      dir: "/tmp/mine",
    });
    createInstanceRow({
      userId: bob,
      name: "Theirs",
      slug: "theirs-tourn",
      version: config.defaultTabbycatVersion,
      rounds: 5,
      dir: "/tmp/theirs",
    });
    getDb().query("UPDATE instances SET deleted_at = ? WHERE id = ?").run(Date.now(), mine.id);
    expect(listInstancesForUser(alice).length).toBe(0);
    expect(listInstancesForUser(bob).length).toBe(1);
  });
});
