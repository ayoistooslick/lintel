import { beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import path from "node:path";

/**
 * Release end-to-end tournament lifecycle through the real HTTP routes and
 * PostgreSQL application database. The Tabbycat subprocess boundary is the
 * only thing replaced here: a stateful in-process Tabbycat engine records the
 * validated operations so the HTTP contract, authorization, persistence and
 * state transitions are exercised without needing a built Django environment.
 * The real Tabbycat + PostgreSQL lifecycle is covered by
 * tests/integration/deploy.test.ts on a host with the Tabbycat toolchain.
 */

interface FakeState {
  institutions: { id: number; name: string; code: string; teamCount: number; adjudicatorCount: number }[];
  teams: {
    id: number;
    reference: string;
    shortReference: string;
    shortName: string;
    institutionId: number | null;
    useInstitutionPrefix: boolean;
    seed: number | null;
    debateCount: number;
    speakers: { id: number; name: string; email: string }[];
  }[];
  adjudicators: {
    id: number;
    name: string;
    email: string;
    institutionId: number | null;
    baseScore: number;
    trainee: boolean;
    independent: boolean;
    adjCore: boolean;
    debateCount: number;
    institutionConflictIds: number[];
    teamConflictIds: number[];
    adjudicatorConflictIds: number[];
  }[];
  venues: { id: number; name: string; priority: number; url: string; categoryIds: number[] }[];
  venueCategories: any[];
  venueConstraints: any[];
  rounds: any[];
  motions: any[];
  nextId: number;
}

const states = new Map<string, FakeState>();

function stateFor(instance: { slug: string }): FakeState {
  let state = states.get(instance.slug);
  if (!state) {
    state = {
      institutions: [],
      teams: [],
      adjudicators: [],
      venues: [],
      venueCategories: [],
      venueConstraints: [],
      rounds: [],
      motions: [],
      nextId: 1,
    };
    states.set(instance.slug, state);
  }
  return state;
}

function participants(state: FakeState) {
  const speakers = state.teams.reduce((count, team) => count + team.speakers.length, 0);
  return {
    counts: {
      institutions: state.institutions.length,
      teams: state.teams.length,
      speakers,
      adjudicators: state.adjudicators.length,
      venues: state.venues.length,
      venueCategories: state.venueCategories.length,
      venueConstraints: state.venueConstraints.length,
    },
    substantiveSpeakers: speakers,
    adjudicatorRange: { min: 1, max: 1 },
    institutions: state.institutions,
    teams: state.teams,
    adjudicators: state.adjudicators,
    venues: state.venues,
    venueCategories: state.venueCategories,
    venueConstraints: state.venueConstraints,
  };
}

function roundOut(round: any) {
  const drawStatus = round.drawStatus ?? "none";
  return { ...round, drawStatus };
}

class TournamentOperationError extends Error {
  constructor(message: string, readonly detail?: string) {
    super(message);
  }
}

const fakeOperations = {
  TournamentOperationError,
  async readTournamentOverview(instance: any) {
    const state = stateFor(instance);
    const speakers = state.teams.reduce((count, team) => count + team.speakers.length, 0);
    const confirmedBallots = state.rounds.some((round) => round.drawStatus === "released") ? 2 : 0;
    return {
      tournament: { name: instance.name, slug: instance.slug, shortName: instance.name, active: true },
      counts: {
        institutions: state.institutions.length,
        teams: state.teams.length,
        speakers,
        adjudicators: state.adjudicators.length,
        venues: state.venues.length,
        rounds: state.rounds.length,
        motions: state.motions.length,
        debates: state.rounds.reduce((count, round) => count + (round.debateCount ?? 0), 0),
        ballots: confirmedBallots,
        confirmedBallots,
      },
      rounds: state.rounds.map(roundOut),
      publicMotionsEnabled: true,
      motionsEnabled: true,
      publicPages: [],
    };
  },
  async readMotions(instance: any) {
    const state = stateFor(instance);
    return { motions: state.motions, rounds: state.rounds.map(roundOut), publicPages: [] };
  },
  async saveMotion(instance: any, input: any) {
    const state = stateFor(instance);
    const id = input.motionId ?? state.nextId++;
    const motion = {
      id,
      reference: input.reference,
      text: input.text,
      infoSlide: input.infoSlide,
      rounds: (input.roundIds ?? []).map((roundId: number) => {
        const round = state.rounds.find((item) => item.id === roundId);
        return { id: roundId, seq: round?.seq ?? 1, name: round?.name ?? "Round", abbreviation: round?.abbreviation ?? "R1", position: 1 };
      }),
    };
    state.motions = [...state.motions.filter((item) => item.id !== id), motion];
    return { motion, motions: state.motions, rounds: state.rounds.map(roundOut) };
  },
  async deleteMotion(instance: any, motionId: number) {
    const state = stateFor(instance);
    const found = state.motions.find((item) => item.id === motionId);
    state.motions = state.motions.filter((item) => item.id !== motionId);
    return { deleted: found?.reference ?? "", motions: state.motions, rounds: state.rounds.map(roundOut) };
  },
  async releaseMotions(instance: any, roundId: number, mode: string) {
    const state = stateFor(instance);
    const round = state.rounds.find((item) => item.id === roundId);
    if (!round) throw new TournamentOperationError("Round not found");
    round.motionsReleased = mode === "motions" ? "motions" : mode === "info" ? "info" : "none";
    return { round: roundOut(round), rounds: state.rounds.map(roundOut) };
  },
  async saveRound(instance: any, input: any) {
    const state = stateFor(instance);
    const id = input.roundId ?? state.nextId++;
    const round = {
      id,
      seq: input.seq,
      name: input.name,
      abbreviation: input.abbreviation,
      stage: input.stage,
      drawType: input.drawType,
      drawStatus: "none",
      motionsReleased: "none",
      debateCount: 0,
      availableTeams: 0,
      availableAdjudicators: 0,
      availableVenues: 0,
      startsAt: null,
    };
    state.rounds = [...state.rounds.filter((item) => item.id !== id), round].sort((a, b) => a.seq - b.seq);
    return { round: roundOut(round), rounds: state.rounds.map(roundOut) };
  },
  async setRoundAvailability(instance: any, roundId: number, mode: string) {
    const state = stateFor(instance);
    const round = state.rounds.find((item) => item.id === roundId);
    if (!round) throw new TournamentOperationError("Round not found");
    if (mode === "clear") {
      round.availableTeams = 0;
      round.availableAdjudicators = 0;
      round.availableVenues = 0;
      return { cleared: 1, round: roundOut(round) };
    }
    round.availableTeams = state.teams.length;
    round.availableAdjudicators = state.adjudicators.length;
    round.availableVenues = state.venues.length;
    return { created: round.availableTeams + round.availableAdjudicators + round.availableVenues, round: roundOut(round) };
  },
  async createDraw(instance: any, roundId: number) {
    const state = stateFor(instance);
    const round = state.rounds.find((item) => item.id === roundId);
    if (!round) throw new TournamentOperationError("Round not found");
    if (state.teams.length < 2 || state.adjudicators.length < 1 || state.venues.length < 1) {
      throw new TournamentOperationError("A draw needs at least two teams, one adjudicator and one room.");
    }
    round.drawStatus = "draft";
    round.debateCount = Math.floor(state.teams.length / 2);
    return { round: roundOut(round), debates: round.debateCount, teamsInDraw: state.teams.length };
  },
  async publishDraw(instance: any, roundId: number) {
    const state = stateFor(instance);
    const round = state.rounds.find((item) => item.id === roundId);
    if (!round || round.drawStatus === "none") throw new TournamentOperationError("Create a draft draw first.");
    round.drawStatus = "released";
    return { round: roundOut(round) };
  },
  async readParticipants(instance: any) {
    return { participants: participants(stateFor(instance)) };
  },
  async saveInstitutions(instance: any, items: any[]) {
    const state = stateFor(instance);
    for (const item of items) {
      const id = item.id ?? state.nextId++;
      state.institutions = [
        ...state.institutions.filter((existing) => existing.id !== id),
        { id, name: item.name, code: item.code, teamCount: 0, adjudicatorCount: 0 },
      ];
    }
    return { participants: participants(state) };
  },
  async deleteInstitution(instance: any, id: number) {
    const state = stateFor(instance);
    state.institutions = state.institutions.filter((item) => item.id !== id);
    return { participants: participants(state) };
  },
  async saveTeams(instance: any, items: any[]) {
    const state = stateFor(instance);
    for (const item of items) {
      const id = item.id ?? state.nextId++;
      state.teams = [
        ...state.teams.filter((team) => team.id !== id),
        {
          id,
          reference: item.reference,
          shortReference: item.reference.slice(0, 8),
          shortName: item.reference.slice(0, 8),
          institutionId: item.institutionId ?? null,
          useInstitutionPrefix: Boolean(item.useInstitutionPrefix),
          seed: item.seed ?? null,
          debateCount: 0,
          speakers: (item.speakers ?? []).map((speaker: any) => ({
            id: speaker.id ?? state.nextId++,
            name: speaker.name,
            email: speaker.email ?? "",
          })),
        },
      ];
    }
    return { participants: participants(state) };
  },
  async deleteTeam(instance: any, id: number) {
    const state = stateFor(instance);
    state.teams = state.teams.filter((team) => team.id !== id);
    return { participants: participants(state) };
  },
  async saveAdjudicators(instance: any, items: any[]) {
    const state = stateFor(instance);
    for (const item of items) {
      const id = item.id ?? state.nextId++;
      state.adjudicators = [
        ...state.adjudicators.filter((adj: any) => adj.id !== id),
        {
          id,
          name: item.name,
          email: item.email ?? "",
          institutionId: item.institutionId ?? null,
          baseScore: item.baseScore ?? 80,
          trainee: Boolean(item.trainee),
          independent: Boolean(item.independent),
          adjCore: Boolean(item.adjCore),
          debateCount: 0,
          institutionConflictIds: [],
          teamConflictIds: [],
          adjudicatorConflictIds: [],
        },
      ];
    }
    return { participants: participants(state) };
  },
  async deleteAdjudicator(instance: any, id: number) {
    const state = stateFor(instance);
    state.adjudicators = state.adjudicators.filter((adj) => adj.id !== id);
    return { participants: participants(state) };
  },
  async setAdjudicatorConflicts(instance: any, id: number, conflicts: any) {
    const state = stateFor(instance);
    const adj = state.adjudicators.find((item) => item.id === id);
    if (!adj) throw new TournamentOperationError("Adjudicator not found");
    adj.institutionConflictIds = conflicts.institutionIds ?? [];
    adj.teamConflictIds = conflicts.teamIds ?? [];
    adj.adjudicatorConflictIds = conflicts.adjudicatorIds ?? [];
    return { participants: participants(state) };
  },
  async saveVenues(instance: any, items: any[]) {
    const state = stateFor(instance);
    for (const item of items) {
      const id = item.id ?? state.nextId++;
      state.venues = [
        ...state.venues.filter((venue) => venue.id !== id),
        { id, name: item.name, priority: item.priority ?? 100, url: item.url ?? "", categoryIds: [] },
      ];
    }
    return { participants: participants(state) };
  },
  async deleteVenue(instance: any, id: number) {
    const state = stateFor(instance);
    state.venues = state.venues.filter((venue) => venue.id !== id);
    return { participants: participants(state) };
  },
  async saveVenueCategories(instance: any, items: any[]) {
    const state = stateFor(instance);
    state.venueCategories = items;
    return { participants: participants(state) };
  },
  async deleteVenueCategory(instance: any, id: number) {
    const state = stateFor(instance);
    state.venueCategories = state.venueCategories.filter((item) => item.id !== id);
    return { participants: participants(state) };
  },
  async saveVenueConstraints(instance: any, items: any[]) {
    const state = stateFor(instance);
    state.venueConstraints = items;
    return { participants: participants(state) };
  },
  async deleteVenueConstraint(instance: any, id: number) {
    const state = stateFor(instance);
    state.venueConstraints = state.venueConstraints.filter((item) => item.id !== id);
    return { participants: participants(state) };
  },
  async addVenue(instance: any, name: string, priority = 10) {
    const state = stateFor(instance);
    const existing = state.venues.find((venue) => venue.name.toLowerCase() === name.toLowerCase());
    if (existing) return { existing: true, venue: { id: existing.id, name: existing.name } };
    const id = state.nextId++;
    state.venues.push({ id, name, priority, url: "", categoryIds: [] });
    return { existing: false, venue: { id, name } };
  },
  async readStandings(instance: any) {
    const state = stateFor(instance);
    const released = state.rounds.some((round) => round.drawStatus === "released");
    return {
      standings: released
        ? [
            { team: "Team A", institution: "Alpha University", points: 3, wins: 1, debates: 1 },
            { team: "Team B", institution: "Beta University", points: 0, wins: 0, debates: 1 },
          ]
        : [],
      basedOn: "confirmed ballots only",
    };
  },
  async checkPublicPages() {
    return [];
  },
};

let helpers: typeof import("../server/helpers");
let service: typeof import("../../src/server/instances/service");
let configMod: typeof import("../../src/server/config");
let dbMod: typeof import("../../src/server/db");

beforeAll(async () => {
  mock.module(path.resolve(import.meta.dir, "../../src/server/tabbycat/operations.ts"), () => fakeOperations);
  helpers = await import("../server/helpers");
  service = await import("../../src/server/instances/service");
  configMod = await import("../../src/server/config");
  dbMod = await import("../../src/server/db");
});

beforeEach(async () => {
  states.clear();
  await helpers.freshDb();
});

async function ownerWithRunningInstance(slug: string, opts: { status?: string; expiresAt?: number | null } = {}) {
  const app = helpers.makeApp();
  const user = await helpers.createUser(app, { email: `${slug}@release.test` });
  await helpers.activateSubscription(user, "NGN");
  const instance = await service.createInstanceRow({
    userId: user.id,
    name: `Lifecycle ${slug}`.slice(0, 25),
    slug,
    version: configMod.config.defaultTabbycatVersion,
    rounds: 3,
    dir: path.join(configMod.config.instancesDir, slug),
  });
  await dbMod.getDb().run(
    "UPDATE instances SET status = ?, pid = 4242, health_status = 'healthy', expires_at = ? WHERE id = ?",
    opts.status ?? "running",
    opts.expiresAt ?? null,
    instance.id,
  );
  return { app, user, instance };
}

describe("release e2e: tournament operations and permissions", () => {
  test("create tournament, import participants, configure rooms, create rounds/motions, draw, publish and standings", async () => {
    const { app, user, instance } = await ownerWithRunningInstance("e2e-cup");

    const createResponse = await helpers.api(app, "POST", "/api/instances", {
      user,
      body: { name: "Created Through API", slug: "api-created-cup", rounds: 3 },
    });
    // With a reachable tournament PostgreSQL cluster this returns 201. In a
    // unit-test host without PostgreSQL client tools it records the request and
    // returns 422 with the explicit hosting dependency message.
    expect([201, 422]).toContain(createResponse.status);
    const createBody = (await createResponse.json()) as {
      instance?: { slug: string };
      note?: string;
    };
    if (createResponse.status === 201) {
      expect(createBody.instance?.slug).toBe("api-created-cup");
    } else {
      expect(createBody.note).toContain("PostgreSQL");
    }

    const institutions = await helpers.api(app, "POST", `/api/instances/${instance.id}/institutions`, {
      user,
      body: {
        items: [
          { name: "Alpha University", code: "ALPHA" },
          { name: "Beta University", code: "BETA" },
        ],
      },
    });
    expect(institutions.status).toBe(200);
    const instBody = (await institutions.json()) as { participants: { institutions: { id: number }[] } };
    expect(instBody.participants.institutions).toHaveLength(2);
    const [alphaId, betaId] = instBody.participants.institutions.map((item) => item.id);

    const teams = await helpers.api(app, "POST", `/api/instances/${instance.id}/teams`, {
      user,
      body: {
        items: [
          { reference: "Alpha One", institutionId: alphaId, speakers: [{ name: "A Speaker", email: "a@example.test" }] },
          { reference: "Beta One", institutionId: betaId, speakers: [{ name: "B Speaker" }] },
        ],
      },
    });
    expect(teams.status).toBe(200);
    expect(((await teams.json()) as any).participants.counts).toMatchObject({ teams: 2, speakers: 2 });

    const adjudicators = await helpers.api(app, "POST", `/api/instances/${instance.id}/adjudicators`, {
      user,
      body: { items: [{ name: "Chief Adjudicator", institutionId: alphaId, adjCore: true }] },
    });
    expect(adjudicators.status).toBe(200);
    expect(((await adjudicators.json()) as any).participants.counts.adjudicators).toBe(1);

    const venues = await helpers.api(app, "POST", `/api/instances/${instance.id}/venues`, {
      user,
      body: { items: [{ name: "Room 101", priority: 10 }, { name: "Room 102", priority: 20 }] },
    });
    expect(venues.status).toBe(200);
    expect(((await venues.json()) as any).participants.counts.venues).toBe(2);

    const round = await helpers.api(app, "POST", `/api/instances/${instance.id}/rounds`, {
      user,
      body: { name: "Round 1", abbreviation: "R1", seq: 1, stage: "preliminary", drawType: "power_paired" },
    });
    expect(round.status).toBe(200);
    const roundId = ((await round.json()) as any).round.id as number;

    const availability = await helpers.api(app, "POST", `/api/instances/${instance.id}/rounds/availability`, {
      user,
      body: { roundId, mode: "all" },
    });
    expect(availability.status).toBe(200);
    expect(((await availability.json()) as any).round).toMatchObject({
      availableTeams: 2,
      availableAdjudicators: 1,
      availableVenues: 2,
    });

    const motion = await helpers.api(app, "POST", `/api/instances/${instance.id}/motions`, {
      user,
      body: { reference: "THW ban X", text: "This House would ban X.", roundIds: [roundId] },
    });
    expect(motion.status).toBe(200);
    expect(((await motion.json()) as any).motion).toMatchObject({ reference: "THW ban X" });

    const release = await helpers.api(app, "POST", `/api/instances/${instance.id}/motions/release`, {
      user,
      body: { roundId, mode: "motions" },
    });
    expect(release.status).toBe(200);
    expect(((await release.json()) as any).round.motionsReleased).toBe("motions");

    const draft = await helpers.api(app, "POST", `/api/instances/${instance.id}/draw`, {
      user,
      body: { roundId, action: "create" },
    });
    expect(draft.status).toBe(200);
    expect(((await draft.json()) as any).round.drawStatus).toBe("draft");

    const publish = await helpers.api(app, "POST", `/api/instances/${instance.id}/draw`, {
      user,
      body: { roundId, action: "publish" },
    });
    expect(publish.status).toBe(200);
    expect(((await publish.json()) as any).round.drawStatus).toBe("released");

    const overview = await helpers.api(app, "GET", `/api/instances/${instance.id}/tournament`, { user });
    expect(overview.status).toBe(200);
    expect(((await overview.json()) as any).overview.counts).toMatchObject({
      institutions: 2,
      teams: 2,
      speakers: 2,
      adjudicators: 1,
      venues: 2,
      rounds: 1,
      motions: 1,
      debates: 1,
      confirmedBallots: 2,
    });

    const standings = await helpers.api(app, "GET", `/api/instances/${instance.id}/standings`, { user });
    expect(standings.status).toBe(200);
    const standingBody = (await standings.json()) as any;
    expect(standingBody.standings[0]).toMatchObject({ team: "Team A", points: 3, wins: 1 });
    expect(standingBody.basedOn).toContain("confirmed ballots");

    // Another account cannot read, write or publish this tournament.
    const intruder = await helpers.createUser(app, { email: "intruder@release.test" });
    for (const [method, url] of [
      ["GET", `/api/instances/${instance.id}/tournament`],
      ["POST", `/api/instances/${instance.id}/draw`],
      ["DELETE", `/api/instances/${instance.id}/venues/${instBody.participants.institutions[0]!.id}`],
    ] as const) {
      const denied = await helpers.api(app, method, url, {
        user: intruder,
        body: method === "POST" ? { roundId, action: "publish" } : undefined,
      });
      expect(denied.status).toBe(403);
    }
  });

  test("stopped, failed, deploying and expired tournaments report the right behaviour", async () => {
    const app = helpers.makeApp();
    const user = await helpers.createUser(app, { email: "statuses@release.test" });
    await helpers.activateSubscription(user, "NGN");
    const make = async (slug: string, status: string, expiresAt: number | null = null) => {
      const row = await service.createInstanceRow({
        userId: user.id,
        name: `Status ${slug}`.slice(0, 25),
        slug,
        version: configMod.config.defaultTabbycatVersion,
        rounds: 3,
        dir: path.join(configMod.config.instancesDir, slug),
      });
      await dbMod.getDb().run(
        "UPDATE instances SET status = ?, expires_at = ? WHERE id = ?",
        status,
        expiresAt,
        row.id,
      );
      return row.id;
    };

    const stopped = await make("status-stopped", "stopped");
    expect((await helpers.api(app, "GET", `/api/instances/${stopped}/tournament`, { user })).status).toBe(200);

    const failed = await make("status-failed", "failed");
    expect((await helpers.api(app, "GET", `/api/instances/${failed}/tournament`, { user })).status).toBe(200);

    const deploying = await make("status-deploying", "deploying");
    const blocked = await helpers.api(app, "GET", `/api/instances/${deploying}/tournament`, { user });
    expect(blocked.status).toBe(400);
    expect(((await blocked.json()) as any).error.message).toContain("deploying");

    const expired = await make("status-expired", "running", Date.now() - 60_000);
    expect((await helpers.api(app, "GET", `/api/instances/${expired}/tournament`, { user })).status).toBe(200);
    const write = await helpers.api(app, "POST", `/api/instances/${expired}/rounds`, {
      user,
      body: { name: "Round 1", abbreviation: "R1", seq: 1, stage: "preliminary", drawType: "power_paired" },
    });
    expect(write.status).toBe(403);
    expect(((await write.json()) as any).error.message).toContain("expired");
  });
});
