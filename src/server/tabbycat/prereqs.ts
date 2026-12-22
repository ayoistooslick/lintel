import { runCommand } from "./exec";
import { config } from "../config";
import { ensurePostgresReady, pgHost, pgPort } from "./postgres";
import { bundleRoot, bundledVenvDir, checkBundledRelease } from "./prepare";

export interface Prerequisite {
  name: string;
  ok: boolean;
  detail: string;
}

let cache: { at: number; items: Prerequisite[] } | null = null;

export async function checkPrerequisites(force = false): Promise<Prerequisite[]> {
  if (cache && !force && Date.now() - cache.at < 60_000) return cache.items;
  const items: Prerequisite[] = [];

  for (const tool of ["git", "node", "npm"]) {
    items.push(await probe(tool, ["--version"], (out) => out.trim()));
  }
  items.push(await probe(config.uvPath, ["--version"], (out) => out.trim()));

  // Python for Tabbycat is provided by uv-managed interpreters.
  const py = await runCommand(config.uvPath, ["python", "find", config.pythonVersion]).catch(() => null);
  items.push({
    name: `python ${config.pythonVersion}`,
    ok: py !== null && py.code === 0,
    detail: py && py.code === 0 ? py.stdout.trim() : `uv could not find Python ${config.pythonVersion} (it is downloaded on demand)`,
  });

  // When the image bundles Tabbycat, report whether this service user can
  // really execute its Python interpreter and Gunicorn. This catches broken
  // permissions before a deployment fails later at migrations.
  if (bundleRoot() !== "") {
    for (const version of config.tabbycatVersions) {
      const check = checkBundledRelease(version);
      items.push({
        name: `Tabbycat ${version} runtime`,
        ok: check.ok,
        detail: check.ok
          ? `Bundled code, Python interpreter and Gunicorn are ready in ${bundledVenvDir(version)}`
          : check.reason ?? `The bundled Tabbycat ${version} release is not usable`,
      });
    }
  }

  // Lintel's own metadata lives in a local SQLite file, so the app process can
  // run with no PostgreSQL at all. Tabbycat does require PostgreSQL, so the
  // hosting engine is the thing that needs it.
  let pgOk = false;
  let pgDetail = "";
  try {
    await ensurePostgresReady();
    pgOk = true;
    pgDetail = `PostgreSQL ready on ${pgHost}:${pgPort}`;
  } catch (err) {
    pgDetail = err instanceof Error ? err.message : String(err);
  }

  // If the cluster is reachable (or we have an explicit admin connection),
  // also confirm the client tooling exists.
  if (pgOk || process.env.LINTEL_PG_ADMIN_USER) {
    for (const tool of ["psql", "pg_dump", "pg_restore"]) {
      const res = await runCommand(tool, ["--version"], { timeoutMs: 10_000 });
      items.push({
        name: tool,
        ok: res.code === 0,
        detail: res.code === 0 ? res.stdout.trim().split("\n")[0]! : `not found (part of the PostgreSQL client package)`,
      });
    }
  }
  items.push({ name: "postgresql", ok: pgOk, detail: pgDetail });

  cache = { at: Date.now(), items };
  return items;
}

async function probe(tool: string, args: string[], format: (out: string) => string): Promise<Prerequisite> {
  try {
    const res = await runCommand(tool, args, { timeoutMs: 15_000 });
    if (res.code === 0) return { name: tool, ok: true, detail: format(res.stdout) };
    return { name: tool, ok: false, detail: `exit code ${res.code}` };
  } catch (err) {
    return { name: tool, ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

export async function missingPrerequisites(): Promise<Prerequisite[]> {
  const items = await checkPrerequisites();
  return items.filter((p) => !p.ok);
}
