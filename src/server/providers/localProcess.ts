import path from "node:path";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { config } from "../config";
import { runCommand, runCommandOrThrow } from "../tabbycat/exec";
import { ensureVersionReady, checkoutDir, venvDir, type Emit } from "../tabbycat/prepare";
import {
  instanceEnv,
  instancePaths,
  probeInstance,
  startInstanceProcess,
  stopInstanceProcess,
  waitForHealthy,
  writeInstanceSettings,
} from "../tabbycat/runtime";
import { getInstance, updateInstance, type InstanceRow } from "../instances/service";
import { dropInstanceDatabase, ensureInstanceDatabase, ensurePostgresReady, postgresAcceptingConnectionsLocal } from "../tabbycat/postgres";
import { ensureTabbycatAdmin } from "../tabbycat/admin";

const GIT_ENV = {
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "safe.directory",
  GIT_CONFIG_VALUE_0: "*",
  GIT_TERMINAL_PROMPT: "0",
};

/** Copy build artifacts produced by the version cache into an instance tree. */
function copyBuiltArtifacts(version: string, instance: InstanceRow, emit: Emit): void {
  const source = checkoutDir(version);
  const target = instancePaths(instance).code;
  const generated = [
    "tabbycat/static/css",
    "tabbycat/static/fonts",
    "tabbycat/static/js",
    "tabbycat/static/jsi18n",
    "tabbycat/static/vue",
  ];
  for (const rel of generated) {
    const from = path.join(source, rel);
    if (!existsSync(from)) continue;
    const to = path.join(target, rel);
    mkdirSync(path.dirname(to), { recursive: true });
    cpSync(from, to, { recursive: true });
  }

  // The Vue bundle bakes its publicPath at build time. Each instance is served
  // under /t/<slug>/, so rewrite the baked prefix per instance.
  const vueDir = path.join(target, "tabbycat", "static", "vue");
  const needle = "/static/vue/";
  const replacement = `/t/${instance.slug}/static/vue/`;
  let replacements = 0;
  const walk = (dir: string): string[] => {
    if (!existsSync(dir)) return [];
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walk(full));
      else if (entry.name.endsWith(".js")) out.push(full);
    }
    return out;
  };
  for (const filePath of walk(vueDir)) {
    const content = readFileSync(filePath, "utf8");
    if (content.includes(needle)) {
      writeFileSync(filePath, content.split(needle).join(replacement));
      replacements += content.split(needle).length - 1;
    }
  }
  if (replacements === 0) {
    throw new Error(
      `Could not locate the baked asset prefix "${needle}" in the built Vue bundle; refusing to deploy a broken instance`,
    );
  }
  emit(`Adjusted ${replacements} asset URL reference(s) for path prefix /t/${instance.slug}/`, {
    step: "configure",
  });
}

async function cloneInstanceCode(instance: InstanceRow, emit: Emit): Promise<void> {
  const paths = instancePaths(instance);
  if (existsSync(path.join(paths.djangoDir, "manage.py"))) {
    emit("Code tree already present; skipping clone", { step: "code" });
    return;
  }
  emit(`Cloning Tabbycat ${instance.tabbycat_version} for this instance`, { step: "code" });
  mkdirSync(paths.code, { recursive: true });
  await runCommandOrThrow(
    "git",
    ["clone", "--depth", "1", "--branch", instance.tabbycat_version, `file://${mirrorPath()}`, paths.code],
    { timeoutMs: 180_000, env: GIT_ENV, onLine: (l) => emit(l, { level: "debug", step: "code" }) },
  );
}

function mirrorPath(): string {
  return path.join(config.cacheDir, "git-mirror");
}

async function runManage(
  instance: InstanceRow,
  args: string[],
  emit: Emit,
  step: string,
  extraEnv: Record<string, string> = {},
): Promise<{ stdout: string; stderr: string }> {
  const paths = instancePaths(instance);
  const venvPython = path.join(venvDir(instance.tabbycat_version), "bin", "python");
  emit(`$ manage.py ${args.join(" ")}`, { step });
  return runCommandOrThrow(venvPython, ["manage.py", ...args], {
    cwd: paths.djangoDir,
    timeoutMs: 600_000,
    env: { ...GIT_ENV, ...instanceEnv(instance), ...extraEnv },
    onLine: (l) => emit(l, { level: "debug", step }),
  });
}

