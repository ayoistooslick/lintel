import path from "node:path";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createLogger } from "../lib/logger";
import { newId } from "../lib/ids";
import { runCommandOrThrow } from "./exec";
import { instanceEnv, instancePaths } from "./runtime";
import { venvDir } from "./prepare";
import type { InstanceRow } from "../instances/service";

const log = createLogger("tabbycat-python");

/** Raised when the instance could not be reached or answered unexpectedly. */
export class InstanceScriptError extends Error {
  constructor(
    message: string,
    readonly detail?: string,
  ) {
    super(message);
  }
}

/**
 * Run a Python helper inside an instance's own virtualenv and parse the single
 * JSON line it prints under `marker`.
 *
 * The script arrives on stdin (`python -`), so nothing is written into the
 * instance's code tree: only the optional JSON payload and generated settings
 * ever touch the instance directory. Output is matched by marker because
 * Tabbycat logs to stdout while Django starts up.
 */
export async function runInstanceScript<T>(opts: {
  instance: InstanceRow;
  script: string;
  args: string[];
  marker: string;
  payload?: unknown;
  env?: Record<string, string>;
  timeoutMs?: number;
}): Promise<T> {
  const paths = instancePaths(opts.instance);
  const setupDir = path.join(paths.root, "setup");
  mkdirSync(setupDir, { recursive: true });
  const payloadPath =
    opts.payload === undefined ? null : path.join(setupDir, `${newId("pay").slice(4)}.json`);
  if (payloadPath) writeFileSync(payloadPath, JSON.stringify(opts.payload));

  const python = path.join(venvDir(opts.instance.tabbycat_version), "bin", "python");
  try {
    const result = await runCommandOrThrow(
      python,
      ["-", ...opts.args, ...(payloadPath ? [payloadPath] : [])],
      {
        cwd: paths.djangoDir,
        timeoutMs: opts.timeoutMs ?? 180_000,
        input: opts.script,
        env: {
          ...instanceEnv(opts.instance),
          LINTEL_PROJECT_DIR: paths.djangoDir,
          LINTEL_TOURNAMENT_SLUG: opts.instance.slug,
          ...opts.env,
        },
      },
    );
    const line = result.stdout
      .split("\n")
      .reverse()
      .find((candidate) => candidate.startsWith(opts.marker));
    if (!line) {
      throw new InstanceScriptError(
        "The tournament did not return a usable answer. It may be part-way through a deployment.",
        result.stderr.slice(-1500),
      );
    }
    return JSON.parse(line.slice(opts.marker.length)) as T;
  } catch (err) {
    if (err instanceof InstanceScriptError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    log.warn("instance script failed", { instance: opts.instance.slug, args: opts.args, message });
    throw new InstanceScriptError(describeInstanceFailure(message), message);
  } finally {
    if (payloadPath) rmSync(payloadPath, { force: true });
  }
}

/**
 * Turn a failed subprocess into something a tournament organiser can act on,
 * instead of surfacing a Python traceback.
 */
export function describeInstanceFailure(raw: string): string {
  if (/ModuleNotFoundError|No module named/i.test(raw)) {
    return "This tournament's Tabbycat environment is incomplete. Redeploy the instance to rebuild it.";
  }
  if (/could not connect to server|Connection refused|OperationalError/i.test(raw)) {
    return "This tournament's database is not reachable right now. Check the instance on the Hosting page, then try again.";
  }
  if (/timed out/i.test(raw)) {
    return "Waiting for the tournament took too long and was stopped. Try again, and redeploy the instance if it keeps happening.";
  }
  if (/EACCES|permission denied/i.test(raw) && /python|gunicorn|posix_spawn/i.test(raw)) {
    return (
      "This tournament's Tabbycat interpreter cannot be executed by the Lintel service user. " +
      "The server image or its permissions need fixing; rebuilding the Docker image usually resolves it."
    );
  }
  if (/no such file or directory.*python|ENOENT/i.test(raw)) {
    return "This tournament has no working Tabbycat environment yet. Deploy or redeploy it first.";
  }
  return `The tournament could not answer: ${raw}`;
}
