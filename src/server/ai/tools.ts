import path from "node:path";
import { createHash } from "node:crypto";
import { config } from "../config";
import { getDb, json, now } from "../db";
import { createLogger } from "../lib/logger";
import { newId } from "../lib/ids";
import {
  getInstance,
  createInstanceRow,
  assertValidSlug,
  updateInstance,
  toInstanceDto,
  type InstanceRow,
} from "../instances/service";
import { getJob, enqueueJob, type JobRow } from "../jobs/queue";
import { IMPORT_ITEM_KINDS, KIND_SPECS, validateUploads, type ImportItemKind } from "../setup/csv";
import { readTournamentConfig } from "../tabbycat/config";
import { isPostgresAvailableForHosting } from "../tabbycat/postgres";
import { createBackup, listBackups } from "../maintenance/backups";
import { runInstanceDiagnostics } from "../diagnostics/health";
import { readUploadForImport } from "./attachments";
import { createUpload } from "../storage/uploads";
import { validateTournamentName } from "../../shared/preferences";
import { tournamentTools } from "./tournamentTools";

const log = createLogger("ai-tools");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export class ToolError extends Error {}

function ownedOrReject(instance: InstanceRow, userId: string): InstanceRow {
  if (instance.user_id !== userId) {
    // Deliberately the same wording as "missing": the assistant must not leak
    // whether someone else's tournament exists.
    throw new ToolError("That tournament is not one of yours. Use find_tournaments to see your own tournaments.");
  }
  return instance;
}

/**
 * Resolve a tournament from whatever the model passed: an id from
 * find_tournaments, a slug, or a name in ordinary language. Ambiguous names are
 * reported to the user rather than guessed.
 */
async function resolveInstance(userId: string, opts: { instanceId?: unknown; tournament?: unknown } = {}): Promise<InstanceRow> {
  const raw = String(opts.instanceId ?? opts.tournament ?? "").trim();
  if (raw === "") {
    throw new ToolError("Tell me which tournament you mean, or call find_tournaments first to see your tournaments.");
  }
  const byId = await getInstance(raw);
  if (byId) return ownedOrReject(byId, userId);

  const mine = await getDb().all<InstanceRow>(
    "SELECT * FROM instances WHERE user_id = ? AND deleted_at IS NULL ORDER BY created_at DESC",
    userId,
  );
  const needle = raw.toLowerCase();
  const exact = mine.filter((i) => i.slug.toLowerCase() === needle || i.name.toLowerCase() === needle);
  if (exact.length === 1) return exact[0]!;
  const partial = mine.filter(
    (i) => i.slug.toLowerCase().includes(needle) || i.name.toLowerCase().includes(needle),
  );
  if (partial.length === 1) return partial[0]!;
  if (partial.length > 1 || exact.length > 1) {
    const choices = (partial.length > 1 ? partial : exact)
      .slice(0, 8)
      .map((i) => `"${i.name}" (id ${i.id})`)
      .join(", ");
    throw new ToolError(
      `More than one of your tournaments matches "${raw}": ${choices}. Ask the person which one they mean, then call this tool again with that id.`,
    );
  }
  throw new ToolError(`You have no tournament called "${raw}". Use find_tournaments to list your tournaments.`);
}

async function waitForJob(jobId: string, timeoutMs: number, throwOnFail = true): Promise<JobRow> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = await getJob(jobId);
    if (!job) throw new ToolError("The job handling this request disappeared. Try again.");
    if (job.status === "succeeded") return job;
    if (job.status === "failed" || job.status === "canceled") {
      if (throwOnFail) throw new ToolError(`The operation failed: ${job.error ?? "unknown reason"}`);
      return job;
    }
    if (Date.now() > deadline) return job;
    await new Promise((r) => setTimeout(r, 1500));
  }
}

function trim(text: string, max = 6000): string {
  return text.length > max ? `${text.slice(0, max)}\n…(shortened for the chat)` : text;
}

interface ValidationReportLite {
  ok: boolean;
  files?: { filename: string; rows: number; kind: string }[];
  issues?: { file?: string; field?: string; row?: number; severity: string; message: string }[];
}

async function parseValidation(requestId: string): Promise<ValidationReportLite | null> {
  const row = await getDb().get<{ validation_report: string | null }>(
    "SELECT validation_report FROM setup_requests WHERE id = ?",
    requestId,
  );
  if (!row?.validation_report) return null;
  try {
    return JSON.parse(row.validation_report) as ValidationReportLite;
  } catch {
    return null;
  }
}

