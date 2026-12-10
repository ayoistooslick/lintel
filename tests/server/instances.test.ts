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
  reassignPortIfConflictingWithPanel,
  releaseInstancePort,
  toInstanceDto,
} from "../../src/server/instances/service";
import { freshDb, insertUserDirect } from "./helpers";

describe("instances service", () => {
  beforeEach(async () => await freshDb());

  test("slug validation accepts reasonable slugs and rejects reserved or malformed ones", async () => {
    expect(() => assertValidSlug("open-2026")).not.toThrow();
    expect(() => assertValidSlug("a")).toThrow();
    expect(() => assertValidSlug("-bad")).toThrow();
    expect(() => assertValidSlug("has_underscore")).toThrow();
    expect(() => assertValidSlug("api")).toThrow();
    expect(() => assertValidSlug("admin")).toThrow();
  });

  test("createInstanceRow allocates unique ports from the configured range", async () => {
    const userId = await insertUserDirect("ports@example.test");
    const first = await createInstanceRow({
      userId,
      name: "First",
      slug: "first-tourn",
      version: config.defaultTabbycatVersion,
      rounds: 5,
      dir: path.join(config.instancesDir, "first-tourn"),
    });
    expect(first.port).toBe(config.portRangeStart);
    const second = await createInstanceRow({
      userId,
      name: "Second",
      slug: "second-tourn",
      version: config.defaultTabbycatVersion,
      rounds: 5,
      dir: path.join(config.instancesDir, "second-tourn"),
    });
    expect(second.port).toBe(config.portRangeStart + 1);
    expect(await allocatePort()).toBeGreaterThan(second.port);
  });

  test("duplicate slugs are rejected", async () => {
    const userId = await insertUserDirect("dup@example.test");
    await createInstanceRow({
      userId,
      name: "One",
      slug: "dupe",
      version: config.defaultTabbycatVersion,
      rounds: 5,
      dir: "/tmp/x",
    });
    await expect(createInstanceRow({
        userId,
        name: "Two",
        slug: "dupe",
        version: config.defaultTabbycatVersion,
        rounds: 5,
        dir: "/tmp/y",
      }),
    ).rejects.toThrow();
  });

  test("per-user instance cap is enforced", async () => {
    const userId = await insertUserDirect("capped@example.test");
    for (let i = 0; i < config.maxInstances; i++) {
      await createInstanceRow({
        userId,
        name: `T${i}`,
        slug: `cap-${i}`,
        version: config.defaultTabbycatVersion,
        rounds: 5,
        dir: `/tmp/cap-${i}`,
      });
    }
    await expect(createInstanceRow({
        userId,
        name: "One Too Many",
        slug: "cap-over",
        version: config.defaultTabbycatVersion,
        rounds: 5,
        dir: "/tmp/over",
      }),
    ).rejects.toThrow();
  });

  test("DTO never exposes secrets and reflects state", async () => {
    const userId = await insertUserDirect("dto@example.test");
    const instance = await createInstanceRow({
      userId,
      name: "DTO Tourney",
      slug: "dto-tourn",
      version: config.defaultTabbycatVersion,
      rounds: 7,
      dir: "/tmp/dto",
    });
    // Even with a legacy encrypted password in the row, the DTO never carries
    // it: Lintel signs owners in to Tabbycat instead of handing out secrets.
    await getDb().query("UPDATE instances SET admin_password_enc = 'ciphertext', admin_username = 'admin' WHERE id = ?")
      .run(instance.id);
    const dto = toInstanceDto((await getInstance(instance.id))!);
    expect(dto.slug).toBe("dto-tourn");
    expect(dto.urlPath).toBe("/t/dto-tourn/");
    expect(dto.rounds).toBe(7);
    expect(dto.hasAdminAccount).toBe(true);
    expect(dto.adminAccount).toBe("admin");
    expect(JSON.stringify(dto)).not.toContain("ciphertext");
    expect(JSON.stringify(dto)).not.toContain("password");
  });

  test("deleting an instance releases its port for reuse", async () => {
    const userId = await insertUserDirect("ports-reuse@example.test");
    const first = await createInstanceRow({
      userId,
      name: "Reusable",
      slug: "reusable-tourn",
      version: config.defaultTabbycatVersion,
      rounds: 5,
      dir: path.join(config.instancesDir, "reusable-tourn"),
    });
    const takenPort = first.port;
    await getDb().query("UPDATE instances SET deleted_at = ? WHERE id = ?").run(Date.now(), first.id);
    await releaseInstancePort(first.id);
    const after = await createInstanceRow({
      userId,
      name: "Replacement",
      slug: "replacement-tourn",
      version: config.defaultTabbycatVersion,
      rounds: 5,
      dir: path.join(config.instancesDir, "replacement-tourn"),
    });
    expect(after.port).toBe(takenPort);
    // The historical row is kept, with a port outside the live range.
    const historical = await getDb().query("SELECT port FROM instances WHERE id = ?").get(first.id) as {
      port: number;
    };
    expect(historical.port).toBeLessThan(0);
  });

  test("the panel's own port is never handed to a tournament", async () => {
    const userId = await insertUserDirect("panel-port@example.test");
    const originalPort = config.port;
    config.port = config.portRangeStart + 2; // simulate the shared range
    try {
      // Allocation skips the panel's port even though it is technically free.
      // (allocatePort is stateless, so with no rows it returns the same port.)
      const picked = await allocatePort();
      expect(picked).not.toBe(config.port);

      // A row assigned to the panel port before this rule existed is moved off
      // it instead of being left unable to bind forever.
      const stale = await createInstanceRow({
        userId,
        name: "Stale",
        slug: "stale-tourn",
        version: config.defaultTabbycatVersion,
        rounds: 4,
        dir: "/tmp/stale-tourn",
      });
      await getDb().query("UPDATE instances SET port = ? WHERE id = ?").run(config.port, stale.id);
      const result = await reassignPortIfConflictingWithPanel((await getInstance(stale.id))!);
      expect(result.moved).toBe(true);
      expect(result.instance.port).not.toBe(config.port);
      const untouched = await createInstanceRow({
        userId,
        name: "Fine",
        slug: "fine-tourn",
        version: config.defaultTabbycatVersion,
        rounds: 4,
        dir: "/tmp/fine-tourn",
      });
      expect((await reassignPortIfConflictingWithPanel((await getInstance(untouched.id))!)).moved).toBe(false);
    } finally {
      config.port = originalPort;
    }
  });

  test("listing is scoped to the owner and excludes deleted rows", async () => {
    const alice = await insertUserDirect("alice2@example.test");
    const bob = await insertUserDirect("bob2@example.test");
    const mine = await createInstanceRow({
      userId: alice,
      name: "Mine",
      slug: "mine-tourn",
      version: config.defaultTabbycatVersion,
      rounds: 5,
      dir: "/tmp/mine",
    });
    await createInstanceRow({
      userId: bob,
      name: "Theirs",
      slug: "theirs-tourn",
      version: config.defaultTabbycatVersion,
      rounds: 5,
      dir: "/tmp/theirs",
    });
    await getDb().query("UPDATE instances SET deleted_at = ? WHERE id = ?").run(Date.now(), mine.id);
    expect((await listInstancesForUser(alice)).length).toBe(0);
    expect((await listInstancesForUser(bob)).length).toBe(1);
  });
});
