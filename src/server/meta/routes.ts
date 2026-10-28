import type { Hono } from "hono";
import { config } from "../config";
import { getDb } from "../db";
import { currentUser } from "../lib/guards";
import type { AppEnv } from "../http/app";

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