function errorSummary(report: ValidationReportLite | null, fallback: string, limit = 25): string {
  const errors = (report?.issues ?? [{ severity: "error", message: fallback }]).filter(
    (i) => i.severity === "error",
  );
  const shown = errors.slice(0, limit).map(
    (i) =>
      `${i.file ? i.file + ": " : ""}${i.field ? i.field + ": " : ""}${i.row ? `row ${i.row}: ` : ""}${i.message}`,
  );
  if (errors.length > shown.length) shown.push(`…and ${errors.length - shown.length} more problem(s).`);
  return shown.join("; ");
}

function rowCounts(report: ValidationReportLite | null): string {
  return (report?.files ?? []).map((f) => `${f.filename} (${f.rows} rows)`).join(", ");
}

async function recordRequest(
  userId: string,
  instance: InstanceRow,
  kind: "configure" | "import",
  payload: Record<string, unknown>,
): Promise<string> {
  const requestId = newId("srq");
  await getDb().run(
    `INSERT INTO setup_requests (id, user_id, instance_id, kind, status, payload, validation_report, job_id, error, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'draft', ?, NULL, NULL, NULL, ?, ?)`,
    requestId,
    userId,
    instance.id,
    kind,
    json(payload),
    now(),
    now(),
  );
  return requestId;
}

async function runValidateJob(userId: string, instance: InstanceRow, requestId: string): Promise<JobRow> {
  const job = await enqueueJob({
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
  const rows = await getDb().all<InstanceRow>(
    "SELECT * FROM instances WHERE user_id = ? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 50",
    userId,
  );
  if (rows.length === 0) {
    return {
      text: "You have no tournaments yet. You can ask me to create one, for example: \"Create a five-round tournament called Delta Regional Open.\"",
    };
  }
  const list = rows.map(toInstanceDto);
  return {
    text: trim(
      list
        .map(
          (i) =>
            `${i.id}\n  name: ${i.name}\n  address: ${i.url}\n  version: ${i.tabbycatVersion}  rounds: ${i.rounds}  status: ${i.status}  health: ${i.healthStatus}`,
        )
        .join("\n"),
    ),
  };
}

async function createTournament(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const name = String(args.name ?? "").trim();
  if (name.length < 3) throw new ToolError("A tournament needs a name of at least 3 characters.");
  if (name.length > 25) throw new ToolError("Tournament names must be 25 characters or fewer for Tabbycat.");
  const version = String(args.version ?? config.defaultTabbycatVersion);
  if (!config.tabbycatVersions.includes(version)) {
    throw new ToolError(`Version must be one of: ${config.tabbycatVersions.join(", ")}`);
  }
  const rawSlug = String(args.slug ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const slug =
    rawSlug.length >= 2
      ? rawSlug
      : name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 40) || newId("").slice(1).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 16);
  assertValidSlug(slug);
  const rounds = Number(args.rounds ?? 4);
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 20) {
    throw new ToolError("Rounds must be a whole number between 1 and 20.");
  }
  const duplicate = await getDb().get<InstanceRow>(
    "SELECT * FROM instances WHERE slug = ? AND deleted_at IS NULL",
    slug,
  );
  if (duplicate) {
    if (duplicate.user_id === userId) {
      // The same request arriving twice (a retry after a dropped connection)
      // must find the first tournament, not create a second one.
      return {
        text: `${duplicate.name} already exists at ${config.baseUrl}/t/${duplicate.slug}/ (id: ${duplicate.id}, status: ${duplicate.status}). It was not created again.`,
      };
    }
    throw new ToolError(`The address /t/${slug}/ is already used. Ask for a different name or identifier.`);
  }
  if (!(await isPostgresAvailableForHosting())) {
    throw new ToolError(
      "Lintel cannot create a tournament right now because it cannot reach PostgreSQL, which tournaments use to store their data.",
    );
  }
  const count = await getDb().get<{ c: number }>(
    "SELECT COUNT(*) AS c FROM instances WHERE user_id = ? AND deleted_at IS NULL",
    userId,
  );
  if (Number(count?.c ?? 0) >= config.maxInstances) {
    throw new ToolError(`You already have ${config.maxInstances} tournaments, which is the limit.`);
  }

  const instance = await createInstanceRow({
    userId,
    name,
    slug,
    version,
    rounds,
    dir: path.join(config.instancesDir, slug),
  });
  const job = await enqueueJob({
    type: "instance.deploy",
    ownerId: userId,
    instanceId: instance.id,
    payload: { instanceId: instance.id },
    priority: 50,
    idempotencyKey: `deploy:${instance.id}`,
  }).catch(async (err) => {
    const message = `The tournament was recorded, but its deployment could not be queued: ${err instanceof Error ? err.message : String(err)}`;
    await updateInstance(instance.id, {
      status: "failed",
      last_error: message,
      health_status: "unhealthy",
      health_message: message,
    }).catch(() => undefined);
    throw new ToolError(message);
  });
  await updateInstance(instance.id, { deploy_job_id: job.id, status: "deploying" });
  const deployed = await waitForJob(job.id, 300_000, false);
  const dto = toInstanceDto((await getInstance(instance.id))!);
  if (deployed.status === "failed" || deployed.status === "canceled" || dto.status === "failed") {
    const stage = dto.deployStage.label ? ` (${dto.deployStage.label})` : "";
    throw new ToolError(
      `"${name}" could not be deployed${stage}: ${dto.lastError ?? deployed.error ?? "the deployment stopped before it finished"}. ` +
        `The failed tournament record (id: ${instance.id}) is not running at ${config.baseUrl}/t/${slug}/. ` +
        "Fix the problem and redeploy it from the Hosting page.",
    );
  }
  if (deployed.status === "succeeded" && dto.status === "running") {
    return {
      text: `${name} was created and is running. id: ${instance.id}, address: ${config.baseUrl}/t/${slug}/. It starts empty: no teams, speakers or venues yet. Add them from the Setup page, open Tabbycat to add them there, or attach a CSV here and ask me to import it.`,
    };
  }
  return {
    text:
      `${name} is still being deployed (status ${dto.status}; the deployment job is ${deployed.status}; checked for 5 minutes). ` +
      `id: ${instance.id}. It is not ready yet; watch it on the Hosting page${dto.lastError ? `; last error: ${dto.lastError}` : ""}.`,
  };
}

