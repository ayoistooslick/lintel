import { z } from "zod";
import type { Hono } from "hono";
import { createHash } from "node:crypto";
import { getDb, json, now, parseJson } from "../db";
import { AppError, badRequest, conflict, forbidden, notFound } from "../lib/errors";
import { readTournamentConfig } from "../tabbycat/config";
import { describeInstanceFailure, InstanceScriptError } from "../tabbycat/python";
import { recordAudit } from "../lib/audit";
import { newId } from "../lib/ids";
import { currentUser, parseBody } from "../lib/guards";
import { clientIp, type AppEnv } from "../http/app";
import { getInstance, type InstanceRow } from "../instances/service";
import { requireActiveSubscription } from "../billing/service";
import { enqueueJob, getJob, toJobDto } from "../jobs/queue";
import { IMPORT_ITEM_KINDS, UNSUPPORTED_NOTES, detectKind, detectKindFromHeader, parseCsv } from "./csv";
import { createUpload, deleteUploadObject, getUpload } from "../storage/uploads";
import type { ValidationReport } from "../../shared/types";

const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;

async function ownedInstance(
  c: { req: { param: (k: string) => string } },
  userId: string,
  isAdmin: boolean,
): Promise<InstanceRow> {
  const id = c.req.param("id");
  const instance = await getInstance(id);
  if (!instance) throw notFound("Instance not found");
  if (instance.user_id !== userId && !isAdmin) throw forbidden("You do not have access to this instance");
  return instance;
}

interface SetupRequestRow {
  id: string;
  user_id: string;
  instance_id: string;
  kind: "configure" | "import";
  status: string;
  payload: string;
  validation_report: string | null;
  job_id: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
}

async function ownedRequest(
  c: { req: { param: (k: string) => string } },
  userId: string,
  isAdmin: boolean,
): Promise<SetupRequestRow> {
  const id = c.req.param("id");
  const request = await getDb().get<SetupRequestRow>("SELECT * FROM setup_requests WHERE id = ?", id);
  if (!request) throw notFound("Setup request not found");
  if (request.user_id !== userId && !isAdmin) throw forbidden("You do not have access to this setup request");
  return request;
}

/**
 * A single setting's new value. Values keep their JSON type (the setting may be
 * a yes/no, a number, text, or a list), because Tabbycat's preferences are
 * typed and coercing everything to a string is what made earlier validation
 * disagree with the instance.
 */
const changeValueSchema = z.union([
  z.string().max(20_000),
  z.number(),
  z.boolean(),
  z.array(z.string().max(500)).max(64),
]);

const configureSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Enter a tournament name.")
    .max(25, "Tournament names must be 25 characters or fewer for Tabbycat.")
    .optional(),
  shortName: z
    .string()
    .trim()
    .max(25, "The short name must be 25 characters or fewer.")
    .optional(),
  changes: z
    .array(
      z.object({
        key: z.string().trim().min(1, "Every change needs a setting name.").max(200),
        value: changeValueSchema,
      }),
    )
    .max(200)
    .default([]),
});

const importSchema = z.object({
  uploadIds: z.array(z.string().trim().min(1)).min(1, "Upload at least one CSV file").max(20),
});

