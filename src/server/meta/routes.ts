import type { Hono } from "hono";
import { config } from "../config";
import { checkDatabase } from "../db";
import { currentUser } from "../lib/guards";
import type { AppEnv } from "../http/app";
import { getObjectStore } from "../storage";

export function registerMetaRoutes(app: Hono<AppEnv>) {
  app.get("/api/health", async (c) => {
    const database = await checkDatabase();
    // The hosting platform's commit, when it provides one. This makes a deploy
    // verifiable from outside: the running process reports the exact code it
    // was built from, not just that it answered.
    const commit = (
      process.env.RENDER_GIT_COMMIT ??
      process.env.VERCEL_GIT_COMMIT_SHA ??
      process.env.LINTEL_BUILD_COMMIT ??
      ""
    ).trim();
    return c.json({
      ok: database.ok,
      service: "lintel",
      commit: commit || null,
      time: new Date().toISOString(),
    });
  });

  /**
   * Readiness for a hosting platform's health check.
   *
   * `/api/health` answers "is this process alive"; this answers "can it do its
   * job". A missing object store or unreachable PostgreSQL is reported as 503
   * so a platform does not send traffic to a service that cannot store files or
   * host tournaments. Individual tournaments have their own health report at
   * `/api/instances/:id/diagnostics`.
   */
  app.get("/api/health/ready", async (c) => {
    const metadataDatabase = (await checkDatabase()).ok;
    let storage: { ok: boolean; message: string } = { ok: false, message: "not configured" };
    let storageDriver = "unconfigured";
    try {
      const store = getObjectStore();
      storageDriver = store.driver;
      storage = await store.check().catch((err) => ({
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      }));
    } catch (err) {
      storage = { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
    const hostingDatabase = await import("../tabbycat/postgres")
      .then((m) => m.isPostgresAvailableForHosting())
      .catch(() => false);
    const ready = metadataDatabase && storage.ok;
    return c.json(
      {
        status: ready ? "ready" : "degraded",
        ok: ready,
        checks: {
          metadataDatabase,
          objectStorage: storage.ok,
          storageDriver,
          /** Hosting needs PostgreSQL; sign-in and file downloads do not. */
          hostingDatabase,
        },
      },
      ready ? 200 : 503,
    );
  });

  /**
   * The support page's payment link, if the developer configured one. It is a
   * public link on purpose; credentials never live here.
   */
  app.get("/api/support", (c) => {
    return c.json({ configured: true, link: "https://paystack.shop/pay/supp-lintel" });
  });


  app.get("/api/hosting/status", async (c) => {
    currentUser(c);
    const available = await import("../tabbycat/postgres").then((m) => m.isPostgresAvailableForHosting());
    return c.json({
      hostingAvailable: available,
      note: available
        ? undefined
        : "PostgreSQL is not reachable; hosting new tournaments requires a running PostgreSQL cluster Lintel can talk to.",
    });
  });

  app.get("/api/versions", (c) => {
    currentUser(c);
    return c.json({
      versions: config.tabbycatVersions,
      default: config.defaultTabbycatVersion,
    });
  });

  app.get("/api/meta", async (c) => {
    const user = c.get("user");
    let vapidPublicKey: string | null = null;
    let pushEnabled = false;
    try {
      const mod = await import("../notifications/service");
      vapidPublicKey = mod.vapidKeyPair().publicKey;
      pushEnabled = mod.pushConfigured();
    } catch {
      /* Web Push is optional; in-app notifications still work. */
    }
    return c.json({
      baseUrl: config.baseUrl,
      maxInstances: config.maxInstances,
      /** Public addresses: the wildcard tournament domain and the community invite. */
      tournamentDomain: config.tournamentDomain || null,
      discordInviteUrl: config.discordInviteUrl || null,
      vapidPublicKey,
      pushEnabled,
      user: user ? { id: user.id, email: user.email, name: user.name, role: user.role } : null,
    });
  });
}