async function getStatus(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = await resolveInstance(userId, args);
  const dto = toInstanceDto((await getInstance(instance.id))!);
  const report = await runInstanceDiagnostics(instance);
  const stage = dto.deployStage;
  const finished = stage.history.filter((entry) => entry.ok).map((entry) => entry.label);
  return {
    text: `${dto.name} (${dto.slug})\nid: ${dto.id}\naddress: ${dto.url}\nstatus: ${dto.status}  health: ${dto.healthStatus}\nversion: ${dto.tabbycatVersion}  rounds: ${dto.rounds}\nlast error: ${dto.lastError ?? "none"}\ndeployment stage: ${stage.label ?? "none recorded"}${finished.length > 0 ? `\ncompleted steps: ${finished.join("; ")}` : ""}\nrebuild: ${dto.canRebuild.safe ? "safe" : "not now"} — ${dto.canRebuild.reason}\nhealth summary: ${report.summary}\n${report.checks.map((c) => `  [${c.status}] ${c.label}: ${c.detail}`).join("\n")}`,
  };
}

async function readSettings(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = await resolveInstance(userId, args);
  if (!["running", "stopped", "error"].includes(instance.status)) {
    throw new ToolError("This tournament has not finished being created, so its settings are not available yet.");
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
  const instance = await resolveInstance(userId, args);
  if (!["running", "stopped", "error"].includes(instance.status)) {
    throw new ToolError("This tournament has not finished being created, so its settings cannot be changed yet.");
  }
  const rawChanges: { key?: unknown; value?: unknown }[] = Array.isArray(args.changes)
    ? (args.changes as { key?: unknown; value?: unknown }[])
    : [];
  const changes: { key: string; value: unknown }[] = [];
  for (const entry of rawChanges) {
    if (!entry || typeof entry !== "object") continue;
    if (!entry.key || entry.value === undefined || entry.value === null) continue;
    changes.push({ key: String(entry.key).trim(), value: entry.value });
  }
  const name = args.name === undefined || args.name === null ? undefined : String(args.name).trim();
  const shortName =
    args.shortName === undefined || args.shortName === null ? undefined : String(args.shortName).trim();
  if (changes.length === 0 && !name && !shortName) {
    throw new ToolError("Give at least one change: a `changes` list, a `name`, or a `shortName`.");
  }
  if (name !== undefined) {
    const checked = validateTournamentName(name, "name");
    if (!checked.ok) throw new ToolError(checked.message);
  }

  const requestId = await recordRequest(userId, instance, "configure", { name, shortName, changes });
  await runValidateJob(userId, instance, requestId);
  const report = await parseValidation(requestId);
  if (!report?.ok) {
    return {
      text: `The change was NOT applied. Problems found: ${errorSummary(report, "The check could not run; see the Setup page for details.")}`,
    };
  }

  const applyJob = await enqueueJob({
    type: "setup.configure",
    ownerId: userId,
    instanceId: instance.id,
    payload: { requestId },
    priority: 40,
    maxAttempts: 1,
  });
  await waitForJob(applyJob.id, 150_000);
  const after = await getDb().get<{ status: string; error: string | null }>(
    "SELECT status, error FROM setup_requests WHERE id = ?",
    requestId,
  );
  if (after?.status !== "succeeded") {
    return { text: `The change could not be applied: ${after?.error ?? after?.status ?? "unknown"}. Nothing was changed.` };
  }
  return {
    text: `Done: ${changes.length} setting(s)${name ? ` and the tournament name ("${name}")` : ""} were checked by the tournament, saved, and read back to confirm.`,
  };
}

async function checkHealth(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = await resolveInstance(userId, args);
  const report = await runInstanceDiagnostics(instance);
  await updateInstance(instance.id, {
    health_status:
      report.status === "ok" ? "healthy" : report.status === "attention" ? "degraded" : report.status === "failing" ? "unhealthy" : "unknown",
    health_message: report.summary,
    health_checked_at: now(),
  });
  const lines = report.checks.map((check) => {
    const label =
      check.status === "ok"
        ? "Working"
        : check.status === "attention"
          ? "Needs attention"
          : check.status === "failing"
            ? "Not working"
            : "Could not check";
    return `${label} — ${check.label}: ${check.detail}${check.nextStep ? ` Next: ${check.nextStep}` : ""}`;
  });
  return {
    text: `Health check for ${instance.name}: ${report.summary}\nChecked in order: the process, the local Tabbycat port, the public /t/${instance.slug}/ address (does it really return Tabbycat?), and the Tabbycat sign-in Lintel uses for Open Tabbycat, then the database, files and logs.\n${lines.join("\n")}\nThis was a read-only check; nothing was restarted or changed.`,

  };
}

async function createNewBackup(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = await resolveInstance(userId, args);
  if (instance.status === "deploying" || instance.status === "deleting") {
    throw new ToolError(`${instance.slug} is still ${instance.status}; wait for that to finish before making a backup.`);
  }
  if (!(await isPostgresAvailableForHosting())) {
    throw new ToolError("A backup needs PostgreSQL, which Lintel cannot reach right now.");
  }
  const label = String(args.label ?? "backup taken from the chat assistant").slice(0, 120);
  const backup = await createBackup(instance.id, userId, "manual", (message) => log.debug(message), label);
  return {
    text: `Backup created and tested: ${backup.id}, ${(backup.size_bytes / 1024).toFixed(0)} KB. Restoring still happens on the Maintenance page, because it replaces the tournament's live data and asks you to type the tournament address to confirm.`,
  };
}

async function listExistingBackups(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = await resolveInstance(userId, args);
  const rows = (await listBackups(instance.id)).slice(0, 10);
  if (rows.length === 0) return { text: `${instance.name} has no backups yet.` };
  return {
    text: rows
      .map(
        (b) =>
          `${b.id}: ${b.kind}, ${b.status}, ${(b.size_bytes / 1024).toFixed(0)} KB, ${new Date(b.created_at).toISOString()}${b.verified ? " (tested)" : ""}`,
      )
      .join("\n"),
  };
}

async function importCsv(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = await resolveInstance(userId, args);
  if (!["running", "stopped", "error"].includes(instance.status)) {
    throw new ToolError("This tournament has not finished being created, so data cannot be imported yet.");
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
    if (csv.length > 2 * 1024 * 1024) {
      throw new ToolError(
        `The ${kind} data is larger than 2 MB. Attach it as a file instead; I can import the attached copy without retyping it.`,
      );
    }
    seen.add(kind);
    files.push({ kind: kind as ImportItemKind, csv });
  }
  if (files.length === 0) throw new ToolError("Provide at least one file as {kind, csv}, or use import_uploaded_files for an attachment.");

  const report = validateUploads(
    files.map((f) => ({ filename: `${f.kind}.csv`, text: f.csv })),
    instance.tabbycat_version,
  );
  if (!report.ok) {
    throw new ToolError(
      `These files are not valid yet, so nothing was imported: ${errorSummary(report, "validation error")}. Fix those rows and send the corrected data.`,
    );
  }

  const uploadIds: string[] = [];
  for (const file of files) {
    const upload = await createUpload({
      userId,
      instanceId: instance.id,
      kind: file.kind,
      filename: `${file.kind}.csv`,
      contentType: "text/csv; charset=utf-8",
      bytes: new TextEncoder().encode(file.csv),
      sha256: createHash("sha256").update(file.csv).digest("hex"),
    });
    uploadIds.push(upload.id);
  }

  return applyImportRequest(userId, instance, uploadIds, report);
}

/**
 * Import files that were attached to the chat. The original bytes are read from
 * the server's stored copy, so large files are imported in full and the model
 * never has to regenerate them.
 */
async function importUploadedFiles(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = await resolveInstance(userId, args);
  if (!["running", "stopped", "error"].includes(instance.status)) {
    throw new ToolError("This tournament has not finished being created, so data cannot be imported yet.");
  }
  const rawFiles = Array.isArray(args.files) ? args.files : [];
  if (rawFiles.length === 0) throw new ToolError("Give at least one uploaded file as {uploadId, kind}.");
  const files: { uploadId: string; kind: ImportItemKind; text: string }[] = [];
  const seenKinds = new Set<string>();
  for (const entry of rawFiles) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as { uploadId?: unknown; kind?: unknown };
    const uploadId = String(e.uploadId ?? "").trim();
    if (!uploadId) throw new ToolError("Every uploaded file needs its uploadId from the attachment list.");
    const explicitKind = e.kind === undefined ? undefined : String(e.kind);
    if (explicitKind && !(IMPORT_ITEM_KINDS as string[]).includes(explicitKind)) {
      throw new ToolError(`"${explicitKind}" is not a supported kind. Supported: ${IMPORT_ITEM_KINDS.join(", ")}`);
    }
    const stored = await readUploadForImport({
      userId,
      instanceId: instance.id,
      uploadId,
      kind: explicitKind as ImportItemKind | undefined,
    });
    if (seenKinds.has(stored.kind)) throw new ToolError(`Only one file per kind is allowed; got two ${stored.kind} files.`);
    seenKinds.add(stored.kind);
    files.push({ uploadId, kind: stored.kind, text: stored.text });
  }
  if (files.length === 0) throw new ToolError("None of those attachments could be read.");

  const report = validateUploads(
    files.map((f) => ({ filename: `${f.kind}.csv`, text: f.text })),
    instance.tabbycat_version,
  );
  if (!report.ok) {
    return {
      text: `Nothing was imported. ${rowCounts(report)} were checked and these problems must be fixed first: ${errorSummary(report, "validation error")}`,
    };
  }

  const already = await findEarlierImport(instance.id, files.map((f) => f.uploadId));
  if (already) {
    return {
      text: `These exact files were already imported into ${instance.name} (${new Date(already.created_at).toLocaleString()}). I did not run them again, to avoid duplicate teams or speakers. If you meant to add more data, attach the new rows as a separate file.`,
    };
  }

  return applyImportRequest(userId, instance, files.map((f) => f.uploadId), report);
}