function toSetupDto(row: SetupRequestRow) {
  return {
    id: row.id,
    userId: row.user_id,
    instanceId: row.instance_id,
    kind: row.kind,
    status: row.status,
    payload: parseJson<Record<string, unknown>>(row.payload, {}),
    validationReport: row.validation_report
      ? (JSON.parse(row.validation_report) as ValidationReport)
      : null,
    jobId: row.job_id,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function registerSetupRoutes(app: Hono<AppEnv>) {
  app.get("/api/setup/items", (c) =>
    c.json({
      items: IMPORT_ITEM_KINDS,
      // What Tabbycat v2.12.1 cannot import from a CSV, stated plainly rather
      // than offering a file type that would fail.
      notes: UNSUPPORTED_NOTES,
    }),
  );

  /**
   * The tournament's current settings, read straight from the instance so the
   * page shows real values, real labels and the choices its Tabbycat version
   * defines. Reading goes through PostgreSQL, so it also works while the
   * tournament is stopped.
   */
  app.get("/api/instances/:id/tournament-settings", async (c) => {
    const user = currentUser(c);
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    if (!["running", "stopped", "error"].includes(instance.status)) {
      throw conflict("Deploy this tournament before reading its settings.");
    }
    try {
      const settings = await readTournamentConfig(instance);
      return c.json({ config: settings });
    } catch (err) {
      throw new AppError(
        "conflict",
        err instanceof InstanceScriptError ? err.message : describeInstanceFailure(String(err)),
      );
    }
  });

  app.get("/api/instances/:id/setup/requests", async (c) => {
    const user = currentUser(c);
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    const rows = await getDb().all<SetupRequestRow>(
      "SELECT * FROM setup_requests WHERE instance_id = ? ORDER BY created_at DESC LIMIT 100",
      instance.id,
    );
    return c.json({ requests: rows.map(toSetupDto) });
  });

  app.post("/api/instances/:id/setup/requests", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.setup");
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    if (!["running", "stopped", "error"].includes(instance.status)) {
      throw conflict("The instance must finish deploying before setup operations can run");
    }
    const raw = await c.req.json().catch(() => ({}));
    const kind = (raw as { kind?: string }).kind;
    if (kind !== "configure" && kind !== "import") throw badRequest("kind must be 'configure' or 'import'");

    let payload: Record<string, unknown>;
    if (kind === "configure") {
      const body = parseBody(configureSchema, raw);
      payload = { name: body.name, shortName: body.shortName, changes: body.changes };
    } else {
      const body = parseBody(importSchema, raw);
      for (const uploadId of body.uploadIds) {
        const upload = await getDb().get<{ id: string; instance_id: string }>(
          "SELECT id, instance_id FROM uploads WHERE id = ?",
          uploadId,
        );
        if (!upload || upload.instance_id !== instance.id) {
          throw badRequest(`Upload ${uploadId} not found for this instance`);
        }
      }
      payload = { uploads: body.uploadIds };
    }

    const id = newId("srq");
    await getDb().run(
      `INSERT INTO setup_requests (id, user_id, instance_id, kind, status, payload, validation_report, job_id, error, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'draft', ?, NULL, NULL, NULL, ?, ?)`,
      id,
      user.id,
      instance.id,
      kind,
      json(payload),
      now(),
      now(),
    );
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "setup.create_request",
      targetType: "setup_request",
      targetId: id,
      ip: clientIp(c),
      meta: { kind, instance: instance.slug },
    });
    const row = await getDb().get<SetupRequestRow>("SELECT * FROM setup_requests WHERE id = ?", id);
    return c.json({ request: toSetupDto(row!) }, 201);
  });

  app.post("/api/setup/requests/:id/validate", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.setup");
    const request = await ownedRequest(c, user.id, user.role === "admin");
    if (!["draft", "invalid", "validated"].includes(request.status)) {
      throw conflict(`Cannot validate a request in status ${request.status}`);
    }
    const job = await enqueueJob({
      type: "setup.validate",
      ownerId: user.id,
      instanceId: request.instance_id,
      payload: { requestId: request.id },
      priority: 40,
      idempotencyKey: `setup.validate:${request.id}`,
    });
    await getDb().run(
      "UPDATE setup_requests SET status = 'draft', job_id = ?, updated_at = ? WHERE id = ?",
      job.id,
      now(),
      request.id,
    );
    return c.json({ job: toJobDto(job) }, 201);
  });

  app.post("/api/setup/requests/:id/apply", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.setup");
    const request = await ownedRequest(c, user.id, user.role === "admin");
    if (request.status !== "validated") {
      throw conflict("Validate the request first; only validated requests can be applied");
    }
    const report = request.validation_report ? (JSON.parse(request.validation_report) as ValidationReport) : null;
    if (!report?.ok) throw conflict("Validation did not pass; fix the reported errors first");

    const type = request.kind === "configure" ? "setup.configure" : "setup.import";
    const pending = await getDb().get(
      "SELECT id FROM jobs WHERE instance_id = ? AND status IN ('queued','running') AND type LIKE 'setup.%'",
      request.instance_id,
    );
    if (pending) throw conflict("Another setup job is already running for this instance");

    const job = await enqueueJob({
      type,
      ownerId: user.id,
      instanceId: request.instance_id,
      payload: { requestId: request.id },
      priority: 45,
      idempotencyKey: `setup.apply:${request.id}`,
    });
    await getDb().run(
      "UPDATE setup_requests SET status = 'queued', job_id = ?, updated_at = ? WHERE id = ?",
      job.id,
      now(),
      request.id,
    );
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "setup.apply",
      targetType: "setup_request",
      targetId: request.id,
      ip: clientIp(c),
    });
    return c.json({ job: toJobDto(job) }, 201);
  });

  app.delete("/api/setup/requests/:id", async (c) => {
    const user = currentUser(c);
    const request = await ownedRequest(c, user.id, user.role === "admin");
    if (["queued", "running"].includes(request.status)) {
      throw conflict("The request is executing and cannot be removed right now");
    }
    await getDb().run("DELETE FROM setup_requests WHERE id = ?", request.id);
    return c.json({ ok: true });
  });

  app.get("/api/setup/requests/:id", async (c) => {
    const user = currentUser(c);
    const request = await ownedRequest(c, user.id, user.role === "admin");
    const job = request.job_id ? await getJob(request.job_id) : null;
    return c.json({ request: toSetupDto(request), job: job ? toJobDto(job) : null });
  });

  // ---- CSV uploads ---------------------------------------------------------

  app.post("/api/instances/:id/uploads", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.setup");
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    const body = await c.req.parseBody().catch(() => null);
    if (!body) throw badRequest("Expected multipart form data");
    const file = body.file;
    if (!file || typeof file === "string") throw badRequest("Attach a file under the 'file' field");
    if (file.size === 0) throw badRequest("The uploaded file is empty");
    if (file.size > MAX_UPLOAD_BYTES) throw badRequest("CSV uploads are limited to 2 MB");

    const original = (file.name ?? "upload.csv").replace(/[^A-Za-z0-9._-]/g, "_");
    if (!original.toLowerCase().endsWith(".csv")) {
      throw badRequest(
        "Only .csv files can be imported here. In a spreadsheet, use File → Save as → CSV first.",
      );
    }
    const bytes = await file.arrayBuffer();
    const text = Buffer.from(bytes).toString("utf8");
    // The file name is a hint, not a requirement: a CSV exported as
    // "export.csv" is still recognised from its column headers.
    const parsed = parseCsv(text);
    const kind =
      detectKind(original) ?? detectKindFromHeader(parsed.header, instance.tabbycat_version);
    if (!kind) {
      const unsupported = UNSUPPORTED_NOTES[original.toLowerCase().replace(/\.csv$/, "")];
      throw badRequest(
        unsupported ??
          `Lintel could not tell what this file contains. Its columns were: ${parsed.header.slice(0, 12).join(", ") || "none"}. Rename it after the data it holds — ${IMPORT_ITEM_KINDS.map((item) => `${item}.csv`).join(", ")} — or check that the first row contains column headings. Supported by Tabbycat ${instance.tabbycat_version}: ${IMPORT_ITEM_KINDS.join(", ")}`,
      );
    }

    const upload = await createUpload({
      userId: user.id,
      instanceId: instance.id,
      kind,
      filename: `${kind}.csv`,
      contentType: "text/csv; charset=utf-8",
      bytes: new Uint8Array(bytes),
      sha256: createHash("sha256").update(new Uint8Array(bytes)).digest("hex"),
    });
    recordAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "setup.upload",
      targetType: "instance",
      targetId: instance.id,
      meta: { kind, size: file.size },
    });
    return c.json(
      { upload: { id: upload.id, filename: upload.filename, kind, sizeBytes: upload.size_bytes } },
      201,
    );
  });

  app.delete("/api/uploads/:id", async (c) => {
    const user = currentUser(c);
    const id = c.req.param("id");
    const row = await getUpload(id);
    if (!row) throw notFound("Upload not found");
    if (row.user_id !== user.id && user.role !== "admin") throw forbidden();
    await deleteUploadObject(row);
    await getDb().run("DELETE FROM uploads WHERE id = ?", id);
    return c.json({ ok: true });
  });
}
