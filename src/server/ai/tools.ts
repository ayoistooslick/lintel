import path from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { config } from "../config";
import { getDb, json, now } from "../db";
import { forbidden } from "../lib/errors";
import { createLogger } from "../lib/logger";
import { newId } from "../lib/ids";
import { getInstance, createInstanceRow, assertValidSlug, updateInstance, toInstanceDto, type InstanceRow } from "../instances/service";
import { getJob, enqueueJob, type JobRow } from "../jobs/queue";
import { IMPORT_ITEM_KINDS, KIND_SPECS, validateUploads, type ImportItemKind } from "../setup/csv";
import { readTournamentConfig } from "../tabbycat/config";
import { probeInstance } from "../tabbycat/runtime";
import { isPostgresAvailableForHosting } from "../tabbycat/postgres";
import { createBackup, listBackups } from "../maintenance/backups";

const log = createLogger("ai-tools");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export class ToolError extends Error {}

function resolveInstance(userId: string, opts: { instanceId?: unknown } = {}): InstanceRow {
  const instance = getInstance(String(opts.instanceId ?? ""));
  if (!instance || instance.deleted_at) {
    throw new ToolError(
      "That tournament does not exist. Use find_tournaments to see your tournaments, then pass one of those ids.",
    );
  }
  if (instance.user_id !== userId) {
    throw forbidden("That tournament belongs to another account.");
  }
  return instance;
}

async function waitForJob(jobId: string, timeoutMs: number, throwOnFail = true): Promise<JobRow> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = getJob(jobId);
    if (!job) throw new ToolError("The job handling this request disappeared. Try again.");
    if (job.status === "succeeded") return job;
    if (job.status === "failed" || job.status === "canceled") {
      if (throwOnFail) throw new ToolError(`The operation failed: ${job.error ?? "unknown reason"}`);
      return job;
    }
    if (Date.now() > deadline) return job; // report current state; do not hang
    await new Promise((r) => setTimeout(r, 1500));
  }
}

function trim(text: string, max = 6000): string {
  return text.length > max ? `${text.slice(0, max)}\n…(truncated)` : text;
}

interface ValidationReportLite {
  ok: boolean;
  issues?: { file?: string; field?: string; severity: string; message: string }[];
}

function parseValidation(requestId: string): ValidationReportLite | null {
  const row = getDb().query("SELECT validation_report FROM setup_requests WHERE id = ?").get(requestId) as
    | { validation_report: string | null }
    | undefined;
  if (!row?.validation_report) return null;
  try {
    return JSON.parse(row.validation_report) as ValidationReportLite;
  } catch {
    return null;
  }
}

function errorSummary(report: ValidationReportLite | null, fallback: string): string {
  return (report?.issues ?? [{ severity: "error", message: fallback }])
    .filter((i) => i.severity === "error")
    .map((i) => `${i.file ? i.file + ": " : ""}${i.field ? i.field + ": " : ""}${i.message}`)
    .join("; ");
}

function recordRequest(
  userId: string,
  instance: InstanceRow,
  kind: "configure" | "import",
  payload: Record<string, unknown>,
): string {
  const requestId = newId("srq");
  getDb()
    .query(
      `INSERT INTO setup_requests (id, user_id, instance_id, kind, status, payload, validation_report, job_id, error, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'draft', ?, NULL, NULL, NULL, ?, ?)`,
    )
    .run(requestId, userId, instance.id, kind, json(payload), now(), now());
  return requestId;
}

function runValidateJob(userId: string, instance: InstanceRow, requestId: string): Promise<JobRow> {
  const job = enqueueJob({
    type: "setup.validate",
    ownerId: userId,
    instanceId: instance.id,
    payload: { requestId },
    priority: 40,
    maxAttempts: 1,
  });
  return waitForJob(job.id, 90_000);
}

// ---------------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------------

type Executor = (userId: string, args: Record<string, unknown>) => Promise<{ text: string }>;