async function findEarlierImport(
  instanceId: string,
  uploadIds: string[],
): Promise<{ created_at: number } | null> {
  const wanted = [...uploadIds].sort().join(",");
  const rows = await getDb().all<{ created_at: number; payload: string }>(
    "SELECT created_at, payload FROM setup_requests WHERE instance_id = ? AND kind = 'import' AND status = 'succeeded' ORDER BY created_at DESC LIMIT 20",
    instanceId,
  );
  for (const row of rows) {
    try {
      const payload = JSON.parse(row.payload) as { uploads?: string[] };
      if ((payload.uploads ?? []).slice().sort().join(",") === wanted) return row;
    } catch {
      /* ignore malformed history rows */
    }
  }
  return null;
}

async function applyImportRequest(
  userId: string,
  instance: InstanceRow,
  uploadIds: string[],
  report: ValidationReportLite,
): Promise<{ text: string }> {
  const requestId = await recordRequest(userId, instance, "import", { uploads: uploadIds });
  await runValidateJob(userId, instance, requestId);
  const second = await parseValidation(requestId);
  if (!second?.ok) {
    return {
      text: `The import was NOT run. Problems in the files: ${errorSummary(second, "The check could not run; see the Setup page.")}`,
    };
  }

  const importJob = await enqueueJob({
    type: "setup.import",
    ownerId: userId,
    instanceId: instance.id,
    payload: { requestId },
    priority: 40,
    maxAttempts: 1,
  });
  await waitForJob(importJob.id, 300_000);
  const after = await getDb().get<{ status: string; error: string | null }>(
    "SELECT status, error FROM setup_requests WHERE id = ?",
    requestId,
  );
  if (after?.status !== "succeeded") {
    return { text: `The import failed: ${after?.error ?? after?.status ?? "unknown"} — nothing was changed.` };
  }
  const kinds = report.files?.map((f) => f.kind).join(", ") || "your data";
  return {
    text: `Imported successfully into ${instance.name}: ${kinds}. ${rowCounts(report)} were checked and applied. Open ${config.baseUrl}/t/${instance.slug}/ to see them in Tabbycat.`,
  };
}

