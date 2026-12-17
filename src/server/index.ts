import path from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { config } from "./config";
import { createLogger } from "./lib/logger";
import { runMigrations } from "./db/migrate";
import { createApp, securityHeaders } from "./http/app";
import { handleTournamentHostRequest, handleTournamentRequest } from "./http/proxy";
import { startWorker, stopWorkerAndDrain } from "./jobs/worker";
import { reconcileInstances } from "./boot";
import { bootstrapAdministratorFromEnv } from "./admin/bootstrap";
import { purgeExpiredSessions } from "./auth/sessions";
import { startRateLimitJanitor } from "./lib/ratelimit";
import { checkPrerequisites } from "./tabbycat/prereqs";
import { recoverInterruptedOperations } from "./ai/operations";
import { validateStorageConfiguration } from "./storage";
import { checkDatabase } from "./db";

const log = createLogger("server");

const distDir = path.join(process.cwd(), "dist");

const staticHeaders = securityHeaders;

function serveSpa(req: Request): Response {
  const url = new URL(req.url);
  const headers = staticHeaders();
  const requested = path.join(process.cwd(), "dist", decodeURIComponent(url.pathname));
  const isAsset = url.pathname.startsWith("/assets/");
  if (isAsset && existsSync(requested) && requested.startsWith(distDir)) {
    const file = Bun.file(requested);
    return new Response(file.stream(), {
      headers: {
        ...headers,
        "Content-Type": file.type || "application/octet-stream",
        "Cache-Control": "public, max-age=31536000, immutable",
      },
    });
  }
  const indexPath = path.join(distDir, "index.html");
  if (!existsSync(indexPath)) {
    return new Response(
      `<!doctype html><html><body style="font-family:system-ui;background:#0b0f14;color:#e6edf3;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center"><h1>Lintel</h1><p>The web interface bundle has not been built yet. Run <code>bun run build</code>.</p></div></body></html>`,
      { status: 503, headers: { "Content-Type": "text/html; charset=utf-8", ...headers } },
    );
  }
  return new Response(readFileSync(indexPath), {
    headers: { ...headers, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" },
  });
}

async function main() {
  log.info("starting Lintel", {
    bindAddress: config.host,
    port: config.port,
    dataDir: config.dataDir,
    publicHostname: config.publicHostname || undefined,
    allocationIp: config.allocationIp || undefined,
  });
  const database = await checkDatabase();
  if (!database.ok) {
    throw new Error(`The application database is not reachable: ${database.message}`);
  }
  const migrations = await runMigrations();
  if (migrations.applied.length > 0) log.info("applied migrations", { versions: migrations.applied });
  await bootstrapAdministratorFromEnv();
  if (config.secretKeyGenerated) {
    log.info("generated a master key for this data directory (set LINTEL_SECRET_KEY to pin it)");
  }

  // Fail fast when files would silently live on a disposable disk.
  validateStorageConfiguration();
  const app = createApp();
  startWorker();
  startRateLimitJanitor();

  // Expire old sessions occasionally.
  const sessionSweeper = setInterval(() => {
    void purgeExpiredSessions()
      .then((removed) => {
        if (removed > 0) log.debug("purged expired sessions", { removed });
      })
      .catch(() => undefined);
  }, 60 * 60_000);
  sessionSweeper.unref?.();

  const server = Bun.serve({
    port: config.port,
    hostname: config.host,
    idleTimeout: 120,
    fetch: async (req, server) => {
      const url = new URL(req.url);
      // The real socket address is passed through to the app so rate limits key
      // on something a caller cannot forge with an X-Forwarded-For header.
      const peerAddress = server.requestIP(req)?.address ?? "";
      // A tournament's own hostname is a front door to that one tournament.
      // This is checked before the path, so `<slug>.lintel.goldens.dev/` serves
      // the tournament while `/api/*` and the app bundle keep working there.
      const hosted = await handleTournamentHostRequest(req, url);
      if (hosted) return hosted;

      // Every /t path belongs to a hosted tournament. It must never fall
      // through to the Lintel single-page app: serving the dashboard at a
      // tournament address is what made Tabbycat look unreachable.
      if (url.pathname === "/t" || url.pathname.startsWith("/t/")) {
        const proxied = await handleTournamentRequest(req, url);
        if (proxied) return proxied;
        return new Response(
          `<!doctype html><html><body data-lintel-proxy-error="true" style="font-family:system-ui;background:#0b0f14;color:#e6edf3;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center"><h1 style="font-size:20px">No tournament is hosted at this address</h1></div></body></html>`,
          { status: 404, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
        );
      }
      if (url.pathname.startsWith("/api/")) {
        return app.fetch(req, { peerAddress });
      }
      return serveSpa(req);
    },
  });

  const configuredUrl = config.publicHostname
    ? `${process.env.LINTEL_PUBLIC_SCHEME ?? "http"}://${config.publicHostname}:${server.port}`
    : null;
  log.info("listening", {
    bindAddress: config.host,
    port: server.port,
    accessUrl: configuredUrl ?? undefined,
    allocation: config.allocationIp ? `${config.allocationIp}:${server.port}` : undefined,
    publicUrlNote: configuredUrl
      ? "Using LINTEL_PUBLIC_HOSTNAME; verify the panel allocation and external routing match this hostname."
      : "Public hostname is not configured. Use the panel allocation IP and port to construct the access URL; 0.0.0.0 is only the bind address.",
  });

  // Assistant operations cannot survive a restart mid-turn. Close them out
  // before serving so no operation stays "running" forever; the tournament
  // work those tools started continues in the durable job queue.
  try {
    const recoveredOperations = await recoverInterruptedOperations();
    if (recoveredOperations.recovered > 0) {
      log.info("closed out interrupted assistant operations", recoveredOperations);
    }
  } catch (err) {
    log.warn("assistant operation recovery failed", { message: err instanceof Error ? err.message : String(err) });
  }

  // Background reconciliation and prerequisite probing (non-fatal).
  void reconcileInstances()
    .then(() => log.info("instance reconciliation complete"))
    .catch((err) => log.error("reconciliation failed", { message: err instanceof Error ? err.message : String(err) }));
  void checkPrerequisites(true)
    .then((items) => {
      const missing = items.filter((i) => !i.ok);
      if (missing.length > 0) {
        log.warn("host is missing prerequisites for the hosting engine", { missing });
      } else {
        log.info("all hosting prerequisites found");
      }
    })
    .catch(() => undefined);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info("shutting down", { signal });
    // Finish or requeue background work before the process goes away. Instance
    // processes are children of this one and exit with it; the next boot
    // restarts the ones that were running.
    const drained = await stopWorkerAndDrain(8_000).catch(() => ({ waited: 0, requeued: 0 }));
    log.info("worker drained", drained);
    server.stop(true);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  log.error("fatal startup error", { message: err instanceof Error ? err.message : String(err), stack: err instanceof Error ? err.stack : undefined });
  process.exit(1);
});
