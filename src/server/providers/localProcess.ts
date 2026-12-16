import path from "node:path";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { config } from "../config";
import { runCommand, runCommandOrThrow } from "../tabbycat/exec";
import { ensureVersionReady, checkoutDir, venvDir, type Emit } from "../tabbycat/prepare";
import {
  failDeployStage,
  hasPersistedTournamentState,
  recordDeployStage,
  resetDeployStages,
  type DeployStage,
} from "../instances/stages";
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
import { ensureTabbycatAdmin, verifyTabbycatAdminCredentials } from "../tabbycat/admin";
import { probeTournamentAccess } from "../tabbycat/access";
import {
  decryptTabbycatPassword,
  encryptTabbycatPassword,
  generateUniqueTabbycatPassword,
} from "../tabbycat/credentials";
import { tabbycatShortName } from "../../shared/preferences";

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

/**
 * Give an instance its own copy of the prepared release.
 *
 * The release was built once (in the image when hosted, in the cache
 * otherwise), so a deployment copies it instead of cloning, installing and
 * compiling. Every tournament keeps its own code tree, which is what the
 * per-instance asset URL rewriting and settings file need.
 */
async function materialiseCheckout(version: string, dest: string, emit: Emit): Promise<void> {
  const source = checkoutDir(version);
  if (!existsSync(path.join(source, "tabbycat", "manage.py"))) {
    throw new Error(
      `The prepared Tabbycat ${version} release is missing from this server. Redeploy after the preparation step completes, or rebuild the container image.`,
    );
  }
  emit(`Copying the prepared Tabbycat ${version} release`, { step: "code" });
  mkdirSync(path.dirname(dest), { recursive: true });
  rmSync(dest, { recursive: true, force: true });
  cpSync(source, dest, {
    recursive: true,
    filter: (from) => !from.includes(`${path.sep}.git`) && !from.includes(`${path.sep}node_modules`),
  });
}

