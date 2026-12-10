import { beforeEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { existsSync } from "node:fs";
import { freshDb } from "./helpers";
import { config } from "../../src/server/config";
import { createInstanceRow, getInstance, updateInstance, getInstanceBySlug } from "../../src/server/instances/service";
import { deployInstance } from "../../src/server/providers/localProcess";
import { handleTournamentRequest } from "../../src/server/http/proxy";
import { insertUserDirect } from "./helpers";
import { createSession } from "../../src/server/auth/sessions";

describe("deployment failure handling", () => {
  beforeEach(async () => await freshDb());

  test("an invalid version fails the deployment with a meaningful error and marks the instance failed", async () => {
    const userId = await insertUserDirect("deployer@example.test");
    const instance = await createInstanceRow({
      userId,
      name: "Doomed",
      slug: "doomed-tourn",
      version: "v9.9.9-not-real",
      rounds: 5,
      dir: path.join(config.instancesDir, "doomed-tourn"),
    });
    const events: string[] = [];
    let threw = false;
    try {
      await deployInstance(instance.id, (message) => events.push(message));
    } catch (err) {
      threw = true;
      expect(err instanceof Error).toBe(true);
    }
    expect(threw).toBe(true);
    const after = (await getInstance(instance.id))!;
    expect(after.status).toBe("failed");
    expect(after.last_error).toBeTruthy();
    expect(events.some((e) => e.toLowerCase().includes("fail"))).toBe(true);
    expect(existsSync(path.join(instance.dir, "code"))).toBe(false);
  });
});

describe("tournament proxy gating", () => {
  beforeEach(async () => await freshDb());

  test("unknown tournament paths 404", async () => {
    const res = await handleTournamentRequest(
      new Request("http://localhost/t/does-not-exist/"),
      new URL("http://localhost/t/does-not-exist/"),
    );
    expect(res?.status).toBe(404);
  });

  test("private instances require a Lintel session", async () => {
    const userId = await insertUserDirect("private@example.test");
    await createInstanceRow({
      userId,
      name: "Private",
      slug: "private-tourn",
      version: config.defaultTabbycatVersion,
      rounds: 5,
      dir: path.join(config.instancesDir, "private-tourn"),
    });
    // Pin a port where nothing is listening so the proxy attempt fails with a
    // connection error (502) instead of hitting whatever else is on the host.
    await updateInstance((await getInstanceBySlug("private-tourn"))!.id, { status: "running", pid: 4242, port: 65533 });
    const anon = await handleTournamentRequest(
      new Request("http://localhost/t/private-tourn/"),
      new URL("http://localhost/t/private-tourn/"),
    );
    expect(anon?.status).toBe(401);

    // A non-owner session still cannot reach it.
    const strangerSession = await createSession(await insertUserDirect("stranger@example.test"), "test");
    const stranger = await handleTournamentRequest(
      new Request("http://localhost/t/private-tourn/", { headers: { cookie: `lintel_session=${strangerSession.token}` } }),
      new URL("http://localhost/t/private-tourn/"),
    );
    expect(stranger?.status).toBe(404);

    // The owner's session is allowed through to the proxy, which fails to
    // connect because no process is listening — proving the gate opened.
    const ownerSession = await createSession(userId, "test");
    const owner = await handleTournamentRequest(
      new Request("http://localhost/t/private-tourn/", { headers: { cookie: `lintel_session=${ownerSession.token}` } }),
      new URL("http://localhost/t/private-tourn/"),
    );
    expect(owner?.status).toBe(502);
  });

  test("stopped instances return a clear 503 page", async () => {
    const userId = await insertUserDirect("stopped@example.test");
    await createInstanceRow({
      userId,
      name: "Stopped",
      slug: "stopped-tourn",
      version: config.defaultTabbycatVersion,
      rounds: 5,
      dir: path.join(config.instancesDir, "stopped-tourn"),
    });
    await updateInstance((await getInstanceBySlug("stopped-tourn"))!.id, { status: "stopped", is_public: 1 });
    const res = await handleTournamentRequest(
      new Request("http://localhost/t/stopped-tourn/"),
      new URL("http://localhost/t/stopped-tourn/"),
    );
    expect(res?.status).toBe(503);
    expect(await res!.text()).toContain("stopped");
  });
});
