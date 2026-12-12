import { z } from "zod";
import type { Hono } from "hono";
import { badRequest, forbidden, notFound } from "../lib/errors";
import { recordAudit } from "../lib/audit";
import { currentUser, parseBody } from "../lib/guards";
import { clientIp, type AppEnv } from "../http/app";
import { getInstance } from "./service";
import type { InstanceRow } from "./service";
import {
  TournamentOperationError,
  addVenue,
  checkPublicPages,
  createDraw,
  deleteMotion,
  listParticipants,
  publishDraw,
  readMotions,
  readStandings,
  readTournamentOverview,
  releaseMotions,
  saveMotion,
  saveRound,
  setRoundAvailability,
} from "../tabbycat/operations";

/**
 * Tournament content endpoints. Everything here talks to the tournament's own
 * Tabbycat database through the same service the assistant uses, so the UI and
 * the AI can never disagree about what is possible.
 */

async function ownedInstance(
  c: { req: { param: (k: string) => string } },
  userId: string,
  isAdmin: boolean,
  roles: InstanceRow["status"][] = ["running", "stopped", "error"],
): Promise<InstanceRow> {
  const instance = await getInstance(c.req.param("id"));
  if (!instance) throw notFound("That tournament does not exist.");
  if (instance.user_id !== userId && !isAdmin) throw forbidden("That tournament belongs to another account.");
  if (!roles.includes(instance.status)) {
    throw badRequest(`This tournament is ${instance.status}. Start it before managing its rounds or motions.`);
  }
  return instance;
}

function operationError(err: unknown): never {
  if (err instanceof TournamentOperationError) throw badRequest(err.message);
  throw err;
}

const motionSchema = z.object({
  motionId: z.number().int().positive().optional(),
  reference: z.string().trim().min(1, "Add a short reference, for example “THW ban X”.").max(100),
  text: z.string().trim().min(1, "Add the full motion text.").max(500),
  infoSlide: z.string().max(20_000).default(""),
  roundIds: z.array(z.number().int().positive()).max(50).default([]),
});

const releaseSchema = z.object({
  roundId: z.number().int().positive(),
  mode: z.enum(["motions", "info", "none"]),
});

const roundSchema = z.object({
  roundId: z.number().int().positive().optional(),
  name: z.string().trim().min(1, "A round needs a name.").max(40),
  abbreviation: z.string().trim().min(1, "A round needs a short abbreviation.").max(10),
  seq: z.number().int().min(1).max(100),
  stage: z.enum(["preliminary", "elimination"]).default("preliminary"),
  drawType: z.string().trim().default("power_paired"),
});

const availabilitySchema = z.object({
  roundId: z.number().int().positive(),
  mode: z.enum(["all", "clear"]).default("all"),
});

const drawSchema = z.object({
  roundId: z.number().int().positive(),
  action: z.enum(["create", "publish"]),
});

const venueSchema = z.object({
  name: z.string().trim().min(1, "A venue needs a name.").max(100),
  priority: z.number().int().min(0).max(100).default(10),
});

