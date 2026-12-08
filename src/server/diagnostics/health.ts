import { accessSync, constants, existsSync, readFileSync, statSync, statfsSync } from "node:fs";
import { config } from "../config";
import { getDb } from "../db";
import type { HealthReport, HealthCheckItem } from "../../shared/types";
import type { InstanceRow } from "../instances/service";
import { isProcessAlive } from "../tabbycat/exec";
import { probeInstance, instancePaths } from "../tabbycat/runtime";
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

async function proxyCheck(instance: InstanceRow): Promise<HealthCheckItem> {
  if (instance.status !== "running") {
    return item("proxy", "Tournament address", "unknown", "Skipped because the tournament is not running.");
  }
  try {
    const res = await fetch(`${config.baseUrl}/t/${instance.slug}/`, {
      redirect: "manual",
      signal: AbortSignal.timeout(6000),
      headers: { "user-agent": "lintel-health-check" },
    });
    // 401 on a private tournament is expected: the proxy answered and asked
    // for a Lintel sign-in. A 502/503/504 means the tournament server did not.
    if (res.status === 401 || res.status === 403) {
      return item("proxy", "Tournament address", "ok", "Reachable. Private tournaments ask visitors to sign in first.");
    }
    if (res.status >= 500) {
      return item(
        "proxy",
        "Tournament address",
        "failing",
        `The address answered with HTTP ${res.status}, which usually means the tournament server is not responding.`,
        "Try Start or Restart on the Hosting page, then check again.",
      );
    }
    if (res.status >= 400) {
      return item("proxy", "Tournament address", "attention", `The address answered with HTTP ${res.status}.`);
    }
    return item("proxy", "Tournament address", "ok", `Reachable (HTTP ${res.status}).`);
  } catch (err) {
    return item(
      "proxy",
      "Tournament address",
      "unknown",
      `Lintel could not reach its own public address from the server (${err instanceof Error ? err.message : String(err)}). This can happen on a private network even though the tournament itself is fine.`,
    );
  }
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

  // 3. The public /t/<slug>/ address.
  checks.push(await proxyCheck(instance));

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
  const lastJob = getDb()
    .query(
      "SELECT type, status, error, finished_at FROM jobs WHERE instance_id = ? AND type IN ('instance.deploy','instance.redeploy','maintenance.update','maintenance.restore') ORDER BY created_at DESC LIMIT 1",
    )
    .get(instance.id) as { type: string; status: string; error: string | null; finished_at: number | null } | undefined;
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
