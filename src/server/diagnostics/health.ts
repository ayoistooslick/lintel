import { accessSync, constants, existsSync, readFileSync, statSync, statfsSync } from "node:fs";
import { config } from "../config";
import { getDb } from "../db";
import type { HealthReport, HealthCheckItem } from "../../shared/types";
import type { InstanceRow } from "../instances/service";
import { isProcessAlive } from "../tabbycat/exec";
import { probeInstance, instancePaths } from "../tabbycat/runtime";
import { probeAuthenticatedAccess, probePublicRoute, probeTabbycatAreas } from "../tabbycat/access";
import { handleTournamentRequest } from "../http/proxy";
import { instanceDbName, isPostgresAvailableForHosting, runInstanceSql } from "../tabbycat/postgres";

/**
 * Read-only diagnostics for one tournament.
 *
 * Every item reports what was actually checked. A check that could not run says
 * so instead of pretending to pass, and nothing here changes the tournament:
 * repairs stay explicit actions on the Hosting and Maintenance pages.
 */

function item(
  id: string,
  label: string,
  status: HealthCheckItem["status"],
  detail: string,
  nextStep?: string,
): HealthCheckItem {
  return { id, label, status, detail, nextStep };
}

function recentLogErrors(instance: InstanceRow): { count: number; sample: string | null } {
  const logFile = instancePaths(instance).gunicornLog;
  if (!existsSync(logFile)) return { count: 0, sample: null };
  try {
    const size = statSync(logFile).size;
    const start = Math.max(0, size - 64 * 1024);
    const text = readFileSync(logFile, "utf8").slice(start);
    const lines = text.split("\n");
    const matches = lines.filter((line) => /(\bERROR\b|\bCRITICAL\b|Traceback \(most recent call last\))/.test(line));
    return { count: matches.length, sample: matches.length > 0 ? matches[matches.length - 1]!.slice(0, 300) : null };
  } catch {
    return { count: 0, sample: null };
  }
}

function diskCheck(): HealthCheckItem {
  try {
    const stats = statfsSync(config.dataDir);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    const freeGb = freeBytes / 1024 ** 3;
    if (freeBytes < 200 * 1024 ** 2) {
      return item(
        "storage",
        "Free space",
        "failing",
        `Only ${freeGb.toFixed(1)} GB is free. Backups and updates need room to write.`,
        "Free some space or move old backups before doing anything else.",
      );
    }
    if (freeBytes < 1024 ** 3) {
      return item(
        "storage",
        "Free space",
        "attention",
        `${freeGb.toFixed(1)} GB free — running low.`,
        "Consider deleting old backups you no longer need.",
      );
    }
    return item("storage", "Free space", "ok", `${freeGb.toFixed(1)} GB free.`);
  } catch {
    return item("storage", "Free space", "unknown", "Lintel could not read the disk's free space on this host.");
  }
}

/**
 * The public route, exercised through the same routing function the HTTP server
 * uses. This must return Tabbycat itself: a listening gunicorn used to be
 * enough to report "healthy" even when the browser got the Lintel page.
 */
async function publicRouteCheck(instance: InstanceRow): Promise<HealthCheckItem> {
  const layer = await probePublicRoute(instance);
  return item(
    "route",
    "Public tournament address",
    layer.status,
    layer.detail,
    layer.status === "failing" ? "Start or restart the tournament, then check again. If it persists, rebuild it from the Hosting page." : undefined,
  );
}

/**
 * A public Tabbycat page that is easy to miss: the motions and info-slide tab.
 * It is checked on its own because the welcome page can work while this page
 * returns an error, and that is exactly what an organiser reports as "the motion
 * information is broken". The real status and the tournament's own log line are
 * reported, so the page is never replaced with a generic failure.
 */
async function motionsPageCheck(instance: InstanceRow): Promise<HealthCheckItem> {
  const path = `/t/${instance.slug}/motions/`;
  try {
    const url = new URL(`http://127.0.0.1${path}`);
    const res = await handleTournamentRequest(new Request(url, { headers: { "user-agent": "lintel-health-check" } }), url, {
      instance,
      internal: true,
    });
    if (!res) {
      return item("motions", "Public motions and info slides", "failing", "Lintel did not route the motions page to the tournament.");
    }
    if (res.status >= 500) {
      const body = await res.text().catch(() => "");
      const known = /ValueError: ([^\n]+)/.exec(body)?.[1];
      const logged = recentLogErrors(instance).sample;
      return item(
        "motions",
        "Public motions and info slides",
        "failing",
        `The page returned HTTP ${res.status}.${known ? ` Tabbycat reported: ${known.trim()}` : ""}${logged ? ` Last log line: ${logged}` : " The technical log on the tournament page has the full traceback."}`,
        "Open the Motions tab on the tournament page to read the error, then rebuild the tournament from Hosting if it persists.",
      );
    }
    if (res.status === 404 || res.status === 403) {
      return item(
        "motions",
        "Public motions and info slides",
        "attention",
        `The page is turned off for this tournament (HTTP ${res.status}). Turn on “Public motions” in the tournament's public settings to publish them.`,
      );
    }
    if (res.status >= 400) {
      return item("motions", "Public motions and info slides", "attention", `The page answered with HTTP ${res.status}.`);
    }
    return item("motions", "Public motions and info slides", "ok", `Served by Tabbycat (HTTP ${res.status}).`);
  } catch (err) {
    return item(
      "motions",
      "Public motions and info slides",
      "unknown",
      `Could not check the page: ${err instanceof Error ? err.message : String(err)}.`,
    );
  }
}

