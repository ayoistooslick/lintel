import { z } from "zod";
import type { Hono } from "hono";
import { badRequest, forbidden, notFound } from "../lib/errors";
import { recordAudit } from "../lib/audit";
import { currentUser, parseBody } from "../lib/guards";
import { clientIp, type AppEnv } from "../http/app";
import { getInstance, assertInstanceNotExpired } from "./service";
import { requireActiveSubscription } from "../billing/service";
import type { InstanceRow } from "./service";
import {
  TournamentOperationError,
  createDraw,
  deleteAdjudicator,
  deleteInstitution,
  deleteMotion,
  deleteTeam,
  deleteVenue,
  deleteVenueCategory,
  deleteVenueConstraint,
  publishDraw,
  readMotions,
  readParticipants,
  readStandings,
  readTournamentOverview,
  releaseMotions,
  saveAdjudicators,
  saveInstitutions,
  saveMotion,
  saveRound,
  saveTeams,
  saveVenueCategories,
  saveVenueConstraints,
  saveVenues,
  setAdjudicatorConflicts,
  setRoundAvailability,
} from "../tabbycat/operations";

/**
 * Tournament content endpoints. Everything here talks to the tournament's own
 * Tabbycat database through the same service the assistant uses, so the UI and
 * the AI can never disagree about what is possible.
 */