async function cloneInstanceCode(instance: InstanceRow, emit: Emit): Promise<void> {
  const paths = instancePaths(instance);
  if (existsSync(path.join(paths.djangoDir, "manage.py"))) {
    emit("Code tree already present; skipping the copy", { step: "code" });
    return;
  }
  await materialiseCheckout(instance.tabbycat_version, paths.code, emit);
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
  let instance = await getInstance(instanceId);
  if (!instance) throw new Error("Instance record not found");
  const paths = instancePaths(instance);

  const setStep = async (patch: Partial<InstanceRow>): Promise<void> => {
    await updateInstance(instanceId, patch);
  };

  const previousStatus = instance.status;
  // A rebuild of a tournament that already exists must keep its database and
  // media. Only a first-time deployment starts from a clean database. Use the
  // persisted stage history as well as the local marker: hosted instances lose
  // their disk, and a failed first deployment may already have created data.
  const everDeployed = hasPersistedTournamentState(instance);
  const recreate = !everDeployed && (previousStatus === "failed" || previousStatus === "error");
  try {
    await setStep({ status: "deploying", last_error: null });
    await resetDeployStages(instanceId);
    await recordDeployStage(instanceId, "record");
    emit(`Deploying "${instance.name}" (${instance.slug}) on port ${instance.port}`, { step: "validate" });

    // The code tree and collected static files are rebuilt. The data directory
    // holds the tournament's uploaded media, so it survives a redeploy.
    if (existsSync(paths.root)) {
      emit("Cleaning up a previous partial deployment", { step: "validate" });
      await stopInstanceProcess(instance).catch(() => undefined);
      for (const dir of [paths.code, paths.staticRoot, paths.logs]) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    for (const dir of [paths.root, paths.data, paths.media, paths.logs, paths.staticRoot, paths.importDir]) {
      mkdirSync(dir, { recursive: true });
    }

    emit(`Preparing Tabbycat ${instance.tabbycat_version} (built once, reused)`, { step: "prepare" });
    await recordDeployStage(instanceId, "dependencies");
    await ensureVersionReady(instance.tabbycat_version, emit);

    await recordDeployStage(instanceId, "code");
    await cloneInstanceCode(instance, emit);

    await recordDeployStage(instanceId, "frontend");
    emit("Installing pre-built front-end assets", { step: "configure" });
    copyBuiltArtifacts(instance.tabbycat_version, instance, emit);
    writeInstanceSettings(instance);

    await recordDeployStage(instanceId, "database");
    emit("Provisioning the PostgreSQL database", { step: "migrate" });
    await ensurePostgresReady();
    if (!(await postgresAcceptingConnectionsLocal()) && !config.pgAdminUser) {
      throw new Error("PostgreSQL is not available. Lintel cannot deploy without a reachable database cluster.");
    }
    if (recreate) emit("First deployment of this tournament; starting with a clean database", { step: "migrate" });
    else if (everDeployed) emit("Keeping the existing tournament database and media", { step: "migrate" });
    await ensureInstanceDatabase(instance, { recreate });

    await recordDeployStage(instanceId, "migrate");
    emit("Creating database schema (migrate)", { step: "migrate" });
    await runManage(instance, ["migrate", "--noinput"], emit, "migrate");

    await recordDeployStage(instanceId, "static");
    emit("Collecting static assets", { step: "static" });
    await runManage(instance, ["collectstatic", "--noinput"], emit, "static");

    emit("Checking the Tabbycat administrator account", { step: "admin" });
    // Tabbycat username is always the tournament slug. Reuse the stored
    // password when one exists so restarts and redeployments never rotate it;
    // only a tournament without a stored credential gets a new unique one.
    const hadStoredCredential = Boolean(instance.admin_password_enc);
    const tabbycatPassword = hadStoredCredential
      ? decryptTabbycatPassword(instance.admin_password_enc!)
      : await generateUniqueTabbycatPassword(instance.id);
    const admin = await ensureTabbycatAdmin(
      { ...instance, admin_username: instance.slug, slug: instance.slug },
      tabbycatPassword,
    );
    const finalPassword = admin.password;
    const finalPasswordEnc = hadStoredCredential
      ? instance.admin_password_enc!
      : encryptTabbycatPassword(finalPassword);
    if (!hadStoredCredential) {
      // Save immediately after the account is usable. A later deployment step
      // may fail, but the credential that now controls the account is already
      // durable and encrypted, so the next deploy reuses the same password.
      await updateInstance(instanceId, {
        admin_username: instance.slug,
        admin_password_enc: finalPasswordEnc,
      });
    }
    // The deployment checks below run inside this same function. Keep the
    // in-memory row in step with the row just saved, or the credential check
    // reads the old null value and fails even though the password is stored.
    instance = { ...instance, admin_username: instance.slug, admin_password_enc: finalPasswordEnc };
    emit(
      admin.created
        ? "Created the tournament administrator account"
        : "Verified the existing tournament administrator account; no reset was needed",
      { step: "admin" },
    );

    await recordDeployStage(instanceId, "tournament");
    const alreadyExists = await tournamentExists(instance, emit);
    if (alreadyExists) {
      // Re-running the importer over live data would reset the tournament's
      // teams, rounds and draws. A rebuild only needs the code and schema.
      emit(`Tournament ${instance.slug} already exists; keeping its teams, rounds and results`, { step: "tournament" });
    } else {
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
          // Tabbycat's short_name column holds 25 characters. The slug can be
          // longer, and rows created before the length limit may have a long
          // name, so derive a value the database always accepts.
          tabbycatShortName(instance.name, instance.slug),
          "--auto-rounds",
          String(instance.rounds),
          "--force",
          paths.importDir,
        ],
        emit,
        "tournament",
      );
    }

    // importtournament creates the preferences it needs for its import, but
    // Tabbycat's dynamic-preferences registry also contains defaults that are
    // created lazily on the first page request. Warm the complete registry
    // while deployment is still in a controlled management process so the
    // first browser request cannot time out creating rows in Gunicorn.
    emit("Initializing Tabbycat tournament preferences", { step: "tournament" });
    await runManage(
      instance,
      [
        "shell",
        "-c",
        [
          "from tournaments.models import Tournament",
          `tournament = Tournament.objects.get(slug=${JSON.stringify(instance.slug)})`,
          "tournament.preferences.all()",
          "print('LINTEL_PREFERENCES_INITIALIZED=1')",
        ].join("\n"),
      ],
      emit,
      "tournament",
    );

    // Verify the stored password and administrator permissions while gunicorn
    // is still stopped. This uses Tabbycat's own password hash and permission
    // checks; no automatic login session is minted.
    emit("Checking the stored Tabbycat credentials", { step: "verify" });
    try {
      const verified = await verifyTabbycatAdminCredentials(instance, finalPassword);
      if (!verified.ok) {
        throw new Error(verified.error ?? "Tabbycat rejected the stored administrator credentials.");
      }
    } catch (err) {
      throw new Error(
        `The tournament was created, but its stored Tabbycat credentials could not be verified: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    await recordDeployStage(instanceId, "start");
    emit("Starting the application server", { step: "start" });
    const pid = await startInstanceProcess(instance);
    await setStep({ pid });

    await recordDeployStage(instanceId, "health");
    emit("Verifying that the instance responds", { step: "verify" });
    const probe = await waitForHealthy({ ...instance, pid }, 60_000);
    if (!probe.ok) {
      throw new Error(`Instance did not become healthy: ${probe.message}`);
    }

    // A listening gunicorn is not enough: the browser must receive Tabbycat
    // through /t/<slug>/ and Lintel must be able to sign in to it. Fail the
    // deployment here rather than report a healthy tournament nobody can open.
    const access = await probeTournamentAccess({ ...instance, pid, status: "running" });
    emit(access.summary, { step: "verify", level: access.layers.publicRoute.status === "failing" ? "error" : "info" });
    if (access.layers.publicRoute.status === "failing") {
      throw new Error(`The tournament started but its address is not serving Tabbycat: ${access.layers.publicRoute.detail}`);
    }
    if (access.layers.authenticated.status === "failing") {
      throw new Error(`The tournament started but Lintel cannot sign in to it: ${access.layers.authenticated.detail}`);
    }

    writeFileSync(
      path.join(paths.root, "deployed.json"),
      JSON.stringify({ at: new Date().toISOString(), version: instance.tabbycat_version, pid }, null, 2),
    );
    await setStep({
      status: "running",
      pid,
      admin_username: instance.slug,
      admin_password_enc: finalPasswordEnc,
      health_status: "healthy",
      health_message: access.summary,
      health_checked_at: Date.now(),
      last_error: null,
    });
    emit(`Instance is live at /t/${instance.slug}/`, { step: "verify" });
    return { url: `/t/${instance.slug}/`, pid };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    emit(`Deployment failed: ${message}`, { level: "error", step: "failed" });
    await stopInstanceProcess(instance).catch(() => undefined);
    const failedStage = ((await getInstance(instanceId))?.deploy_stage ?? "") as DeployStage | "";
    await failDeployStage(instanceId, failedStage === "" ? null : failedStage, message);
    await setStep({ status: "failed", last_error: message, pid: null, health_status: "unhealthy", health_message: message });
    throw err;
  }
}

/** True when this tournament's Tabbycat row is already in the database. */
async function tournamentExists(instance: InstanceRow, emit: Emit): Promise<boolean> {
  const venvPython = path.join(venvDir(instance.tabbycat_version), "bin", "python");
  const check = await runCommand(
    venvPython,
    [
      "manage.py",
      "shell",
      "-c",
      `from tournaments.models import Tournament; print("LINTEL_EXISTS=" + ("1" if Tournament.objects.filter(slug=${JSON.stringify(instance.slug)}).exists() else "0"))`,
    ],
    {
      cwd: instancePaths(instance).djangoDir,
      timeoutMs: 120_000,
      env: { ...GIT_ENV, ...instanceEnv(instance) },
      onLine: (line) => emit(line, { level: "debug", step: "tournament" }),
    },
  );
  if (check.code !== 0) {
    throw new Error(`Could not check whether ${instance.slug} already exists: ${check.stderr.trim().slice(-600) || "command failed"}`);
  }
  return check.stdout.includes("LINTEL_EXISTS=1");
}

export async function startStoppedInstance(instanceId: string, emit: Emit): Promise<number> {
  const instance = await getInstance(instanceId);
  if (!instance) throw new Error("Instance record not found");
  if (!existsSync(path.join(instancePaths(instance).djangoDir, "manage.py"))) {
    throw new Error("Instance has no code tree; redeploy it first");
  }
  emit(`Starting ${instance.slug}`, { step: "start" });
  const pid = await startInstanceProcess(instance);
  await updateInstance(instanceId, { pid });
  const probe = await waitForHealthy({ ...instance, pid }, 45_000);
  await updateInstance(instanceId, {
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
  const instance = await getInstance(instanceId);
  if (!instance) throw new Error("Instance record not found");
  emit(`Stopping ${instance.slug}`, { step: "stop" });
  await stopInstanceProcess(instance);
  await updateInstance(instanceId, {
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
  const instance = await getInstance(instanceId);
  if (!instance) throw new Error("Instance record not found");
  const probe = await probeInstance(instance);
  // probeInstance already retries transient failures with backoff. A single
  // remaining failure degrades the status; two consecutive failures mark the
  // tournament unhealthy and record the real error. Recovery is immediate.
  const previousFailures = Number(instance.health_failure_count ?? 0);
  const failures = probe.ok ? 0 : previousFailures + 1;
  const healthStatus = probe.ok ? "healthy" : failures >= 2 ? "unhealthy" : "degraded";
  const healthMessage = probe.ok
    ? probe.message
    : failures >= 2
      ? probe.message
      : `Temporary connection failure; retrying automatically. ${probe.message}`;
  const changed = instance.health_status !== healthStatus;
  await updateInstance(instanceId, {
    health_status: healthStatus,
    health_message: healthMessage,
    health_checked_at: Date.now(),
    health_failure_count: failures,
    ...(probe.ok
      ? { ...(instance.status === "error" ? { status: "running" as const } : {}), last_error: null }
      : failures >= 2 && instance.status === "running"
        ? { status: "error" as const, last_error: probe.message }
        : {}),
  });
  const fresh = (await getInstance(instanceId))!;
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
  const instance = await getInstance(instanceId);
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
  const instance = await getInstance(instanceId);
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
  emit("Copying the new version", { step: "update" });
  const nextDir = `${paths.code}.next`;
  await materialiseCheckout(targetVersion, nextDir, emit);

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
    await updateInstance(instanceId, {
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
      // Restore the previous code from the prepared local release.
      await materialiseCheckout(fromVersion, paths.code, emit);
      copyBuiltArtifacts(fromVersion, instance, emit);
      writeInstanceSettings(instance);
      await runCommand(path.join(venvDir(fromVersion), "bin", "python"), ["manage.py", "migrate", "--noinput"], {
        cwd: paths.djangoDir,
        timeoutMs: 300_000,
        env: { ...GIT_ENV, ...instanceEnv(instance) },
      }).catch(() => undefined);
      const pid = await startInstanceProcess(instance);
      const probe = await waitForHealthy(instance, 45_000);
      await updateInstance(instanceId, {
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
      await updateInstance(instanceId, { status: "error", last_error: `Update failed (${message}); rollback failed (${rollbackMessage})` });
      emit(`Rollback failed: ${rollbackMessage}`, { level: "error", step: "rollback" });
    }
    throw err;
  }
}

export async function verifyInstanceServing(instanceId: string): Promise<{ ok: boolean; status: number | null; message: string }> {
  const instance = await getInstance(instanceId);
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