/** The stored username and password, tested through Tabbycat's login form. */
async function signInCheck(instance: InstanceRow): Promise<HealthCheckItem> {
  const layer = await probeAuthenticatedAccess(instance);
  return item(
    "signin",
    "Tabbycat credentials",
    layer.status,
    layer.detail,
    layer.status === "failing"
      ? "Open the tournament page and use Repair credentials if the stored password is missing or rejected."
      : undefined,
  );
}

export async function runInstanceDiagnostics(instance: InstanceRow): Promise<HealthReport> {
  const checks: HealthCheckItem[] = [];
  const paths = instancePaths(instance);
  const running = ["running", "error"].includes(instance.status);

  // 1. The tournament process.
  const processAlive = running && instance.pid ? await isProcessAlive(instance.pid) : false;
  if (!running) {
    checks.push(
      item(
        "process",
        "Tournament server",
        instance.status === "stopped" ? "attention" : "failing",
        `Not running (status: ${instance.status}).`,
        instance.status === "stopped" ? "Press Start on the Hosting page when you need it." : "Open Hosting and start or redeploy it.",
      ),
    );
  } else if (processAlive) {
    checks.push(item("process", "Tournament server", "ok", `Running as process ${instance.pid}.`));
  } else {
    checks.push(
      item("process", "Tournament server", "failing", "Lintel recorded the tournament as running, but its process is gone.", "Start the tournament again from the Hosting page."),
    );
  }

  // 2. Its port on the local machine.
  let probe: { ok: boolean; httpStatus: number | null; message: string } = {
    ok: false,
    httpStatus: null,
    message: "Not checked because the process is not running",
  };
  if (processAlive) {
    probe = await probeInstance(instance).catch((err) => ({
      ok: false,
      httpStatus: null,
      message: err instanceof Error ? err.message : String(err),
    }));
  }
  checks.push(
    probe.ok
      ? item("port", "Tournament connection", "ok", `${probe.message} on its local port.`)
      : item(
          "port",
          "Tournament connection",
          processAlive ? "failing" : "unknown",
          processAlive ? `The tournament did not answer on its port: ${probe.message}.` : "Skipped because the tournament is not running.",
          processAlive ? "Restart the tournament, then check again." : undefined,
        ),
  );

  // 3. The public /t/<slug>/ address, the sign-in it hands off to, and each
  // Tabbycat area by name. The welcome page can work while /admin/ 404s, so
  // "the tournament opens" is not enough to call the interface healthy.
  if (running && processAlive) {
    checks.push(await publicRouteCheck(instance));
    checks.push(await motionsPageCheck(instance));
    checks.push(await signInCheck(instance));
    const areas = await probeTabbycatAreas(instance);
    const broken = Object.entries(areas).filter(([, layer]) => layer.status === "failing");
    checks.push(
      broken.length === 0
        ? item("areas", "Public, assistant and admin pages", "ok", "All three Tabbycat areas answered.")
        : item(
            "areas",
            "Public, assistant and admin pages",
            "failing",
            broken.map(([name, layer]) => `${name}: ${layer.detail}`).join(" "),
            "Rebuild the tournament from the Hosting page if this keeps happening; the rebuild keeps its data.",
          ),
    );
  } else {
    checks.push(item("route", "Public tournament address", "unknown", "Skipped because the tournament is not running."));
    checks.push(item("motions", "Public motions and info slides", "unknown", "Skipped because the tournament is not running."));
    checks.push(item("signin", "Tabbycat sign-in", "unknown", "Skipped because the tournament is not running."));
    checks.push(item("areas", "Public, assistant and admin pages", "unknown", "Skipped because the tournament is not running."));
  }

  // 4. PostgreSQL.
  const pgOk = await isPostgresAvailableForHosting().catch(() => false);
  checks.push(
    pgOk
      ? item("postgres", "Database server", "ok", "PostgreSQL is reachable.")
      : item(
          "postgres",
          "Database server",
          "failing",
          "Lintel cannot reach PostgreSQL, so the tournament cannot read or save its data.",
          "Start PostgreSQL on the server or check LINTEL_PG_* settings.",
        ),
  );

  // 5. This tournament's own database.
  if (pgOk) {
    try {
      const result = await runInstanceSql(instanceDbName(instance), "SELECT 1");
      checks.push(
        result.includes("1")
          ? item("database", "Tournament database", "ok", "The tournament's database answered a test query.")
          : item("database", "Tournament database", "attention", "The database answered, but not with the expected result."),
      );
    } catch (err) {
      checks.push(
        item(
          "database",
          "Tournament database",
          "failing",
          `Lintel could not open the tournament's database: ${err instanceof Error ? err.message : String(err)}.`,
          "This usually needs a redeploy from the Hosting page.",
        ),
      );
    }
  } else {
    checks.push(item("database", "Tournament database", "unknown", "Not checked because PostgreSQL was not reachable."));
  }

  // 6. The last deployment or maintenance job.
  const lastJob = await getDb().get<{ type: string; status: string; error: string | null; finished_at: number | null }>(
    "SELECT type, status, error, finished_at FROM jobs WHERE instance_id = ? AND type IN ('instance.deploy','instance.redeploy','maintenance.update','maintenance.restore') ORDER BY created_at DESC LIMIT 1",
    instance.id,
  );
  if (!lastJob) {
    checks.push(item("jobs", "Last setup operation", "unknown", "No deployment or maintenance operation has run yet."));
  } else if (lastJob.status === "failed") {
    checks.push(
      item(
        "jobs",
        "Last setup operation",
        "failing",
        `${lastJob.type.replace(/[._]/g, " ")} failed: ${lastJob.error ?? "no reason was recorded"}.`,
        "Open the Hosting page and read the failed job's log before retrying.",
      ),
    );
  } else if (lastJob.status === "running" || lastJob.status === "queued") {
    checks.push(item("jobs", "Last setup operation", "attention", `${lastJob.type.replace(/[._]/g, " ")} is still running.`));
  } else {
    checks.push(item("jobs", "Last setup operation", "ok", `The last ${lastJob.type.replace(/[._]/g, " ")} finished successfully.`));
  }

  // 7. Media and import folders.
  const mediaProblem = (() => {
    if (!existsSync(paths.media)) return "The media folder has not been created yet.";
    try {
      accessSync(paths.media, constants.W_OK);
      return null;
    } catch {
      return "The media folder is not writable.";
    }
  })();
  const importsProblem = (() => {
    if (!existsSync(paths.importDir)) return "The imports folder has not been created yet.";
    try {
      accessSync(paths.importDir, constants.W_OK);
      return null;
    } catch {
      return "The imports folder is not writable.";
    }
  })();
  if (!mediaProblem && !importsProblem) {
    checks.push(item("files", "Tournament files", "ok", "Media and import folders exist and are writable."));
  } else {
    checks.push(
      item(
        "files",
        "Tournament files",
        "attention",
        [mediaProblem, importsProblem].filter(Boolean).join(" "),
        "Redeploying the tournament recreates these folders without touching its data.",
      ),
    );
  }

  // 8. Storage.
  checks.push(diskCheck());

  // 9. Recent errors in the tournament log.
  const errors = recentLogErrors(instance);
  if (!existsSync(paths.gunicornLog)) {
    checks.push(item("logs", "Server log", "unknown", "No tournament log exists yet, so there were no recent errors to read."));
  } else if (errors.count > 0) {
    checks.push(
      item(
        "logs",
        "Server log",
        "attention",
        `${errors.count} error line(s) in the recent log. Latest: ${errors.sample ?? "unknown"}`,
        "If the tournament is not opening, restart it and read the full log on its Hosting page.",
      ),
    );
  } else {
    checks.push(item("logs", "Server log", "ok", "No errors in the recent part of the log."));
  }

  const failing = checks.filter((check) => check.status === "failing");
  const attention = checks.filter((check) => check.status === "attention");
  const unknown = checks.filter((check) => check.status === "unknown");
  const overall: HealthReport["status"] =
    failing.length > 0 ? "failing" : attention.length > 0 ? "attention" : checks.every((c) => c.status === "ok") ? "ok" : "unknown";
  const summary =
    overall === "ok"
      ? "Everything Lintel could check is working."
      : overall === "failing"
        ? `${failing.length} thing(s) are not working. Start with: ${failing[0]!.label}.`
        : overall === "attention"
          ? `${attention.length} thing(s) need attention, but the tournament may still work.`
          : "Lintel could not check enough to judge this tournament's health.";

  return {
    status: overall,
    summary,
    checks,
    checkedAt: Date.now(),
    counts: { ok: checks.filter((c) => c.status === "ok").length, attention: attention.length, failing: failing.length, unknown: unknown.length },
  };
}
