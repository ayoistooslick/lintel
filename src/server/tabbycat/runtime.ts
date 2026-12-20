import path from "node:path";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { config } from "../config";
import { createLogger } from "../lib/logger";
import { renderLintelSettings } from "./settingsTemplate";
import {
  isProcessAlive,
  signalAndWait,
  spawnDetached,
  type SpawnedProcess,
} from "./exec";
import type { InstanceRow } from "../instances/service";
import { instanceDbName, pgEnv } from "./postgres";
import { venvDir } from "./prepare";
import { getObjectStore } from "../storage";
import { mediaObjectPrefix } from "../storage/keys";
import { s3OptionsFromEnv } from "../storage/s3";
import { migrateLocalMediaToObjectStore } from "../storage/media";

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
  // Django's script name is Lintel's mount for the whole Tabbycat project, not
  // the tournament's address: the tournament slug is the first segment Django
  // resolves, not a proxy prefix. Static and media keep the slug because Lintel
  // serves those itself under /t/<slug>/.
  const mount = "/t";
  const prefix = `${mount}/${instance.slug}`;
  const store = getObjectStore();
  const s3 = store.driver === "s3" ? s3OptionsFromEnv() : null;
  const mediaStorageEnv: Record<string, string> =
    store.driver === "s3" && s3
      ? {
          LINTEL_MEDIA_STORAGE: "s3",
          LINTEL_MEDIA_PREFIX: mediaObjectPrefix(instance.id),
          LINTEL_S3_ENDPOINT: s3.endpoint,
          LINTEL_S3_REGION: s3.region,
          LINTEL_S3_BUCKET: s3.bucket,
          LINTEL_S3_ACCESS_KEY_ID: s3.accessKeyId,
          LINTEL_S3_SECRET_ACCESS_KEY: s3.secretAccessKey,
          ...(s3.sessionToken ? { LINTEL_S3_SESSION_TOKEN: s3.sessionToken } : {}),
        }
      : { LINTEL_MEDIA_STORAGE: "local" };
  return {
    DJANGO_SETTINGS_MODULE: "lintel_settings",
    LINTEL_DJANGO_SECRET_KEY: djangoSecretFor(instance),
    ...pgEnv(instanceDbName(instance)),
    ...mediaStorageEnv,
    LINTEL_MEDIA_ROOT: paths.media,
    LINTEL_MEDIA_URL: `${prefix}/media/`,
    LINTEL_STATIC_ROOT: paths.staticRoot,
    LINTEL_STATIC_URL: `${prefix}/static/`,
    LINTEL_SCRIPT_NAME: mount,
    LINTEL_PUBLIC_PREFIX: prefix,
    LINTEL_SESSION_COOKIE_NAME: `sessionid_${instance.slug}`,
    LINTEL_CSRF_COOKIE_NAME: `csrftoken_${instance.slug}`,
    LINTEL_COOKIE_PATH: mount,
    LINTEL_COOKIE_SECURE:
      config.baseUrl.startsWith("https://") || process.env.NODE_ENV === "production" ? "1" : "0",
    // A tournament is served from its own subdomain as well as the primary
    // site. Django's same-origin check already covers those hosts, and the
    // wildcard entry keeps CSRF working if a proxy ever names the scheme
    // differently.
    LINTEL_CSRF_TRUSTED_ORIGINS: [
      config.baseUrl,
      config.tournamentDomain ? `https://*.${config.tournamentDomain}` : "",
    ]
      .filter(Boolean)
      .join(","),
    LINTEL_CACHE_LOCATION: `lintel-${instance.slug}`,
    DJANGO_LOG_LEVEL: "INFO",
    WEB_CONCURRENCY: String(config.nodeMaxWorkers),
  };
}

/**
 * Write (or refresh) the generated Django settings for an instance.
 *
 * Called on every start, deploy and update so an instance always runs with the
 * settings this version of Lintel expects, including the preference-cache
 * setting that keeps Lintel's edits visible to the running server.
 * Returns true when the file content actually changed.
 */