async function findTournaments(userId: string): Promise<{ text: string }> {
  const rows = getDb()
    .query("SELECT * FROM instances WHERE user_id = ? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 50")
    .all(userId) as InstanceRow[];
  if (rows.length === 0) return { text: "You have no tournaments yet." };
  const list = rows.map(toInstanceDto);
  return {
    text: trim(
      list
        .map(
          (i) =>
            `${i.id}\n  name: ${i.name}\n  slug: ${i.slug}  version: ${i.tabbycatVersion}  status: ${i.status}  health: ${i.healthStatus}`,
        )
        .join("\n"),
    ),
  };
}

async function createTournament(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const name = String(args.name ?? "").trim();
  if (name.length < 3) throw new ToolError("A tournament needs a name of at least 3 characters.");
  if (name.length > 100) throw new ToolError("Tournament names must be 100 characters or fewer.");
  const version = String(args.version ?? config.defaultTabbycatVersion);
  if (!config.tabbycatVersions.includes(version)) {
    throw new ToolError(`Version must be one of: ${config.tabbycatVersions.join(", ")}`);
  }
  const rawSlug = String(args.slug ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  const slug = rawSlug.length >= 2 ? rawSlug : newId("").slice(1).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 16);
  assertValidSlug(slug);
  const rounds = Number(args.rounds ?? 4);
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 20) {
    throw new ToolError("Rounds must be a whole number between 1 and 20.");
  }
  if (!(await isPostgresAvailableForHosting())) {
    throw new ToolError(
      "Hosting is unavailable because PostgreSQL is not reachable, so a new tournament cannot be set up right now.",
    );
  }
  const count = getDb()
    .query("SELECT COUNT(*) AS c FROM instances WHERE user_id = ? AND deleted_at IS NULL")
    .get(userId) as { c: number };
  if (count.c >= config.maxInstances) {
    throw new ToolError(`You already have ${config.maxInstances} tournaments, which is the limit.`);
  }

  const instance = createInstanceRow({
    userId,
    name,
    slug,
    version,
    rounds,
    dir: path.join(config.instancesDir, slug),
  });
  const job = enqueueJob({
    type: "instance.deploy",
    ownerId: userId,
    instanceId: instance.id,
    payload: { instanceId: instance.id },
    priority: 50,
  });
  updateInstance(instance.id, { deploy_job_id: job.id, status: "deploying" });
  const deployed = await waitForJob(job.id, 300_000, false);
  const dto = toInstanceDto(getInstance(instance.id)!);
  return {
    text:
      deployed.status === "succeeded"
        ? `${name} is deployed and live. id: ${instance.id}, url: ${config.baseUrl}/t/${slug}/`
        : `${name} is still deploying (${dto.status}, job ${deployed.status}). id: ${instance.id}. Check the Hosting page for live progress${dto.lastError ? `; last error: ${dto.lastError}` : ""}.`,
  };
}

async function getStatus(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = resolveInstance(userId, args);
  const dto = toInstanceDto(getInstance(instance.id)!);
  const probe =
    dto.status === "running"
      ? await probeInstance(instance)
          .then((p) => (p.ok ? `Responding normally (HTTP ${p.httpStatus})` : `Not responding correctly: ${p.message}`))
          .catch((err) => `Health probe failed: ${err instanceof Error ? err.message : String(err)}`)
      : `not running (status: ${dto.status})`;
  return {
    text: `${dto.name} (${dto.slug})\nid: ${dto.id}\nstatus: ${dto.status}  health: ${dto.healthStatus}  — ${probe}\nversion: ${dto.tabbycatVersion}  rounds: ${dto.rounds}\nurl: ${dto.url ?? dto.urlPath}\nlast error: ${dto.lastError ?? "none"}`,
  };
}

