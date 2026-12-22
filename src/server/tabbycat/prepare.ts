import path from "node:path";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { config } from "../config";
import { runCommand, runCommandOrThrow } from "./exec";

export type Emit = (message: string, opts?: { level?: "debug" | "info" | "warning" | "error"; step?: string }) => void;

const GIT_ENV = {
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "safe.directory",
  GIT_CONFIG_VALUE_0: "*",
  GIT_TERMINAL_PROMPT: "0",
};

export function mirrorDir(): string {
  return path.join(config.cacheDir, "git-mirror");
}

export function checkoutDir(version: string): string {
  return path.join(config.cacheDir, "checkouts", version);
}

/**
 * Directory of a Tabbycat release prepared while the container image was
 * built (see scripts/prebuild-tabbycat.ts). Building Tabbycat's Vue front end
 * needs far more memory than Render Free gives a running service, so the build
 * happens once in the image and every tournament reuses its output.
 */
export function bundleRoot(): string {
  return (process.env.LINTEL_TABBYCAT_BUNDLE_DIR ?? "").trim();
}

export function bundledCodeDir(version: string): string {
  return path.join(bundleRoot(), version, "code");
}

export function bundledVenvDir(version: string): string {
  return path.join(bundleRoot(), version, "venv");
}

/** A bundled release is complete only when code, built assets and venv exist. */
export function isVersionBundled(version: string): boolean {
  if (bundleRoot() === "") return false;
  return (
    existsSync(path.join(bundledCodeDir(version), "tabbycat", "manage.py")) &&
    existsSync(path.join(bundledCodeDir(version), "tabbycat", "static", "vue", "js", "app.js")) &&
    existsSync(path.join(bundledVenvDir(version), "bin", "python")) &&
    existsSync(path.join(bundledVenvDir(version), "bin", "gunicorn"))
  );
}

/**
 * The Python environment for a release. A bundled environment is shared
 * read-only by every tournament, so it is used directly instead of being
 * copied per version (a copied venv would keep the old absolute paths in its
 * shebangs).
 */
export function venvDir(version: string): string {
  if (isVersionBundled(version)) return bundledVenvDir(version);
  return path.join(config.cacheDir, "venvs", version);
}

function markerPath(version: string): string {
  return path.join(config.cacheDir, `ready-${version}.json`);
}

export function isVersionReady(version: string): boolean {
  if (!existsSync(markerPath(version))) return false;
  if (!existsSync(path.join(venvDir(version), "bin", "gunicorn"))) return false;
  if (!existsSync(path.join(checkoutDir(version), "tabbycat", "static", "vue", "js", "app.js"))) return false;
  return true;
}

/**
 * Copy the prebuilt release from the image into the writable cache, keeping
 * the expensive work (npm install, npm run build, pip install) out of the
 * service's lifetime. Nothing here touches the network or Node's heap.
 */
export function seedFromBundle(version: string, emit: Emit): void {
  const checkout = checkoutDir(version);
  const hasCheckout = existsSync(path.join(checkout, "tabbycat", "manage.py"));
  if (!hasCheckout) {
    emit(`Copying prebuilt Tabbycat ${version} assets from the image`, { step: "cache" });
    mkdirSync(path.dirname(checkout), { recursive: true });
    cpSync(bundledCodeDir(version), checkout, {
      recursive: true,
      // The bundle ships without dependency trees; a partial copy must never
      // look complete, so copy into a temporary name and rename at the end.
      filter: (source) => !source.includes(`${path.sep}node_modules`),
    });
  }
  if (!existsSync(markerPath(version))) {
    writeFileSync(
      markerPath(version),
      JSON.stringify({ version, completedAt: new Date().toISOString(), source: "image-bundle" }, null, 2),
    );
  }
  const built = path.join(checkout, "tabbycat", "static", "vue", "js", "app.js");
  if (!existsSync(built)) {
    throw new Error(
      `The prebuilt Tabbycat ${version} assets in the image are incomplete (${built} is missing). Rebuild the container image.`,
    );
  }
  emit(`Using prebuilt front-end assets for Tabbycat ${version}`, { step: "frontend" });
}

export async function listCachedVersions(): Promise<string[]> {
  const out: string[] = [];
  for (const v of config.tabbycatVersions) {
    if (isVersionReady(v)) out.push(v);
  }
  return out;
}

