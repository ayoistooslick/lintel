import type { Hono } from "hono";
import { config } from "../config";
import { getDb } from "../db";
import { currentUser } from "../lib/guards";
import type { AppEnv } from "../http/app";
import { getObjectStore } from "../storage";

export function registerMetaRoutes(app: Hono<AppEnv>) {
  app.get("/api/health", (c) => {
    const dbOk = (() => {
      try {
        getDb().query("SELECT 1").get();
        return true;
      } catch {
        return false;
      }
    })();
    return c.json({ ok: dbOk, service: "lintel", time: new Date().toISOString() });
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
    let metadataDatabase = false;
    try {
      getDb().query("SELECT 1").get();
      metadataDatabase = true;
    } catch {
      metadataDatabase = false;
    }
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
    return c.json({ configured: config.supportUrl !== "", link: config.supportUrl || null });
  });

  app.get("/api/deposit", (c) => {
    // Deposits are not part of this version. The endpoint exists so the UI can
    // state the unavailable status truthfully; nothing is collected anywhere.
    return c.json({
      available: false,
      message: "Deposits are not available yet. Lintel is currently free for all tournament hosts.",
    });
  });

  app.get("/api/hosting/status", async (c) => {
    currentUser(c);
    const available = await import("../tabbycat/postgres").then((m) => m.isPostgresAvailableForHosting());
    return c.json({ hostingAvailable: available, note: available ? undefined : "PostgreSQL is not reachable; hosting new tournaments requires a running PostgreSQL cluster Lintel can talk to." });
  });

  app.get("/api/versions", (c) => {
    currentUser(c);
    return c.json({
      versions: config.tabbycatVersions,
      default: config.defaultTabbycatVersion,
    });
  });

  app.get("/api/meta", (c) => {
    const user = c.get("user");
    return c.json({
      baseUrl: config.baseUrl,
      maxInstances: config.maxInstances,
      user: user
        ? { id: user.id, email: user.email, name: user.name, role: user.role }
        : null,
    });
  });
}