/**
 * Full deployment of a Tabbycat instance. Every step emits progress; a
 * failure throws with a meaningful message after cleaning up the process.
 */
export async function deployInstance(instanceId: string, emit: Emit): Promise<{ url: string; pid: number }> {
  const instance = getInstance(instanceId);
  if (!instance) throw new Error("Instance record not found");
  const paths = instancePaths(instance);

  const setStep = (patch: Partial<InstanceRow>) => updateInstance(instanceId, patch);

  const previousStatus = instance.status;
  try {
    setStep({ status: "deploying", last_error: null });
    emit(`Deploying "${instance.name}" (${instance.slug}) on port ${instance.port}`, { step: "validate" });

    if (existsSync(paths.root)) {
      emit("Cleaning up a previous partial deployment", { step: "validate" });
      await stopInstanceProcess(instance).catch(() => undefined);
      rmSync(paths.root, { recursive: true, force: true });
    }
    for (const dir of [paths.root, paths.data, paths.media, paths.logs, paths.staticRoot, paths.importDir]) {
      mkdirSync(dir, { recursive: true });
    }

    emit(`Preparing Tabbycat ${instance.tabbycat_version} (one-time per version)`, { step: "prepare" });
    await ensureVersionReady(instance.tabbycat_version, emit);

    await cloneInstanceCode(instance, emit);

    emit("Installing pre-built front-end assets", { step: "configure" });
    copyBuiltArtifacts(instance.tabbycat_version, instance, emit);
    writeInstanceSettings(instance);

    emit("Provisioning the PostgreSQL database", { step: "migrate" });
    await ensurePostgresReady();
    if (!(await postgresAcceptingConnectionsLocal()) && !config.pgAdminUser) {
      throw new Error("PostgreSQL is not available. Lintel cannot deploy without a reachable database cluster.");
    }
    const recreate = previousStatus === "failed" || previousStatus === "error";
    if (recreate) emit("Previous deployment failed; starting from a clean database", { step: "migrate" });
    await ensureInstanceDatabase(instance, { recreate });

    // Note: postgresAcceptingConnectionsLocal is imported from postgres.ts and
    // is intentionally not re-exported as postgresAcceptingConnections here.
    ;

    emit("Creating database schema (migrate)", { step: "migrate" });
    await runManage(instance, ["migrate", "--noinput"], emit, "migrate");

    emit("Collecting static assets", { step: "static" });
    await runManage(instance, ["collectstatic", "--noinput"], emit, "static");

    emit("Creating the Tabbycat administrator account", { step: "admin" });
    // Idempotent: a redeploy over an existing database repairs the account
    // rather than failing on "username already taken". The generated password
    // is deliberately not stored anywhere; organisers reach Tabbycat through
    // Lintel's sign-in hand-off.
    const admin = await ensureTabbycatAdmin({ ...instance, admin_username: "admin" });
    emit(
      admin.created
        ? "Created the tournament administrator account"
        : "Repaired the existing tournament administrator account",
      { step: "admin" },
    );

    emit("Creating the tournament", { step: "tournament" });
    await runManage(
      instance,
      [
        "importtournament",
        // Options before the positional path: Tabbycat's parser rejects
        // positional arguments that follow option flags.
        "--importer",
        "anorak",
        "--slug",
        instance.slug,
        "--name",
        instance.name,
        "--short-name",
        instance.slug,
        "--auto-rounds",
        String(instance.rounds),
        "--force",
        paths.importDir,
      ],
      emit,
      "tournament",
    );

    emit("Starting the application server", { step: "start" });
    const pid = await startInstanceProcess(instance);
    setStep({ pid });

    emit("Verifying that the instance responds", { step: "verify" });
    const probe = await waitForHealthy({ ...instance, pid }, 60_000);
    if (!probe.ok) {
      throw new Error(`Instance did not become healthy: ${probe.message}`);
    }

    setStep({
      status: "running",
      pid,
      admin_username: admin.username,
      admin_password_enc: null,
      health_status: "healthy",
      health_message: probe.message,
      health_checked_at: Date.now(),
      last_error: null,
    });
    emit(`Instance is live at /t/${instance.slug}/`, { step: "verify" });
    return { url: `/t/${instance.slug}/`, pid };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    emit(`Deployment failed: ${message}`, { level: "error", step: "failed" });
    await stopInstanceProcess(instance).catch(() => undefined);
    setStep({ status: "failed", last_error: message, pid: null, health_status: "unhealthy", health_message: message });
    throw err;
  }
}