async function readSettings(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = resolveInstance(userId, args);
  if (!["running", "stopped", "error"].includes(instance.status)) {
    throw new ToolError("Deploy this tournament before reading its settings.");
  }
  const tournament = await readTournamentConfig(instance);
  const lines: string[] = [
    `tournament: "${tournament.tournament.name}" (slug ${tournament.tournament.slug}, short name ${tournament.tournament.shortName}, active ${tournament.tournament.active})`,
    "editable settings (key = current value — label):",
  ];
  for (const section of tournament.sections) {
    for (const pref of section.preferences) {
      if (!pref.editable) continue;
      lines.push(
        `  ${pref.key} = ${JSON.stringify(pref.value)}  — ${pref.label}${pref.choices ? ` (one of: ${pref.choices.join(" | ")})` : ""}`,
      );
    }
  }
  return { text: trim(lines.join("\n")) };
}

async function changeSettings(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = resolveInstance(userId, args);
  if (!["running", "stopped", "error"].includes(instance.status)) {
    throw new ToolError("Deploy this tournament before changing its settings.");
  }
  const rawChanges: { key?: unknown; value?: unknown }[] = Array.isArray(args.changes) ? (args.changes as { key?: unknown; value?: unknown }[]) : [];
  const changes: { key: string; value: unknown }[] = [];
  for (const entry of rawChanges) {
    if (!entry || typeof entry !== "object") continue;
    if (!entry.key || entry.value === undefined || entry.value === null) continue;
    changes.push({ key: String(entry.key).trim(), value: entry.value });
  }
  const name = args.name === undefined || args.name === null ? undefined : String(args.name).trim();
  const shortName = args.shortName === undefined || args.shortName === null ? undefined : String(args.shortName).trim();
  if (changes.length === 0 && !name && !shortName) {
    throw new ToolError("Give at least one change: a `changes` list, a `name`, or a `shortName`.");
  }

  const requestId = recordRequest(userId, instance, "configure", { name, shortName, changes });

  await runValidateJob(userId, instance, requestId);
  const report = parseValidation(requestId);
  if (!report?.ok) {
    return { text: `The change was NOT applied. Problems found: ${errorSummary(report, "Validation could not run; see the Setup page for details.")}` };
  }

  const applyJob = enqueueJob({
    type: "setup.configure",
    ownerId: userId,
    instanceId: instance.id,
    payload: { requestId },
    priority: 40,
    maxAttempts: 1,
  });
  await waitForJob(applyJob.id, 150_000);
  const after = getDb().query("SELECT status, error FROM setup_requests WHERE id = ?").get(requestId) as
    | { status: string; error: string | null }
    | undefined;
  if (after?.status !== "succeeded") {
    return { text: `The change could not be applied: ${after?.error ?? after?.status ?? "unknown"}. Nothing was changed.` };
  }
  return {
    text: `Done: "${name ?? instance.name}" settings were validated against Tabbycat, applied, and verified by reading them back.`,
  };
}

async function checkHealth(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = resolveInstance(userId, args);
  if (instance.status !== "running") {
    return { text: `${instance.slug} is not running (status: ${instance.status}). Use start_tournament first.` };
  }
  const probe = await probeInstance(instance).catch((err) => ({
    ok: false,
    httpStatus: null,
    message: err instanceof Error ? err.message : String(err),
  }));
  updateInstance(instance.id, {
    health_status: probe.ok ? "healthy" : "unhealthy",
    health_message: probe.ok ? "Responding" : probe.message,
    health_checked_at: now(),
  });
  return {
    text: probe.ok
      ? `${instance.slug} is healthy (HTTP ${probe.httpStatus}).`
      : `${instance.slug} is NOT responding correctly: ${probe.message}. The user can retry from the Maintenance page, or restart the tournament from the Hosting page.`,
  };
}