export function registerTournamentRoutes(app: Hono<AppEnv>) {
  app.get("/api/instances/:id/tournament", async (c) => {
    const user = currentUser(c);
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    try {
      return c.json({ overview: await readTournamentOverview(instance) });
    } catch (err) {
      operationError(err);
    }
  });

  app.get("/api/instances/:id/motions", async (c) => {
    const user = currentUser(c);
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    try {
      const listed = await readMotions(instance);
      return c.json({ ...listed, publicPages: await checkPublicPages(instance) });
    } catch (err) {
      operationError(err);
    }
  });

  app.post("/api/instances/:id/motions", async (c) => {
    const user = currentUser(c);
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    const body = parseBody(motionSchema, await c.req.json().catch(() => ({})));
    try {
      const result = await saveMotion(instance, body);
      recordAudit({
        actorId: user.id,
        actorEmail: user.email,
        action: body.motionId ? "tournament.motion.update" : "tournament.motion.create",
        targetType: "instance",
        targetId: instance.id,
        ip: clientIp(c),
        meta: { motionId: result.motion.id, rounds: body.roundIds.length },
      });
      return c.json(result);
    } catch (err) {
      operationError(err);
    }
  });

  app.delete("/api/instances/:id/motions/:motionId", async (c) => {
    const user = currentUser(c);
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    const motionId = Number.parseInt(c.req.param("motionId"), 10);
    if (!Number.isInteger(motionId) || motionId < 1) throw badRequest("Choose a motion to delete.");
    try {
      const result = await deleteMotion(instance, motionId);
      recordAudit({
        actorId: user.id,
        actorEmail: user.email,
        action: "tournament.motion.delete",
        targetType: "instance",
        targetId: instance.id,
        ip: clientIp(c),
        meta: { motionId, reference: result.deleted },
      });
      return c.json(result);
    } catch (err) {
      operationError(err);
    }
  });

  app.post("/api/instances/:id/motions/release", async (c) => {
    const user = currentUser(c);
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    const body = parseBody(releaseSchema, await c.req.json().catch(() => ({})));
    try {
      const result = await releaseMotions(instance, body.roundId, body.mode);
      recordAudit({
        actorId: user.id,
        actorEmail: user.email,
        action: "tournament.motions.release",
        targetType: "instance",
        targetId: instance.id,
        ip: clientIp(c),
        meta: { roundId: body.roundId, mode: body.mode },
      });
      return c.json(result);
    } catch (err) {
      operationError(err);
    }
  });

  app.post("/api/instances/:id/rounds", async (c) => {
    const user = currentUser(c);
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    const body = parseBody(roundSchema, await c.req.json().catch(() => ({})));
    try {
      const result = await saveRound(instance, body);
      recordAudit({
        actorId: user.id,
        actorEmail: user.email,
        action: body.roundId ? "tournament.round.update" : "tournament.round.create",
        targetType: "instance",
        targetId: instance.id,
        ip: clientIp(c),
        meta: { roundId: result.round.id, seq: result.round.seq },
      });
      return c.json(result);
    } catch (err) {
      operationError(err);
    }
  });

  app.post("/api/instances/:id/rounds/availability", async (c) => {
    const user = currentUser(c);
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    const body = parseBody(availabilitySchema, await c.req.json().catch(() => ({})));
    try {
      return c.json(await setRoundAvailability(instance, body.roundId, body.mode));
    } catch (err) {
      operationError(err);
    }
  });

  app.post("/api/instances/:id/draw", async (c) => {
    const user = currentUser(c);
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    const body = parseBody(drawSchema, await c.req.json().catch(() => ({})));
    try {
      const result =
        body.action === "create"
          ? await createDraw(instance, body.roundId)
          : await publishDraw(instance, body.roundId);
      recordAudit({
        actorId: user.id,
        actorEmail: user.email,
        action: body.action === "create" ? "tournament.draw.create" : "tournament.draw.publish",
        targetType: "instance",
        targetId: instance.id,
        ip: clientIp(c),
        meta: { roundId: body.roundId },
      });
      return c.json(result);
    } catch (err) {
      operationError(err);
    }
  });

  app.get("/api/instances/:id/participants", async (c) => {
    const user = currentUser(c);
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    try {
      return c.json(await listParticipants(instance));
    } catch (err) {
      operationError(err);
    }
  });

  app.post("/api/instances/:id/venues", async (c) => {
    const user = currentUser(c);
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    const body = parseBody(venueSchema, await c.req.json().catch(() => ({})));
    try {
      return c.json(await addVenue(instance, body.name, body.priority));
    } catch (err) {
      operationError(err);
    }
  });

  app.get("/api/instances/:id/standings", async (c) => {
    const user = currentUser(c);
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    try {
      return c.json(await readStandings(instance));
    } catch (err) {
      operationError(err);
    }
  });
}