export function writeInstanceSettings(instance: InstanceRow): boolean {
  const djangoDir = instancePaths(instance).djangoDir;
  const settingsPath = path.join(djangoDir, "lintel_settings.py");
  const contents = renderLintelSettings();
  const previous = existsSync(settingsPath) ? readFileSync(settingsPath, "utf8") : null;
  if (previous !== contents) writeFileSync(settingsPath, contents);

  // Tabbycat's settings/__init__.py unconditionally includes local.py, but
  // local.py is gitignored and never present in a clone. A minimal stub
  // satisfies the include; its contents land in the `settings` package
  // namespace only and are not inherited by lintel_settings (which imports
  // from settings.core directly and overrides everything relevant).
  const localPath = path.join(djangoDir, "settings", "local.py");
  if (!existsSync(localPath)) {
    writeFileSync(
      localPath,
      "# Generated by Lintel. Lintel supplies its own settings module\n" +
        "# (lintel_settings); this file only satisfies the upstream include.\n" +
        "ON_LOCAL = True\n",
    );
  }
  return previous !== contents;
}

const running = new Map<string, SpawnedProcess>();

export async function startInstanceProcess(instance: InstanceRow): Promise<number> {
  // Nothing must ever bind Lintel's own listening port; allocation already
  // avoids it, so finding it here means stale state.
  if (instance.port === config.port) {
    throw new Error(
      `Tournament ${instance.slug} was assigned Lintel's own listening port (${config.port}) and cannot start until its port is reassigned`,
    );
  }
  const paths = instancePaths(instance);
  // Resolved through prepare.ts: a hosted image keeps the environment in the
  // shared, read-only bundle instead of the writable cache.
  const venvBin = path.join(venvDir(instance.tabbycat_version), "bin");
  // Existing local uploads are copied once into durable media storage before
  // Django starts using the remote backend. The migration never overwrites a
  // newer object and is safe to repeat after a restart.
  await migrateLocalMediaToObjectStore(instance.id, paths.media);
  const existing = running.get(instance.id);
  if (existing && (await isProcessAlive(existing.pid))) return existing.pid;
  writeInstanceSettings(instance);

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
  attempts?: number;
  transient?: boolean;
}

/**
 * Probe the instance directly on its loopback port.
 *
 * A single refused/reset connection or timeout is often a Gunicorn worker
 * recycling or a brief restart. Retry a few times with exponential backoff so
 * a transient blip does not become a false "disconnected" state. A genuine
 * outage still fails after the retries and is reported honestly.
 */
export async function probeInstance(instance: InstanceRow): Promise<ProbeResult> {
  if (!(await isProcessAlive(instance.pid ?? 0))) {
    return { ok: false, httpStatus: null, message: "Process is not running", attempts: 0, transient: false };
  }
  const maxAttempts = 3;
  let last: ProbeResult = { ok: false, httpStatus: null, message: "not checked" };
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      // Probe the tournament's own base path, not the Django site index. The
      // site index can answer while this tournament's pages are broken.
      const res = await fetch(`http://127.0.0.1:${instance.port}/${instance.slug}/`, {
        redirect: "manual",
        signal: AbortSignal.timeout(4000),
      });
      if (res.status >= 500) {
        last = { ok: false, httpStatus: res.status, message: `Server returned HTTP ${res.status}`, attempts: attempt };
        // 500 is an application error; 502/503/504 can be a worker restarting.
        if (res.status === 500 || attempt === maxAttempts) break;
      } else {
        return { ok: true, httpStatus: res.status, message: `Responding with HTTP ${res.status}`, attempts: attempt };
      }
    } catch (err) {
      last = {
        ok: false,
        httpStatus: null,
        message: err instanceof Error ? err.message : String(err),
        attempts: attempt,
      };
      if (attempt === maxAttempts) break;
    }
    await Bun.sleep(200 * 2 ** (attempt - 1));
  }
  return { ...last, transient: (last.attempts ?? 1) > 1 };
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
