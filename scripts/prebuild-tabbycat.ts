#!/usr/bin/env bun
/**
 * Build a Tabbycat release once, while the container image is built.
 *
 * Tabbycat's Vue front end is compiled by `npm run build`. On Render Free the
 * running service has about 512 MB of memory, which is not enough: Node aborts
 * with "JavaScript heap out of memory" and "build-vue exited with code 134".
 * The image build has more memory, so the release is prepared here (git
 * checkout, npm dependencies, front-end build, Python environment) and every
 * tournament at runtime reuses those exact files.
 *
 * Usage: bun scripts/prebuild-tabbycat.ts [v2.12.1 ...]
 * Output: $LINTEL_TABBYCAT_BUNDLE_DIR/<version>/{code,venv,bundle.json}
 */
import { existsSync, mkdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const repoUrl = process.env.LINTEL_TABBYCAT_REPO ?? "https://github.com/TabbycatDebate/tabbycat.git";
const root = (process.env.LINTEL_TABBYCAT_BUNDLE_DIR ?? "/opt/lintel-tabbycat").trim();
const python = process.env.LINTEL_PYTHON_VERSION ?? "3.11";
const versions = process.argv.slice(2).filter((v) => !v.startsWith("-"));
const list = versions.length > 0 ? versions : ["v2.12.1"];

const gitEnv = {
  ...process.env,
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "safe.directory",
  GIT_CONFIG_VALUE_0: "*",
  GIT_TERMINAL_PROMPT: "0",
};

function log(message: string): void {
  process.stdout.write(`[prebuild] ${message}\n`);
}

async function run(command: string[], cwd: string, extraEnv: Record<string, string> = {}): Promise<string> {
  const started = Date.now();
  log(`$ ${command.join(" ")}`);
  const proc = Bun.spawn(command, {
    cwd,
    env: { ...gitEnv, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  if (code !== 0) {
    throw new Error(
      `${command.join(" ")} exited with code ${code} after ${Math.round((Date.now() - started) / 1000)}s\n${stderr.slice(-4000)}`,
    );
  }
  log(`  done in ${Math.round((Date.now() - started) / 1000)}s`);
  return stdout;
}

function sizeOf(target: string): number {
  if (!existsSync(target)) return 0;
  const stat = statSync(target);
  if (!stat.isDirectory()) return stat.size;
  let total = 0;
  for (const entry of readdir(target)) total += sizeOf(path.join(target, entry));
  return total;
}

function readdir(target: string): string[] {
  return Array.from(new Bun.Glob("*").scanSync({ cwd: target, onlyFiles: false }));
}

async function buildVersion(version: string): Promise<void> {
  const base = path.join(root, version);
  const code = path.join(base, "code");
  const venv = path.join(base, "venv");

  if (existsSync(path.join(base, "bundle.json")) && existsSync(path.join(code, "tabbycat", "static", "vue", "js", "app.js"))) {
    log(`${version} is already prebuilt at ${base}; skipping`);
    return;
  }

  rmSync(base, { recursive: true, force: true });
  mkdirSync(base, { recursive: true });

  log(`Cloning ${version}`);
  await run(["git", "clone", "--depth", "1", "--branch", version, repoUrl, code], base);
  rmSync(path.join(code, ".git"), { recursive: true, force: true });

  log("Installing front-end dependencies");
  await run(["npm", "ci", "--no-audit", "--no-fund", "--include=dev"], code);

  log("Building front-end assets (Vue, Sass, vendor copies)");
  // Build machines have more memory than the running service, but the child is
  // still given a bounded heap so a runaway build fails early and loudly.
  await run(["npm", "run", "build"], code, { NODE_OPTIONS: "--max-old-space-size=3072" });

  for (const required of [
    "tabbycat/static/css/style.css",
    "tabbycat/static/vue/js/app.js",
    "tabbycat/static/js/vendor/jquery.js",
  ]) {
    if (!existsSync(path.join(code, required))) {
      throw new Error(`Front-end build did not produce ${required}`);
    }
  }

  log(`Creating Python ${python} environment (uv-managed, shared install directory)`);
  await run(["uv", "venv", "--managed-python", "--python", python, venv], base);
  const pythonBin = path.join(venv, "bin", "python");
  const resolvedPython = realpathSync(pythonBin);
  log(`Python interpreter resolves to ${resolvedPython}`);
  // The image is built as root but runs as the unprivileged lintel user. A
  // managed Python downloaded into /root creates a venv symlink that the
  // service user cannot execute; fail the image build instead of shipping it.
  if (resolvedPython === "/root" || resolvedPython.startsWith("/root/")) {
    throw new Error(
      `The Tabbycat virtualenv Python resolves inside /root (${resolvedPython}). ` +
        "Set UV_PYTHON_INSTALL_DIR to a shared directory such as /opt/uv-python before building.",
    );
  }

  log("Exporting locked Python dependencies");
  const requirements = await run(["uvx", "--from", "pipenv", "pipenv", "requirements"], code);
  if (!/^django[=<>!~ ]/im.test(requirements)) {
    throw new Error("Exported requirements look incomplete (Django missing)");
  }
  const requirementsFile = path.join(base, "requirements.txt");
  writeFileSync(requirementsFile, requirements);

  log("Installing Python dependencies");
  await run(["uv", "pip", "install", "--python", path.join(venv, "bin", "python"), "-r", requirementsFile], base);
  log("Installing the pinned S3 media storage backend");
  await run([
    "uv",
    "pip",
    "install",
    "--python",
    path.join(venv, "bin", "python"),
    "django-storages[s3]==1.14.6",
  ], base);
  if (!existsSync(path.join(venv, "bin", "gunicorn"))) {
    throw new Error("gunicorn is missing from the prepared environment");
  }

  log("Verifying Django imports");
  await run([path.join(venv, "bin", "python"), "-c", "import django; print(django.get_version())"], code);

  // Runtime needs the built assets and the Python environment, not the Node
  // dependency tree, the git history or the pip cache.
  rmSync(path.join(code, "node_modules"), { recursive: true, force: true });
  rmSync(requirementsFile, { force: true });
  rmSync(path.join(venv, "cache"), { recursive: true, force: true });

  writeFileSync(
    path.join(base, "bundle.json"),
    JSON.stringify(
      {
        version,
        repo: repoUrl,
        builtAt: new Date().toISOString(),
        python,
        codeBytes: sizeOf(code),
        venvBytes: sizeOf(venv),
      },
      null,
      2,
    ),
  );
  log(`${version} prebuilt at ${base} (code ${Math.round(sizeOf(code) / 1024 / 1024)} MB, venv ${Math.round(sizeOf(venv) / 1024 / 1024)} MB)`);
}

if (existsSync("/.dockerenv") || root !== "") {
  mkdirSync(root, { recursive: true });
}

let failed = false;
for (const version of list) {
  try {
    await buildVersion(version);
  } catch (err) {
    failed = true;
    process.stderr.write(`[prebuild] ${version} failed: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

if (failed) process.exit(1);
log(`All releases are ready in ${root}`);