async function ownedInstance(
  c: { req: { param: (k: string) => string; method?: string } },
  userId: string,
  isAdmin: boolean,
  roles: InstanceRow["status"][] = ["running", "stopped", "failed", "error"],
): Promise<InstanceRow> {
  const instance = await getInstance(c.req.param("id"));
  if (!instance) throw notFound("That tournament does not exist.");
  if (instance.user_id !== userId && !isAdmin) throw forbidden("That tournament belongs to another account.");
  if (!roles.includes(instance.status)) {
    throw badRequest(`This tournament is ${instance.status}. Start it before managing its rounds or motions.`);
  }
  // Expired tournaments are read-only: block writes but allow reads.
  if (c.req.method && c.req.method.toUpperCase() !== "GET") {
    assertInstanceNotExpired(instance);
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

const institutionItemSchema = z.object({
  id: z.number().int().positive().optional(),
  name: z.string().trim().min(1, "An institution needs a name.").max(100),
  code: z.string().trim().min(1, "An institution needs a short code.").max(20),
});

const speakerItemSchema = z.object({
  id: z.number().int().positive().optional(),
  name: z.string().trim().min(1, "A speaker needs a name.").max(70),
  email: z.string().trim().max(254).default(""),
});

const teamItemSchema = z.object({
  id: z.number().int().positive().optional(),
  reference: z.string().trim().min(1, "A team needs a name.").max(150),
  institutionId: z.number().int().positive().nullable().optional(),
  useInstitutionPrefix: z.boolean().default(false),
  seed: z.number().int().min(0).nullable().optional(),
  speakers: z.array(speakerItemSchema).max(10).default([]),
});

const adjudicatorItemSchema = z.object({
  id: z.number().int().positive().optional(),
  name: z.string().trim().min(1, "An adjudicator needs a name.").max(70),
  institutionId: z.number().int().positive().nullable().optional(),
  email: z.string().trim().max(254).default(""),
  baseScore: z.number().min(0).max(100).optional(),
  trainee: z.boolean().default(false),
  independent: z.boolean().default(false),
  adjCore: z.boolean().default(false),
});

const conflictsSchema = z.object({
  institutionIds: z.array(z.number().int().positive()).max(200).default([]),
  teamIds: z.array(z.number().int().positive()).max(500).default([]),
  adjudicatorIds: z.array(z.number().int().positive()).max(500).default([]),
});

const venueItemSchema = z.object({
  id: z.number().int().positive().optional(),
  name: z.string().trim().min(1, "A room needs a name.").max(40),
  priority: z.number().int().min(0).max(10_000).default(100),
  url: z.string().trim().max(500).default(""),
});

const venueCategoryItemSchema = z.object({
  id: z.number().int().positive().optional(),
  name: z.string().trim().min(1, "A room category needs a name.").max(80),
  description: z.string().trim().max(200).default(""),
  displayInVenueName: z.enum(["-", "P", "S"]).default("-"),
  displayInPublicTooltip: z.boolean().default(false),
  venueIds: z.array(z.number().int().positive()).max(500).default([]),
});

const venueConstraintItemSchema = z.object({
  id: z.number().int().positive().optional(),
  categoryId: z.number().int().positive(),
  subjectType: z.enum(["team", "adjudicator", "institution"]),
  subjectId: z.number().int().positive(),
  priority: z.number().int().min(0).max(10_000).default(1),
});

const institutionsSchema = z.object({
  items: z.array(institutionItemSchema).min(1, "Add at least one institution.").max(50),
});
const teamsSchema = z.object({ items: z.array(teamItemSchema).min(1).max(60) });
const adjudicatorsSchema = z.object({ items: z.array(adjudicatorItemSchema).min(1).max(60) });
const venuesSchema = z.object({ items: z.array(venueItemSchema).min(1).max(100) });
const venueCategoriesSchema = z.object({ items: z.array(venueCategoryItemSchema).min(1).max(100) });
const venueConstraintsSchema = z.object({ items: z.array(venueConstraintItemSchema).min(1).max(200) });

function entityId(raw: string): number {
  const id = Number.parseInt(raw, 10);
  if (!Number.isInteger(id) || id < 1) throw badRequest("Choose an item to change.");
  return id;
}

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
      return c.json(await readMotions(instance));
    } catch (err) {
      operationError(err);
    }
  });

  app.post("/api/instances/:id/motions", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.content");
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
    await requireActiveSubscription(user, "tournament.content");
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
    await requireActiveSubscription(user, "tournament.content");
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
    await requireActiveSubscription(user, "tournament.content");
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
    await requireActiveSubscription(user, "tournament.content");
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
    await requireActiveSubscription(user, "tournament.content");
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
      return c.json(await readParticipants(instance));
    } catch (err) {
      operationError(err);
    }
  });

  // ---- Visual setup: every write goes through the instance itself ---------

  app.post("/api/instances/:id/institutions", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.content");
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    const body = parseBody(institutionsSchema, await c.req.json().catch(() => ({})));
    try {
      return c.json(await saveInstitutions(instance, body.items));
    } catch (err) {
      operationError(err);
    }
  });

  app.delete("/api/instances/:id/institutions/:entityId", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.content");
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    try {
      return c.json(await deleteInstitution(instance, entityId(c.req.param("entityId"))));
    } catch (err) {
      operationError(err);
    }
  });

  app.post("/api/instances/:id/teams", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.content");
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    const body = parseBody(teamsSchema, await c.req.json().catch(() => ({})));
    try {
      return c.json(await saveTeams(instance, body.items));
    } catch (err) {
      operationError(err);
    }
  });

  app.delete("/api/instances/:id/teams/:entityId", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.content");
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    try {
      return c.json(await deleteTeam(instance, entityId(c.req.param("entityId"))));
    } catch (err) {
      operationError(err);
    }
  });

  app.post("/api/instances/:id/adjudicators", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.content");
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    const body = parseBody(adjudicatorsSchema, await c.req.json().catch(() => ({})));
    try {
      return c.json(await saveAdjudicators(instance, body.items));
    } catch (err) {
      operationError(err);
    }
  });

  app.delete("/api/instances/:id/adjudicators/:entityId", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.content");
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    try {
      return c.json(await deleteAdjudicator(instance, entityId(c.req.param("entityId"))));
    } catch (err) {
      operationError(err);
    }
  });

  app.post("/api/instances/:id/adjudicators/:entityId/conflicts", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.content");
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    const body = parseBody(conflictsSchema, await c.req.json().catch(() => ({})));
    try {
      return c.json(await setAdjudicatorConflicts(instance, entityId(c.req.param("entityId")), body));
    } catch (err) {
      operationError(err);
    }
  });

  app.post("/api/instances/:id/venues", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.content");
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    const body = parseBody(venuesSchema, await c.req.json().catch(() => ({})));
    try {
      return c.json(await saveVenues(instance, body.items));
    } catch (err) {
      operationError(err);
    }
  });

  app.delete("/api/instances/:id/venues/:entityId", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.content");
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    try {
      return c.json(await deleteVenue(instance, entityId(c.req.param("entityId"))));
    } catch (err) {
      operationError(err);
    }
  });

  app.post("/api/instances/:id/venue-categories", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.content");
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    const body = parseBody(venueCategoriesSchema, await c.req.json().catch(() => ({})));
    try {
      return c.json(await saveVenueCategories(instance, body.items));
    } catch (err) {
      operationError(err);
    }
  });

  app.delete("/api/instances/:id/venue-categories/:entityId", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.content");
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    try {
      return c.json(await deleteVenueCategory(instance, entityId(c.req.param("entityId"))));
    } catch (err) {
      operationError(err);
    }
  });

  app.post("/api/instances/:id/venue-constraints", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.content");
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    const body = parseBody(venueConstraintsSchema, await c.req.json().catch(() => ({})));
    try {
      return c.json(await saveVenueConstraints(instance, body.items));
    } catch (err) {
      operationError(err);
    }
  });

  app.delete("/api/instances/:id/venue-constraints/:entityId", async (c) => {
    const user = currentUser(c);
    await requireActiveSubscription(user, "tournament.content");
    const instance = await ownedInstance(c, user.id, user.role === "admin");
    try {
      return c.json(await deleteVenueConstraint(instance, entityId(c.req.param("entityId"))));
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