async function createNewBackup(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = resolveInstance(userId, args);
  if (instance.status === "deploying" || instance.status === "deleting") {
    throw new ToolError(`${instance.slug} is ${instance.status}; wait for that to finish before backing up.`);
  }
  if (!(await isPostgresAvailableForHosting())) {
    throw new ToolError("Backups need PostgreSQL, which is not reachable right now.");
  }
  const label = String(args.label ?? "backup taken from the chat assistant").slice(0, 120);
  const backup = await createBackup(
    instance.id,
    userId,
    "manual",
    (message) => log.debug(message),
    label,
  );
  return {
    text: `Backup created and verified. id: ${backup.id}, ${(backup.size_bytes / 1024).toFixed(0)} KB. Restores still happen on the Maintenance page, because restoring replaces the live data and asks you to type the tournament identifier to confirm.`,
  };
}

async function listExistingBackups(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = resolveInstance(userId, args);
  const rows = listBackups(instance.id).slice(0, 10);
  if (rows.length === 0) return { text: "No backups yet." };
  return {
    text: rows
      .map((b) => `${b.id}: ${b.kind}, ${b.status}, ${(b.size_bytes / 1024).toFixed(0)} KB, ${new Date(b.created_at).toISOString()}`)
      .join("\n"),
  };
}