async function startTournament(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = await resolveInstance(userId, args);
  if (instance.status === "running") return { text: `${instance.slug} is already running: ${config.baseUrl}/t/${instance.slug}/` };
  if (instance.status === "deploying" || instance.status === "deleting") {
    throw new ToolError(`${instance.slug} is currently ${instance.status}; wait for that to finish.`);
  }
  if (instance.status === "pending") {
    throw new ToolError(
      `${instance.slug} was recorded but never created (hosting was unavailable at the time). Redeploy it from the Hosting page once PostgreSQL is reachable.`,
    );
  }
  const job = await enqueueJob({
    type: "instance.start",
    ownerId: userId,
    instanceId: instance.id,
    payload: { instanceId: instance.id },
    priority: 20,
    idempotencyKey: `start:${instance.id}`,
  });
  await waitForJob(job.id, 120_000, false);
  const after = (await getInstance(instance.id))!;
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

const instanceIdOnly = properties(
  {
    instanceId: {
      type: "string",
      description: "The tournament's id from find_tournaments, or its exact name/slug when that is unambiguous",
    },
  },
  ["instanceId"],
);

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
          "List the signed-in person's tournaments with ids, names, addresses and status. Call this first whenever you need a tournament id, or when names are ambiguous.",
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
        description:
          "Create and start a brand-new tournament (a real Tabbycat installation). It begins empty: no teams, speakers or venues. Waits for creation and reports the live address.",
        parameters: properties(
          {
            name: { type: "string", description: "Human-readable tournament name (25 characters max)" },
            slug: { type: "string", description: "Optional short address identifier (lowercase letters, numbers, dashes)" },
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
        description: "Current status of one tournament, including a fresh read-only health report and its address.",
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
          "Change tournament settings (by exact key from read_tournament_settings), the tournament name, or its short name. Everything is validated by the tournament itself before anything is written and verified afterwards. If validation reports problems, tell the person exactly what to fix and do not retry the same values.",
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
                  value: { description: "New value; keep the type shown by read_tournament_settings" },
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
          "Import tournament data from CSV text the person pasted in chat. Only use this for small pasted tables; for an attached file call import_uploaded_files instead so the whole file is imported exactly as uploaded.",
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
        name: "import_uploaded_files",
        description:
          "Import files already attached to this chat, using their uploadId and kind. The server reads the complete stored file, so large files are imported in full and never truncated. Always prefer this over retyping rows with import_csv.",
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
                  uploadId: { type: "string", description: "The uploadId shown in the attached-files list" },
                  kind: { type: "string", enum: [...IMPORT_ITEM_KINDS], description: "The data kind this file holds" },
                },
                required: ["uploadId", "kind"],
              },
            },
          },
          ["instanceId", "files"],
        ),
      },
    },
    execute: importUploadedFiles,
  },
  {
    definition: {
      type: "function",
      function: {
        name: "check_health",
        description:
          "Run a read-only health check: whether the process is alive, whether Tabbycat answers on its local port, whether the public /t/<slug>/ address really serves the Tabbycat interface (not the Lintel app), whether Lintel can sign in to Tabbycat, plus PostgreSQL, the tournament database, the last setup operation, files, disk space and recent log errors. Reports what worked, what needs attention, what is not working and what could not be checked. Never restarts anything.",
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
        description: "Create and test a full backup (database + media) of the tournament.",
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
  // Rounds, motions, draws, standings and participants. Kept in their own
  // module because they call the tournament's own database rather than
  // Lintel's metadata.
  ...tournamentTools,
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
    const message = err instanceof Error ? err.message : String(err);
    log.warn("tool execution failed", { tool: name, message: message.slice(0, 300) });
    throw new ToolError(`${name} failed: ${message}`);
  }
}
