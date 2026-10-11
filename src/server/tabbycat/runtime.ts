import path from "node:path";
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { config } from "../config";
import { createLogger } from "../lib/logger";
import {
  isProcessAlive,
  signalAndWait,
  spawnDetached,
  type SpawnedProcess,
} from "./exec";
import type { InstanceRow } from "../instances/service";
import { instanceDbName, pgEnv } from "./postgres";

const log = createLogger("runtime");

export interface InstancePaths {
  root: string;
  code: string;
  djangoDir: string;
  data: string;
  media: string;
  staticRoot: string;
  logs: string;
  gunicornLog: string;
  importDir: string;
}

export function instancePaths(instance: InstanceRow): InstancePaths {
  const root = instance.dir;
  return {
    root,
    code: path.join(root, "code"),
    djangoDir: path.join(root, "code", "tabbycat"),
    data: path.join(root, "data"),
    media: path.join(root, "data", "media"),
    staticRoot: path.join(root, "staticfiles"),
    logs: path.join(root, "logs"),
    gunicornLog: path.join(root, "logs", "tabbycat.log"),
    importDir: path.join(root, "imports"),
  };
}

/** Deterministic per-instance Django SECRET_KEY derived from the master key. */
export function djangoSecretFor(instance: InstanceRow): string {
  return createHash("sha256")
    .update(`${config.secretKey}|tabbycat|${instance.id}`)
    .digest("base64url");
}

export function instanceEnv(instance: InstanceRow): Record<string, string> {
  const paths = instancePaths(instance);
  const prefix = `/t/${instance.slug}`;
  return {
    DJANGO_SETTINGS_MODULE: "lintel_settings",
    LINTEL_DJANGO_SECRET_KEY: djangoSecretFor(instance),
    ...pgEnv(instanceDbName(instance)),
    LINTEL_MEDIA_ROOT: paths.media,
    LINTEL_MEDIA_URL: `${prefix}/media/`,
    LINTEL_STATIC_ROOT: paths.staticRoot,
    LINTEL_STATIC_URL: `${prefix}/static/`,
    LINTEL_SCRIPT_NAME: prefix,
    LINTEL_SESSION_COOKIE_PATH: prefix,
    LINTEL_CSRF_COOKIE_PATH: prefix,
    LINTEL_CSRF_TRUSTED_ORIGINS: config.baseUrl,
    LINTEL_CACHE_LOCATION: `lintel-${instance.slug}`,
    DJANGO_LOG_LEVEL: "INFO",
    WEB_CONCURRENCY: String(config.nodeMaxWorkers),
  };
}

const running = new Map<string, SpawnedProcess>();

export async function startInstanceProcess(instance: InstanceRow): Promise<number> {
  const paths = instancePaths(instance);
  const venvBin = path.join(config.cacheDir, "venvs", instance.tabbycat_version, "bin");
  const existing = running.get(instance.id);
  if (existing && (await isProcessAlive(existing.pid))) return existing.pid;

  const proc = spawnDetached(
    path.join(venvBin, "gunicorn"),
    [
      "wsgi:application",
      "--bind",
      `127.0.0.1:${instance.port}`,
      "--workers",
      String(config.nodeMaxWorkers),
      "--worker-class",
      "sync",
      "--timeout",
      "60",
      "--graceful-timeout",
      "20",
      "--access-logfile",
      "-",
      "--error-logfile",
      "-",
      "--capture-output",
    ],
    {
      cwd: paths.djangoDir,
      env: instanceEnv(instance),
      logFile: paths.gunicornLog,
    },
  );
  running.set(instance.id, proc);
  log.info("instance process started", { instance: instance.slug, pid: proc.pid, port: instance.port });
  return proc.pid;
}

export async function stopInstanceProcess(instance: InstanceRow): Promise<void> {
  const tracked = running.get(instance.id);
  if (tracked) {
    await tracked.stop();
    running.delete(instance.id);
  } else if (instance.pid) {
    await signalAndWait(instance.pid, "SIGTERM", 15_000);
  }
}

export function forgetTrackedProcess(instanceId: string): void {
  running.delete(instanceId);
}

export interface ProbeResult {
  ok: boolean;
  httpStatus: number | null;
  message: string;
}

/** Probe the instance directly on its loopback port. */
export async function probeInstance(instance: InstanceRow): Promise<ProbeResult> {
  if (!(await isProcessAlive(instance.pid ?? 0))) {
    return { ok: false, httpStatus: null, message: "Process is not running" };
  }
  try {
    const res = await fetch(`http://127.0.0.1:${instance.port}/`, {
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
    if (res.status >= 500) {
      return { ok: false, httpStatus: res.status, message: `Server returned HTTP ${res.status}` };
    }
    return { ok: true, httpStatus: res.status, message: `Responding with HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, httpStatus: null, message: err instanceof Error ? err.message : String(err) };
  }
}

export async function waitForHealthy(instance: InstanceRow, timeoutMs: number): Promise<ProbeResult> {
  const deadline = Date.now() + timeoutMs;
  let last: ProbeResult = { ok: false, httpStatus: null, message: "not started" };
  while (Date.now() < deadline) {
    last = await probeInstance(instance);
    if (last.ok) return last;
    await Bun.sleep(1000);
  }
  return last;
}

export function appendInstanceLog(instance: InstanceRow, line: string): void {
  try {
    appendFileSync(instancePaths(instance).gunicornLog, line + "\n");
  } catch {
    /* best effort */
  }
}