async function importCsv(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = resolveInstance(userId, args);
  if (!["running", "stopped", "error"].includes(instance.status)) {
    throw new ToolError("Deploy this tournament before importing data.");
  }
  const rawFiles = Array.isArray(args.files) ? args.files : [];
  type FileIn = { kind: ImportItemKind; csv: string };
  const files: FileIn[] = [];
  const seen = new Set<string>();
  for (const entry of rawFiles) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as { kind?: unknown; csv?: unknown };
    const kind = String(e.kind ?? "");
    if (!(IMPORT_ITEM_KINDS as string[]).includes(kind)) {
      throw new ToolError(`Unsupported data kind "${kind}". Supported: ${IMPORT_ITEM_KINDS.join(", ")}`);
    }
    if (seen.has(kind)) throw new ToolError(`Only one file per kind is allowed; got duplicate ${kind}.`);
    const csv = String(e.csv ?? "");
    if (csv.trim().length === 0) throw new ToolError(`The ${kind} file is empty.`);
    if (csv.length > 2 * 1024 * 1024) throw new ToolError(`The ${kind} file is larger than 2 MB.`);
    seen.add(kind);
    files.push({ kind: kind as ImportItemKind, csv });
  }
  if (files.length === 0) throw new ToolError("Provide at least one file as {kind, csv}.");

  const report = validateUploads(files.map((f) => ({ filename: `${f.kind}.csv`, text: f.csv })));
  if (!report.ok) {
    throw new ToolError(
      `The CSV files are not valid yet, so nothing was imported. Fix these problems and send the corrected files: ${errorSummary(report, "validation error")}`,
    );
  }

  const uploadIds: string[] = [];
  for (const file of files) {
    const uploadId = newId("upl");
    const dir = path.join(config.uploadsDir, instance.id);
    mkdirSync(dir, { recursive: true });
    const target = path.join(dir, `${uploadId}-${file.kind}.csv`);
    writeFileSync(target, file.csv, "utf8");
    getDb()
      .query(
        `INSERT INTO uploads (id, user_id, instance_id, filename, path, kind, size_bytes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(uploadId, userId, instance.id, `${file.kind}.csv`, target, file.kind, file.csv.length, now());
    uploadIds.push(uploadId);
  }

  const requestId = recordRequest(userId, instance, "import", { uploads: uploadIds });

  await runValidateJob(userId, instance, requestId);
  const report2 = parseValidation(requestId);
  if (!report2?.ok) {
    return { text: `The import was NOT run. Problems in the files: ${errorSummary(report2, "Validation could not run; see the Setup page.")}` };
  }

  const importJob = enqueueJob({
    type: "setup.import",
    ownerId: userId,
    instanceId: instance.id,
    payload: { requestId },
    priority: 40,
    maxAttempts: 1,
  });
  await waitForJob(importJob.id, 300_000);
  const after = getDb().query("SELECT status, error FROM setup_requests WHERE id = ?").get(requestId) as
    | { status: string; error: string | null }
    | undefined;
  if (after?.status !== "succeeded") {
    return { text: `The import failed: ${after?.error ?? after?.status ?? "unknown"} — nothing was changed.` };
  }
  return { text: `Imported successfully into ${instance.slug}: ${files.map((f) => f.kind).join(", ")}.` };
}

async function startTournament(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = resolveInstance(userId, args);
  if (instance.status === "running") return { text: `${instance.slug} is already running.` };
  if (instance.status === "deploying" || instance.status === "deleting") {
    throw new ToolError(`${instance.slug} is currently ${instance.status}; wait for that to finish.`);
  }
  if (instance.status === "pending") {
    throw new ToolError(
      `${instance.slug} was recorded but never deployed (hosting was unavailable at the time). It needs a redeploy from the Hosting page once PostgreSQL is reachable.`,
    );
  }
  const job = enqueueJob({
    type: "instance.start",
    ownerId: userId,
    instanceId: instance.id,
    payload: { instanceId: instance.id },
    priority: 20,
  });
  await waitForJob(job.id, 120_000, false);
  const after = getInstance(instance.id)!;
  return {
    text:
      after.status === "running"
        ? `${after.slug} is running again: ${config.baseUrl}/t/${after.slug}/`
        : `${after.slug} could not start (status: ${after.status}). Last error: ${after.last_error ?? "unknown"}`,
  };
}

// ---------------------------------------------------------------------------
// Tool catalog
// ---------------------------------------------------------------------------

const properties = (props: Record<string, unknown>, required: string[]) => ({
  type: "object",
  properties: props,
  required,
});

const instanceIdOnly = properties({ instanceId: { type: "string", description: "The tournament's id" } }, ["instanceId"]);

export interface ToolSpec {
  definition: {
    type: "function";
    function: { name: string; description: string; parameters: unknown };
  };
  execute: Executor;
}

export const toolCatalog: ToolSpec[] = [
  {
    definition: {
      type: "function",
      function: {
        name: "find_tournaments",
        description:
          "List the signed-in user's tournaments with their ids, names, status and URLs. Call this first whenever you need an instance id.",
        parameters: properties({}, []),
      },
    },
    execute: findTournaments,
  },
  {
    definition: {
      type: "function",
      function: {
        name: "create_tournament",
        description: "Create and deploy a brand-new tournament. Waits for the deployment and reports the live URL.",
        parameters: properties(
          {
            name: { type: "string", description: "Human-readable tournament name" },
            slug: { type: "string", description: "Optional short URL identifier (lowercase letters, numbers, dashes)" },
            version: { type: "string", description: `Tabbycat version; one of: ${config.tabbycatVersions.join(", ")}` },
            rounds: { type: "integer", description: "Number of preliminary rounds (1-20)" },
          },
          ["name"],
        ),
      },
    },
    execute: createTournament,
  },
  {
    definition: {
      type: "function",
      function: {
        name: "get_tournament_status",
        description: "Full current status of one tournament: running state, live health probe, last error, URL.",
        parameters: instanceIdOnly,
      },
    },
    execute: getStatus,
  },
  {
    definition: {
      type: "function",
      function: {
        name: "read_tournament_settings",
        description:
          "Read the tournament's real current settings from its own database. Use the returned keys exactly when calling change_tournament_settings.",
        parameters: instanceIdOnly,
      },
    },
    execute: readSettings,
  },
  {
    definition: {
      type: "function",
      function: {
        name: "change_tournament_settings",
        description:
          "Change tournament settings (by exact key from read_tournament_settings), the tournament name, or its short name. Everything is validated by the tournament itself before anything is written, and verified afterwards. If validation reports problems, tell the user exactly what to fix and do not retry the same values.",
        parameters: properties(
          {
            instanceId: { type: "string" },
            name: { type: "string", description: "New tournament name" },
            shortName: { type: "string", description: "New short name (25 characters max)" },
            changes: {
              type: "array",
              minItems: 1,
              items: {
                type: "object",
                properties: {
                  key: { type: "string", description: "Exact setting key, e.g. scoring__score_min" },
                  value: { description: "New value; keep the type shown by read_tournament_settings (string, number, boolean or list)" },
                },
                required: ["key", "value"],
              },
            },
          },
          ["instanceId"],
        ),
      },
    },
    execute: changeSettings,
  },
  {
    definition: {
      type: "function",
      function: {
        name: "import_csv",
        description:
          "Import tournament data (teams, speakers, adjudicators, venues, rounds, motions, institutions and more) from CSV text. Files are validated twice: column checks before saving, and Tabbycat's itself during import. If validation reports problems, fix the CSV and resend; never retry unchanged data.",
        parameters: properties(
          {
            instanceId: { type: "string" },
            files: {
              type: "array",
              minItems: 1,
              maxItems: 10,
              items: {
                type: "object",
                properties: {
                  kind: { type: "string", enum: [...IMPORT_ITEM_KINDS] },
                  csv: { type: "string", description: "Full CSV text: header row plus rows, exactly matching the import headers" },
                },
                required: ["kind", "csv"],
              },
            },
          },
          ["instanceId", "files"],
        ),
      },
    },
    execute: importCsv,
  },
  {
    definition: {
      type: "function",
      function: {
        name: "check_health",
        description: "Run a live health probe right now and record the result.",
        parameters: instanceIdOnly,
      },
    },
    execute: checkHealth,
  },
  {
    definition: {
      type: "function",
      function: {
        name: "create_backup",
        description: "Create and verify a full backup (database + media) of the tournament.",
        parameters: properties(
          {
            instanceId: { type: "string" },
            label: { type: "string", description: "Short human label for the backup" },
          },
          ["instanceId"],
        ),
      },
    },
    execute: createNewBackup,
  },
  {
    definition: {
      type: "function",
      function: {
        name: "list_backups",
        description: "List the tournament's most recent backups.",
        parameters: instanceIdOnly,
      },
    },
    execute: listExistingBackups,
  },
  {
    definition: {
      type: "function",
      function: {
        name: "start_tournament",
        description: "Start a stopped or failed tournament.",
        parameters: instanceIdOnly,
      },
    },
    execute: startTournament,
  },
];

/** Plain-language column expectations for the assistant's system prompt. */
export const CSV_HEADER_SUMMARY = IMPORT_ITEM_KINDS.map((kind) => {
  const spec = KIND_SPECS[kind];
  return `${kind}: required columns ${spec.required.join(", ")}; optional ${spec.optional.join(", ")}`;
}).join("\n");

export const TOOL_DEFINITIONS = toolCatalog.map((t) => t.definition);

export async function executeTool(
  name: string,
  rawArgs: string,
  userId: string,
): Promise<string> {
  const spec = toolCatalog.find((t) => t.definition.function.name === name);
  if (!spec) throw new ToolError(`Unknown operation "${name}".`);
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(rawArgs || "{}") as Record<string, unknown>;
  } catch {
    throw new ToolError(`The arguments for ${name} were not valid JSON.`);
  }
  try {
    const result = await spec.execute(userId, args);
    return result.text;
  } catch (err) {
    if (err instanceof ToolError) throw err;
    // Surface the real cause of engine failures in ordinary language instead of
    // a stack trace, without hiding that something went wrong.
    const message = err instanceof Error ? err.message : String(err);
    log.warn("tool execution failed", { tool: name, message: message.slice(0, 300) });
    throw new ToolError(`${name} failed: ${message}`);
  }
}