export async function startStoppedInstance(instanceId: string, emit: Emit): Promise<number> {
  const instance = getInstance(instanceId);
  if (!instance) throw new Error("Instance record not found");
  if (!existsSync(path.join(instancePaths(instance).djangoDir, "manage.py"))) {
    throw new Error("Instance has no code tree; redeploy it first");
  }
  emit(`Starting ${instance.slug}`, { step: "start" });
  const pid = await startInstanceProcess(instance);
  updateInstance(instanceId, { pid });
  const probe = await waitForHealthy({ ...instance, pid }, 45_000);
  updateInstance(instanceId, {
    status: probe.ok ? "running" : "error",
    health_status: probe.ok ? "healthy" : "unhealthy",
    health_message: probe.message,
    health_checked_at: Date.now(),
    last_error: probe.ok ? null : probe.message,
  });
  emit(probe.ok ? `Started (HTTP ${probe.httpStatus})` : `Process started but not healthy: ${probe.message}`, {
    level: probe.ok ? "info" : "error",
    step: "start",
  });
  return pid;
}

export async function stopRunningInstance(instanceId: string, emit: Emit): Promise<void> {
  const instance = getInstance(instanceId);
  if (!instance) throw new Error("Instance record not found");
  emit(`Stopping ${instance.slug}`, { step: "stop" });
  await stopInstanceProcess(instance);
  updateInstance(instanceId, {
    status: "stopped",
    pid: null,
    health_status: "unknown",
    health_message: "Stopped",
    health_checked_at: Date.now(),
  });
  emit("Stopped", { step: "stop" });
}

export async function healthCheckInstance(instanceId: string): Promise<{
  healthy: boolean;
  message: string;
  httpStatus: number | null;
  processAlive: boolean;
  changed: boolean;
}> {
  const instance = getInstance(instanceId);
  if (!instance) throw new Error("Instance record not found");
  const probe = await probeInstance(instance);
  const healthStatus = probe.ok ? "healthy" : "unhealthy";
  const changed = instance.health_status !== healthStatus;
  updateInstance(instanceId, {
    health_status: healthStatus,
    health_message: probe.message,
    health_checked_at: Date.now(),
    ...(instance.status === "running" && !probe.ok ? { status: "error" as const, last_error: probe.message } : {}),
  });
  const fresh = getInstance(instanceId)!;
  return {
    healthy: probe.ok,
    message: probe.message,
    httpStatus: probe.httpStatus,
    processAlive: fresh.pid !== null && probe.httpStatus !== null,
    changed,
  };
}

/** Remove an instance: stop the process and delete its files. */
export async function destroyInstance(instanceId: string, emit: Emit): Promise<void> {
  const instance = getInstance(instanceId);
  if (!instance) return;
  emit(`Stopping and removing ${instance.slug}`, { step: "delete" });
  await stopInstanceProcess(instance);
  if (existsSync(instance.dir)) {
    rmSync(instance.dir, { recursive: true, force: true });
  }
  await dropInstanceDatabase(instance).catch((err) => {
    emit(`Could not drop the instance database: ${err instanceof Error ? err.message : err}`, {
      level: "warning",
      step: "delete",
    });
  });
  emit("Instance files and database removed", { step: "delete" });
}

export interface UpdateOutcome {
  fromVersion: string;
  toVersion: string;
  rolledBack: boolean;
}

/**
 * Update an instance to another Tabbycat version. The caller must have taken a
 * backup first. On failure the previous code tree is restored and restarted.
 */
