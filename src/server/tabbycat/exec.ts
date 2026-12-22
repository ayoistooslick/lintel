import { spawn, type SpawnOptions } from "node:child_process";
import { createWriteStream } from "node:fs";
import type { Writable } from "node:stream";
import { createLogger } from "../lib/logger";

const log = createLogger("exec");

export interface RunOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  onLine?: (line: string, stream: "stdout" | "stderr") => void;
  maxOutputBytes?: number;
  /** Data written to the child's stdin (used e.g. for manage.py shell). */
  input?: string;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * Run a command without a shell. Always pass an argument array, never build a
 * shell string. User-supplied values must go through env vars or files, never
 * argv.
 */
export function runCommand(command: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const spawnOpts: SpawnOptions = {
      cwd: opts.cwd,
      env: cleanEnv(opts.env),
      stdio: ["pipe", "pipe", "pipe"],
      // New session so we can kill the whole group on timeout.
      detached: false,
    };
    const child = spawn(command, args, spawnOpts);
    let stdout = "";
    let stderr = "";
    let total = 0;
    let timedOut = false;
    const maxBytes = opts.maxOutputBytes ?? 2 * 1024 * 1024;

    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          try {
            child.kill("SIGKILL");
          } catch {
            /* already dead */
          }
        }, opts.timeoutMs)
      : null;

    const onData = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      total += chunk.length;
      if (total > maxBytes) {
        if (!timedOut) {
          timedOut = true;
          try {
            child.kill("SIGKILL");
          } catch {
            /* already dead */
          }
        }
        return;
      }
      if (stream === "stdout") stdout += text;
      else stderr += text;
      if (opts.onLine) {
        for (const line of text.split("\n")) {
          const trimmed = line.trimEnd();
          if (trimmed.length > 0) opts.onLine(trimmed.slice(0, 2000), stream);
        }
      }
    };

    child.stdout?.on("data", onData("stdout"));
    child.stderr?.on("data", onData("stderr"));
    if (opts.input !== undefined) {
      child.stdin?.end(opts.input);
    } else {
      child.stdin?.end();
    }
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EACCES" || code === "ENOENT") {
        // Include the working directory: posix_spawn reports EACCES for an
        // inaccessible interpreter *or* an inaccessible cwd, so the bare error
        // does not tell an operator which one to fix.
        const where = opts.cwd ? ` in ${opts.cwd}` : "";
        reject(
          new Error(
            `Could not start ${command}${where}: ${err.message}` +
              (code === "EACCES"
                ? " (check that the executable and every parent directory are readable and traversable by the Lintel service user)"
                : ""),
          ),
        );
        return;
      }
      reject(err);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr, timedOut });
    });
  });
}

export class CommandFailedError extends Error {
  constructor(
    readonly command: string,
    readonly code: number,
    readonly stderr: string,
    readonly timedOut: boolean,
  ) {
    super(
      timedOut
        ? `${command} timed out`
        : `${command} exited with code ${code}: ${firstLines(stderr)}`,
    );
  }
}

function firstLines(text: string, n = 6): string {
  const lines = text.trim().split("\n").slice(-n).join(" | ");
  return lines.slice(0, 800) || "no error output";
}

export async function runCommandOrThrow(command: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  log.debug("running", { command, args, cwd: opts.cwd });
  const result = await runCommand(command, args, opts);
  if (result.code !== 0) {
    throw new CommandFailedError(`${command} ${args.slice(0, 3).join(" ")}`, result.code, result.stderr, result.timedOut);
  }
  return result;
}

/** Minimal environment for child processes: inherit basics, strip secrets. */
function cleanEnv(extra?: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "SYSTEMROOT", "COMSPEC", "PATHEXT"]) {
    const v = process.env[key];
    if (v) env[key] = v;
  }
  env.PYTHONUNBUFFERED = "1";
  // NODE_ENV is deliberately not forced here: npm treats it as `--omit=dev`,
  // and Tabbycat's front-end build needs its dev dependencies (vite, sass).
  // Commands that want production mode set it themselves.
  for (const [k, v] of Object.entries(extra ?? {})) {
    if (v !== undefined) env[k] = v;
  }
  return env;
}

export interface SpawnedProcess {
  pid: number;
  stop(timeoutMs?: number): Promise<void>;
}

/** Spawn a detached background process (e.g. gunicorn) that logs to a file. */
export function spawnDetached(
  command: string,
  args: string[],
  opts: { cwd?: string; env?: Record<string, string | undefined>; logFile: string },
): SpawnedProcess {
  const child = spawn(command, args, {
    cwd: opts.cwd,
    env: cleanEnv(opts.env),
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  const stream: Writable = createWriteStream(opts.logFile, { flags: "a" });
  child.stdout?.pipe(stream);
  child.stderr?.pipe(stream);
  child.unref();

  const pid = child.pid!;
  return {
    pid,
    async stop(timeoutMs = 15_000) {
      await signalAndWait(pid, "SIGTERM", timeoutMs);
    },
  };
}

export async function isProcessAlive(pid: number): Promise<boolean> {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function signalAndWait(pid: number, signal: NodeJS.Signals, timeoutMs: number): Promise<void> {
  if (!pid || pid <= 0) return;
  let alive = true;
  try {
    process.kill(pid, signal);
  } catch {
    return; // already gone
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await Bun.sleep(200);
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
      break;
    }
  }
  if (alive) {
    try {
      process.kill(pid, "SIGKILL");
      await Bun.sleep(300);
    } catch {
      /* gone */
    }
  }
}
