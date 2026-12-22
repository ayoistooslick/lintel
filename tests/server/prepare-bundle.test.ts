import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { config } from "../../src/server/config";
import {
  bundledVenvDir,
  checkoutDir,
  ensureVersionReady,
  isVersionBundled,
  seedFromBundle,
  venvDir,
} from "../../src/server/tabbycat/prepare";

const version = "v9.9.9-test";

function fakeBundle(root: string): void {
  const code = path.join(root, version, "code");
  const venv = path.join(root, version, "venv");
  mkdirSync(path.join(code, "tabbycat", "static", "vue", "js"), { recursive: true });
  mkdirSync(path.join(code, "tabbycat", "static", "css"), { recursive: true });
  mkdirSync(path.join(code, "tabbycat", "static", "js", "vendor"), { recursive: true });
  mkdirSync(path.join(venv, "bin"), { recursive: true });
  writeFileSync(path.join(code, "tabbycat", "manage.py"), "# placeholder\n");
  writeFileSync(path.join(code, "tabbycat", "static", "vue", "js", "app.js"), "// built bundle\n");
  writeFileSync(path.join(code, "tabbycat", "static", "css", "style.css"), "body{}\n");
  writeFileSync(path.join(code, "tabbycat", "static", "js", "vendor", "jquery.js"), "// jquery\n");
  writeFileSync(path.join(venv, "bin", "python"), "#!/bin/sh\n");
  writeFileSync(path.join(venv, "bin", "gunicorn"), "#!/bin/sh\n");
  chmodSync(path.join(venv, "bin", "python"), 0o755);
  chmodSync(path.join(venv, "bin", "gunicorn"), 0o755);
  // node_modules must never be copied into the runtime cache.
  mkdirSync(path.join(code, "node_modules", "vite"), { recursive: true });
  writeFileSync(path.join(code, "node_modules", "vite", "index.js"), "// large\n");
}

const previousBundle = process.env.LINTEL_TABBYCAT_BUNDLE_DIR;
const previousVersions = process.env.LINTEL_TABBYCAT_VERSIONS;
const roots: string[] = [];

beforeEach(async () => {
  const root = mkdtempSync(path.join(tmpdir(), "lintel-bundle-"));
  roots.push(root);
  fakeBundle(root);
  process.env.LINTEL_TABBYCAT_BUNDLE_DIR = root;
  process.env.LINTEL_TABBYCAT_VERSIONS = `${version},${config.defaultTabbycatVersion}`;
  config.tabbycatVersions = [version, config.defaultTabbycatVersion];
});

afterEach(() => {
  process.env.LINTEL_TABBYCAT_BUNDLE_DIR = previousBundle;
  if (previousVersions === undefined) delete process.env.LINTEL_TABBYCAT_VERSIONS;
  else process.env.LINTEL_TABBYCAT_VERSIONS = previousVersions;
  config.tabbycatVersions = (previousVersions ?? "v2.12.1").split(",").map((v) => v.trim()).filter(Boolean);
  rmSync(checkoutDir(version), { recursive: true, force: true });
  rmSync(path.join(config.cacheDir, `ready-${version}.json`), { force: true });
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("prebuilt Tabbycat release", () => {
  test("a complete bundle is recognised and its Python environment is shared", async () => {
    const root = process.env.LINTEL_TABBYCAT_BUNDLE_DIR!;
    expect(isVersionBundled(version)).toBe(true);
    // The bundled venv is used directly: copying it would break the absolute
    // paths baked into its shebangs.
    expect(venvDir(version)).toBe(bundledVenvDir(version));
    expect(venvDir(version).startsWith(path.join(root, version))).toBe(true);
  });

  test("a bundle without its Python interpreter is rejected", () => {
    const root = process.env.LINTEL_TABBYCAT_BUNDLE_DIR!;
    rmSync(path.join(root, version, "venv", "bin", "python"), { force: true });
    expect(isVersionBundled(version)).toBe(false);
  });

  test("a bundle whose Python is not executable is refused before deployment", async () => {
    const root = process.env.LINTEL_TABBYCAT_BUNDLE_DIR!;
    chmodSync(path.join(root, version, "venv", "bin", "python"), 0o644);
    expect(isVersionBundled(version)).toBe(false);
    await expect(ensureVersionReady(version, () => undefined)).rejects.toThrow(/cannot be executed|Rebuild the container image/i);
  });

  test("a bundle whose Python symlink cannot be reached, such as one under /root, is refused", async () => {
    const root = process.env.LINTEL_TABBYCAT_BUNDLE_DIR!;
    const python = path.join(root, version, "venv", "bin", "python");
    rmSync(python, { force: true });
    symlinkSync("/root/.local/share/uv/python/cpython-3.11-linux-x86_64-gnu/bin/python3.11", python);
    expect(isVersionBundled(version)).toBe(false);
    await expect(ensureVersionReady(version, () => undefined)).rejects.toThrow(/cannot be executed|\/root|Rebuild the container image/i);
  });

  test("an incomplete bundle is refused instead of triggering a runtime build", async () => {
    const root = process.env.LINTEL_TABBYCAT_BUNDLE_DIR!;
    rmSync(path.join(root, version, "code", "tabbycat", "static", "vue"), { recursive: true, force: true });
    expect(isVersionBundled(version)).toBe(false);
    await expect(ensureVersionReady(version, () => undefined)).rejects.toThrow(/prebuilt|Rebuild the container image/i);
  });

  test("preparing a bundled release copies code, keeps node_modules out and runs no build", async () => {
    const messages: string[] = [];
    await ensureVersionReady(version, (message) => messages.push(message));

    const checkout = checkoutDir(version);
    expect(existsSync(path.join(checkout, "tabbycat", "static", "vue", "js", "app.js"))).toBe(true);
    expect(existsSync(path.join(checkout, "tabbycat", "static", "css", "style.css"))).toBe(true);
    expect(existsSync(path.join(checkout, "node_modules"))).toBe(false);
    expect(readFileSync(path.join(checkout, "tabbycat", "manage.py"), "utf8")).toContain("placeholder");
    expect(existsSync(path.join(config.cacheDir, `ready-${version}.json`))).toBe(true);

    const joined = messages.join("\n");
    expect(joined).toContain("Using prebuilt front-end assets");
    // These are the expensive steps that exhausted memory on the free plan.
    expect(joined).not.toContain("npm run build");
    expect(joined).not.toContain("Cloning official Tabbycat repository");
  });

  test("seeding twice is a no-op, so a restart does not recopy the release", async () => {
    seedFromBundle(version, () => undefined);
    writeFileSync(path.join(checkoutDir(version), "tabbycat", "local-tag.txt"), "kept\n");
    seedFromBundle(version, () => undefined);
    expect(existsSync(path.join(checkoutDir(version), "tabbycat", "local-tag.txt"))).toBe(true);
  });
});