export async function updateInstanceVersion(
  instanceId: string,
  targetVersion: string,
  emit: Emit,
): Promise<UpdateOutcome> {
  const instance = getInstance(instanceId);
  if (!instance) throw new Error("Instance record not found");
  const paths = instancePaths(instance);
  const fromVersion = instance.tabbycat_version;
  if (fromVersion === targetVersion) throw new Error(`Instance already runs ${targetVersion}`);

  emit(`Preparing Tabbycat ${targetVersion}`, { step: "update" });
  await ensureVersionReady(targetVersion, emit);

  emit("Stopping the instance", { step: "update" });
  await stopInstanceProcess(instance);

  // The previous code tree stays recoverable from the git mirror, so rollback
  // re-clones the old tag instead of keeping a second full tree on disk.
  emit("Cloning the new version", { step: "update" });
  const nextDir = `${paths.code}.next`;
  rmSync(nextDir, { recursive: true, force: true });
  mkdirSync(nextDir, { recursive: true });
  await runCommandOrThrow(
    "git",
    ["clone", "--depth", "1", "--branch", targetVersion, `file://${mirrorPath()}`, nextDir],
    { timeoutMs: 180_000, env: GIT_ENV, onLine: (l) => emit(l, { level: "debug", step: "update" }) },
  );

  const updated: InstanceRow = { ...instance, tabbycat_version: targetVersion };
  emit("Installing front-end assets", { step: "update" });
  copyBuiltArtifacts(targetVersion, updated, emit);
  writeInstanceSettings(updated);

  try {
    emit("Swapping code trees", { step: "update" });
    rmSync(paths.code, { recursive: true, force: true });
    renameSync(nextDir, paths.code);

    emit("Running database migrations for the new version", { step: "update" });
    await runManage(updated, ["migrate", "--noinput"], emit, "update");

    emit("Collecting static assets", { step: "update" });
    await runManage(updated, ["collectstatic", "--noinput", "--clear"], emit, "update");

    emit("Restarting the instance", { step: "update" });
    const pid = await startInstanceProcess(updated);
    const probe = await waitForHealthy({ ...updated, pid }, 60_000);
    if (!probe.ok) {
      throw new Error(`Instance unhealthy after update: ${probe.message}`);
    }
    updateInstance(instanceId, {
      tabbycat_version: targetVersion,
      status: "running",
      pid,
      health_status: "healthy",
      health_message: probe.message,
      health_checked_at: Date.now(),
      last_error: null,
    });
    emit(`Updated to ${targetVersion}`, { step: "update" });
    return { fromVersion, toVersion: targetVersion, rolledBack: false };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    emit(`Update failed: ${message}`, { level: "error", step: "update" });
    emit("Rolling back to the previous version", { step: "rollback" });
    try {
      await stopInstanceProcess(updated).catch(() => undefined);
      // Restore previous code by re-cloning the old version (cheap, mirrored).
      rmSync(paths.code, { recursive: true, force: true });
      mkdirSync(paths.code, { recursive: true });
      await runCommand("git", ["clone", "--depth", "1", "--branch", fromVersion, `file://${mirrorPath()}`, paths.code], {
        timeoutMs: 180_000,
        env: GIT_ENV,
      });
      copyBuiltArtifacts(fromVersion, instance, emit);
      writeInstanceSettings(instance);
      await runCommand(path.join(venvDir(fromVersion), "bin", "python"), ["manage.py", "migrate", "--noinput"], {
        cwd: paths.djangoDir,
        timeoutMs: 300_000,
        env: { ...GIT_ENV, ...instanceEnv(instance) },
      }).catch(() => undefined);
      const pid = await startInstanceProcess(instance);
      const probe = await waitForHealthy(instance, 45_000);
      updateInstance(instanceId, {
        status: probe.ok ? "running" : "error",
        pid,
        tabbycat_version: fromVersion,
        health_status: probe.ok ? "healthy" : "unhealthy",
        health_message: probe.ok ? "Rolled back and running" : probe.message,
        health_checked_at: Date.now(),
        last_error: `Update to ${targetVersion} failed: ${message}`,
      });
      emit(probe.ok ? "Rollback complete; previous version is serving again" : `Rollback failed: ${probe.message}`, {
        level: probe.ok ? "info" : "error",
        step: "rollback",
      });
    } catch (rollbackErr) {
      const rollbackMessage = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
      updateInstance(instanceId, { status: "error", last_error: `Update failed (${message}); rollback failed (${rollbackMessage})` });
      emit(`Rollback failed: ${rollbackMessage}`, { level: "error", step: "rollback" });
    }
    throw err;
  }
}

export async function verifyInstanceServing(instanceId: string): Promise<{ ok: boolean; status: number | null; message: string }> {
  const instance = getInstance(instanceId);
  if (!instance) throw new Error("Instance record not found");
  try {
    const res = await fetch(`${config.baseUrl}/t/${instance.slug}/`, {
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
    });
    return { ok: res.status < 500, status: res.status, message: `Lintel proxy returned HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, status: null, message: err instanceof Error ? err.message : String(err) };
  }
}