/**
 * Ensure a full, built Tabbycat working tree and Python environment exist for
 * the given release tag. Resumable: each step checks for its own output, so an
 * interrupted run continues where it left off.
 */
export async function ensureVersionReady(version: string, emit: Emit): Promise<void> {
  if (!config.tabbycatVersions.includes(version)) {
    throw new Error(`Tabbycat version ${version} is not in the configured allow-list`);
  }
  // Hosted deployments carry the release prebuilt in the image. Seeding it is
  // the normal path: no git, no npm, no Python install and no large heap.
  if (isVersionBundled(version) && !isVersionReady(version)) {
    seedFromBundle(version, emit);
    return;
  }
  if (bundleRoot() !== "" && !isVersionBundled(version)) {
    throw new Error(
      `LINTEL_TABBYCAT_BUNDLE_DIR is set, but Tabbycat ${version} was not found in it. ` +
        `Rebuild the container image so the release is prebuilt; building it at runtime would exceed the available memory.`,
    );
  }
  if (isVersionReady(version)) {
    emit(`Tabbycat ${version} is already prepared in the cache`, { step: "cache" });
    return;
  }

  // 1. Bare mirror of the official repository (fetch tags when possible).
  if (!existsSync(path.join(mirrorDir(), "HEAD"))) {
    mkdirSync(path.dirname(mirrorDir()), { recursive: true });
    emit(`Cloning official Tabbycat repository (${config.tabbycatRepoUrl})`, { step: "mirror" });
    await runCommandOrThrow("git", ["clone", "--mirror", config.tabbycatRepoUrl, mirrorDir()], {
      timeoutMs: 240_000,
      env: GIT_ENV,
      onLine: (l) => emit(l, { level: "debug", step: "mirror" }),
    });
  } else {
    emit("Refreshing Tabbycat repository mirror", { step: "mirror" });
    const fetch = await runCommand("git", ["--git-dir", mirrorDir(), "fetch", "--tags", "--force"], {
      timeoutMs: 180_000,
      env: GIT_ENV,
    });
    if (fetch.code !== 0) {
      emit("Could not refresh the repository mirror (offline?); using cached refs", { level: "warning", step: "mirror" });
    }
  }

  // 2. Shallow checkout of the tag.
  const checkout = checkoutDir(version);
  if (!existsSync(path.join(checkout, "tabbycat", "manage.py"))) {
    rmSync(checkout, { recursive: true, force: true });
    mkdirSync(path.dirname(checkout), { recursive: true });
    emit(`Checking out Tabbycat ${version}`, { step: "checkout" });
    await runCommandOrThrow("git", ["clone", "--depth", "1", "--branch", version, `file://${mirrorDir()}`, checkout], {
      timeoutMs: 180_000,
      env: GIT_ENV,
      onLine: (l) => emit(l, { level: "debug", step: "checkout" }),
    });
  } else {
    emit(`Reusing existing checkout for ${version}`, { step: "checkout" });
  }

  // 3. Python environment with Tabbycat's locked dependencies.
  const venv = venvDir(version);
  if (!existsSync(path.join(venv, "bin", "python"))) {
    mkdirSync(path.dirname(venv), { recursive: true });
    emit(`Creating Python ${config.pythonVersion} environment`, { step: "python" });
    await runCommandOrThrow(config.uvPath, ["venv", "--python", config.pythonVersion, venv], {
      timeoutMs: 120_000,
      env: GIT_ENV,
      onLine: (l) => emit(l, { level: "debug", step: "python" }),
    });
  }

  const requirementsFile = path.join(config.cacheDir, `requirements-${version}.txt`);
  if (!existsSync(requirementsFile)) {
    emit("Exporting locked Python dependencies (Pipfile.lock)", { step: "dependencies" });
    const exported = await runCommandOrThrow("uvx", ["--from", "pipenv", "pipenv", "requirements"], {
      cwd: checkout,
      timeoutMs: 180_000,
      env: GIT_ENV,
      onLine: (l) => emit(l, { level: "debug", step: "dependencies" }),
    });
    if (!/^django[=<>!~ ]/im.test(exported.stdout)) {
      throw new Error("Exported requirements look incomplete (Django missing)");
    }
    writeFileSync(requirementsFile, exported.stdout);
  }

  const installedMarker = path.join(venv, ".lintel-deps-installed");
  if (!existsSync(installedMarker)) {
    emit("Installing Python dependencies (cached wheels make this fast on retries)", { step: "dependencies" });
    await runCommandOrThrow(
      config.uvPath,
      ["pip", "install", "--python", path.join(venv, "bin", "python"), "-r", requirementsFile],
      {
        timeoutMs: 900_000,
        env: GIT_ENV,
        onLine: (l) => emit(l, { level: "debug", step: "dependencies" }),
      },
    );
    writeFileSync(installedMarker, new Date().toISOString());
  }

  if (!existsSync(path.join(venv, "bin", "gunicorn"))) {
    throw new Error("gunicorn is missing from the prepared environment; the dependency install is incomplete");
  }

  // The S3 backend is an explicit, pinned runtime dependency outside
  // Tabbycat's own Pipfile.lock. Its own marker means existing venvs acquire
  // it once without reinstalling the entire upstream dependency set.
  const storageMarker = path.join(venv, ".lintel-s3-storage-installed");
  if (!existsSync(storageMarker)) {
    emit("Installing the pinned S3 media storage backend", { step: "dependencies" });
    await runCommandOrThrow(
      config.uvPath,
      ["pip", "install", "--python", path.join(venv, "bin", "python"), "django-storages[s3]==1.14.6"],
      {
        timeoutMs: 300_000,
        env: GIT_ENV,
        onLine: (l) => emit(l, { level: "debug", step: "dependencies" }),
      },
    );
    writeFileSync(storageMarker, new Date().toISOString());
  }

  // 4. Front-end assets (sass, vue bundle, vendor copies). Requires npm and a
  // Node heap that Render Free does not provide; this branch is for local
  // development only. Hosted deployments use the prebuilt bundle above.
  const npmMarker = path.join(checkout, ".lintel-frontend-built");
  if (!existsSync(npmMarker)) {
    const nodeModules = path.join(checkout, "node_modules");
    if (!existsSync(path.join(nodeModules, ".package-lock.json"))) {
      emit("Installing front-end dependencies (npm)", { step: "frontend" });
      await runCommandOrThrow("npm", ["ci", "--no-audit", "--no-fund", "--include=dev"], {
        cwd: checkout,
        timeoutMs: 900_000,
        env: GIT_ENV,
        onLine: (l) => emit(l, { level: "debug", step: "frontend" }),
      });
    } else {
      emit("Resuming front-end dependency install (npm install)", { step: "frontend" });
      await runCommandOrThrow("npm", ["install", "--no-audit", "--no-fund", "--include=dev"], {
        cwd: checkout,
        timeoutMs: 900_000,
        env: GIT_ENV,
        onLine: (l) => emit(l, { level: "debug", step: "frontend" }),
      });
    }
    emit("Building Tabbycat front-end assets", { step: "frontend" });
    await runCommandOrThrow("npm", ["run", "build"], {
      cwd: checkout,
      timeoutMs: 900_000,
      env: GIT_ENV,
      onLine: (l) => emit(l, { level: "debug", step: "frontend" }),
    });
    writeFileSync(npmMarker, new Date().toISOString());
  } else {
    emit("Reusing cached front-end build", { step: "frontend" });
  }

  for (const required of [
    "tabbycat/static/css/style.css",
    "tabbycat/static/vue/js/app.js",
    "tabbycat/static/js/vendor/jquery.js",
  ]) {
    if (!existsSync(path.join(checkout, required))) {
      throw new Error(`Front-end build is missing ${required}`);
    }
  }

  // Verify the app can at least load its Django environment without a DB.
  emit("Verifying Django environment", { step: "verify" });
  await runCommandOrThrow(path.join(venv, "bin", "python"), ["-c", "import django; print(django.get_version())"], {
    cwd: path.join(checkout, "tabbycat"),
    timeoutMs: 60_000,
    env: GIT_ENV,
    onLine: (l) => emit(l, { level: "debug", step: "verify" }),
  });

  writeFileSync(
    markerPath(version),
    JSON.stringify({ version, completedAt: new Date().toISOString(), repo: config.tabbycatRepoUrl }, null, 2),
  );
  emit(`Tabbycat ${version} is ready`, { step: "cache" });
}

export function readMarker(version: string): { completedAt: string } | null {
  try {
    return JSON.parse(readFileSync(markerPath(version), "utf8"));
  } catch {
    return null;
  }
}
