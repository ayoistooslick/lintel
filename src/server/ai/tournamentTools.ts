/**
 * Assistant tools for the tournament itself: rounds, motions, draws and results.
 *
 * These are thin, validated wrappers around `tabbycat/operations.ts`, which does
 * every write inside the instance and reads it back before reporting. The model
 * never receives database access: it chooses an operation and supplies validated
 * arguments, and ownership is resolved from the signed-in account, never from
 * the model's text.
 */
import { getDb } from "../db";
import { getInstance, type InstanceRow } from "../instances/service";
import {
  TournamentOperationError,
  addVenue,
  checkPublicPages,
  createDraw,
  deleteMotion,
  publishDraw,
  readParticipants,
  readMotions,
  readStandings,
  readTournamentOverview,
  releaseMotions,
  saveMotion,
  saveRound,
  setRoundAvailability,
  type RoundInfo,
} from "../tabbycat/operations";
import { ToolError, type ToolSpec } from "./tools";

function ownedOrReject(instance: InstanceRow | null, userId: string): InstanceRow {
  if (!instance) throw new ToolError("That tournament does not exist. Use find_tournaments to see your tournaments.");
  if (instance.user_id !== userId) {
    throw new ToolError("That tournament is not one of yours. Use find_tournaments to see your own tournaments.");
  }
  return instance;
}

/** Resolve by id, slug or exact (then partial) name, exactly like the other tools. */
async function resolve(userId: string, raw: unknown): Promise<InstanceRow> {
  const value = String(raw ?? "").trim();
  if (value === "") {
    throw new ToolError("Tell me which tournament you mean, or call find_tournaments first.");
  }
  const byId = await getInstance(value);
  if (byId) return ownedOrReject(byId, userId);
  const mine = await getDb().all<InstanceRow>(
    "SELECT * FROM instances WHERE user_id = ? AND deleted_at IS NULL",
    userId,
  );
  const needle = value.toLowerCase();
  const exact = mine.filter((i) => i.slug.toLowerCase() === needle || i.name.toLowerCase() === needle);
  const matches = exact.length > 0 ? exact : mine.filter((i) => i.name.toLowerCase().includes(needle));
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new ToolError(
      `More than one tournament matches "${value}": ${matches.map((i) => `"${i.name}" (id ${i.id})`).join(", ")}. Ask which one is meant.`,
    );
  }
  throw new ToolError(`You have no tournament called "${value}". Use find_tournaments.`);
}

function ready(instance: InstanceRow): InstanceRow {
  if (!["running", "stopped", "failed", "error"].includes(instance.status)) {
    throw new ToolError(
      `${instance.name} is ${instance.status}. Wait for that to finish; rounds and motions can be managed once it has been created.`,
    );
  }
  return instance;
}

function wrap(err: unknown): never {
  if (err instanceof TournamentOperationError) throw new ToolError(err.message);
  throw err;
}

function describeRound(round: RoundInfo): string {
  const status =
    round.drawStatus === "none"
      ? "no draw yet"
      : round.drawStatus === "draft"
        ? "draft draw"
        : round.drawStatus === "released"
          ? "draw published"
          : `draw ${round.drawStatus}`;
  const motions =
    round.motionsReleased === "motions"
      ? "motions public"
      : round.motionsReleased === "info"
        ? "info slides public"
        : "motions not public";
  return `Round ${round.seq}: ${round.name} (${round.abbreviation}) — ${status}; ${round.debateCount} debate(s); ${round.availableTeams} team(s) available; ${motions}`;
}

function findRound(rounds: RoundInfo[], raw: unknown): RoundInfo {
  const number = Number(raw);
  const round = rounds.find((item) => item.seq === number);
  if (!round) {
    throw new ToolError(
      `There is no round ${raw}. The rounds are: ${rounds.map((r) => `${r.seq} (${r.name})`).join(", ") || "none yet"}.`,
    );
  }
  return round;
}

function requireConfirm(value: unknown, what: string): void {
  if (value !== true) {
    throw new ToolError(
      `Before ${what}, ask the person to confirm in their own words. Only call this tool again with confirm: true after they say yes.`,
    );
  }
}

async function overview(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = ready(await resolve(userId, args.instanceId ?? args.tournament));
  try {
    const report = await readTournamentOverview(instance);
    const { counts } = report;
    const missing: string[] = [];
    if (counts.teams < 2) missing.push("at least 2 teams");
    if (counts.adjudicators < 1) missing.push("at least 1 adjudicator");
    if (counts.venues < 1) missing.push("at least 1 venue");
    if (counts.rounds < 1) missing.push("at least 1 round");
    const badPages = report.publicPages.filter((page) => page.status >= 500);
    const lines = [
      `${report.tournament.name} — /t/${report.tournament.slug}/`,
      `Teams ${counts.teams} · Speakers ${counts.speakers} · Adjudicators ${counts.adjudicators} · Venues ${counts.venues} · Institutions ${counts.institutions}`,
      `Rounds ${counts.rounds} · Motions ${counts.motions} · Debates ${counts.debates} · Ballots ${counts.ballots} (${counts.confirmedBallots} confirmed)`,
      "",
      ...(report.rounds.length > 0 ? report.rounds.map(describeRound) : ["No rounds yet."]),
      "",
      missing.length > 0
        ? `Before a draw can run, this tournament still needs ${missing.join(", ")}.`
        : "The basics a draw needs are present (teams, adjudicators, venues, rounds).",
      counts.rounds > 0
        ? `Next: mark a round available, then generate its draw. Check that round's available teams above.`
        : "Next: create the rounds for this tournament.",
      report.publicMotionsEnabled
        ? "Public motions page: on."
        : "Public motions page: off. Turn it on in Tabbycat's public settings before publishing motions, or the page stays hidden.",
      ...badPages.map(
        (page) => `Public page problem — ${page.label} (${page.path}) returned HTTP ${page.status}: ${page.error ?? "no detail"}.`,
      ),
    ];
    return { text: lines.join("\n") };
  } catch (err) {
    wrap(err);
  }
}

async function roundsTool(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = ready(await resolve(userId, args.instanceId ?? args.tournament));
  try {
    const report = await readTournamentOverview(instance);
    if (report.rounds.length === 0) return { text: `${instance.name} has no rounds yet.` };
    return { text: report.rounds.map(describeRound).join("\n") };
  } catch (err) {
    wrap(err);
  }
}

async function createRound(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = ready(await resolve(userId, args.instanceId ?? args.tournament));
  const name = String(args.name ?? "").trim();
  const abbreviation = String(args.abbreviation ?? "").trim();
  const seq = Number(args.seq);
  const stage = args.stage === "elimination" ? "elimination" : "preliminary";
  const drawType = String(args.drawType ?? (stage === "elimination" ? "elimination" : "power_paired"));
  if (!Number.isInteger(seq) || seq < 1) throw new ToolError("Give the round a sequence number of 1 or more.");
  try {
    const result = await saveRound(instance, {
      roundId: args.roundId === undefined ? undefined : Number(args.roundId),
      name,
      abbreviation,
      seq,
      stage,
      drawType,
    });
    return {
      text: `Saved: ${describeRound(result.round)}. All rounds now: ${result.rounds.map((r) => r.seq).join(", ")}.`,
    };
  } catch (err) {
    wrap(err);
  }
}

async function motionsTool(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = ready(await resolve(userId, args.instanceId ?? args.tournament));
  try {
    const listed = await readMotions(instance);
    if (listed.motions.length === 0) {
      return { text: `${instance.name} has no motions yet. You can add one with its text, reference and info slide.` };
    }
    return {
      text: listed.motions
        .map((motion) => {
          const where =
            motion.rounds.length > 0
              ? motion.rounds.map((round) => `round ${round.seq}`).join(", ")
              : "no round";
          const slide = motion.infoSlide.trim() === "" ? "no info slide" : "has an info slide";
          return `id ${motion.id}: ${motion.reference} — "${motion.text}" (${where}; ${slide})`;
        })
        .join("\n"),
    };
  } catch (err) {
    wrap(err);
  }
}

async function saveMotionTool(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = ready(await resolve(userId, args.instanceId ?? args.tournament));
  const reference = String(args.reference ?? "").trim();
  const text = String(args.text ?? "").trim();
  const infoSlide = String(args.infoSlide ?? "").trim();
  const roundNumbers = Array.isArray(args.roundNumbers) ? args.roundNumbers.map(Number) : [];
  try {
    const current = await readTournamentOverview(instance);
    const roundIds = roundNumbers.map((number) => findRound(current.rounds, number).id);
    const result = await saveMotion(instance, {
      motionId: args.motionId === undefined ? undefined : Number(args.motionId),
      reference,
      text,
      infoSlide,
      roundIds,
    });
    const where =
      result.motion.rounds.length > 0
        ? result.motion.rounds.map((round) => `round ${round.seq}`).join(", ")
        : "no round yet";
    return {
      text: `Saved and read back: motion "${result.motion.reference}" (id ${result.motion.id}) on ${where}. It is not public until you release it for that round.`,
    };
  } catch (err) {
    wrap(err);
  }
}

async function deleteMotionTool(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = ready(await resolve(userId, args.instanceId ?? args.tournament));
  requireConfirm(args.confirm, "deleting a motion");
  try {
    const result = await deleteMotion(instance, Number(args.motionId));
    return { text: `Deleted the motion "${result.deleted}". It is gone from the tournament.` };
  } catch (err) {
    wrap(err);
  }
}

async function releaseMotionsTool(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = ready(await resolve(userId, args.instanceId ?? args.tournament));
  const mode = args.mode === "info" ? "info" : args.mode === "none" ? "none" : "motions";
  if (mode !== "none") requireConfirm(args.confirm, "publishing motions to the public page");
  try {
    const current = await readTournamentOverview(instance);
    const round = findRound(current.rounds, args.roundNumber);
    const result = await releaseMotions(instance, round.id, mode);
    const state =
      result.round.motionsReleased === "motions"
        ? "Motions are now public"
        : result.round.motionsReleased === "info"
          ? "Info slides are now public, the motions themselves are not"
          : "Motions are no longer public";
    return {
      text: `${state} for ${result.round.name} and read back from the tournament. Public page: /t/${instance.slug}/motions/.`,
    };
  } catch (err) {
    wrap(err);
  }
}

async function availabilityTool(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = ready(await resolve(userId, args.instanceId ?? args.tournament));
  try {
    const current = await readTournamentOverview(instance);
    const round = findRound(current.rounds, args.roundNumber);
    if (round.drawStatus !== "none") {
      throw new ToolError(
        `${round.name} already has a draw. Changing who is available would not change that draw, so nothing was changed.`,
      );
    }
    const result = await setRoundAvailability(instance, round.id, "all");
    return {
      text: `Marked everyone available for ${round.name}: ${result.round.availableTeams} teams, ${result.round.availableAdjudicators} adjudicators, ${result.round.availableVenues} venues.`,
    };
  } catch (err) {
    wrap(err);
  }
}

async function createDrawTool(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = ready(await resolve(userId, args.instanceId ?? args.tournament));
  requireConfirm(args.confirm, "creating a draw for a round");
  try {
    const current = await readTournamentOverview(instance);
    const round = findRound(current.rounds, args.roundNumber);
    const result = await createDraw(instance, round.id);
    return {
      text: `Draw created for ${round.name}: ${result.debates} debate(s), ${result.teamsInDraw} teams. It is a draft, so the public cannot see it yet. Check it, then publish it.`,
    };
  } catch (err) {
    wrap(err);
  }
}

async function publishDrawTool(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = ready(await resolve(userId, args.instanceId ?? args.tournament));
  requireConfirm(args.confirm, "publishing a draw");
  try {
    const current = await readTournamentOverview(instance);
    const round = findRound(current.rounds, args.roundNumber);
    await publishDraw(instance, round.id);
    return {
      text: `The ${round.name} draw is now published and visible at /t/${instance.slug}/draw/.`,
    };
  } catch (err) {
    wrap(err);
  }
}

async function standingsTool(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = ready(await resolve(userId, args.instanceId ?? args.tournament));
  try {
    const result = await readStandings(instance);
    if (result.standings.length === 0) {
      return { text: `${instance.name} has no confirmed results yet, so there are no standings.` };
    }
    return {
      text: `Standings from confirmed ballots only:\n${result.standings
        .slice(0, 20)
        .map((row, index) => `${index + 1}. ${row.team} (${row.institution || "no institution"}) — ${row.points} points, ${row.wins} win(s) from ${row.debates} debate(s)`)
        .join("\n")}`,
    };
  } catch (err) {
    wrap(err);
  }
}

async function participantsTool(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = ready(await resolve(userId, args.instanceId ?? args.tournament));
  try {
    const { participants } = await readParticipants(instance);
    const speakers = participants.teams.flatMap((team) => team.speakers);
    return {
      text: [
        `Teams (${participants.teams.length}): ${participants.teams.map((team) => team.shortReference || team.reference).join(", ") || "none"}`,
        `Speakers (${speakers.length}): ${speakers.map((speaker) => speaker.name).join(", ") || "none"}`,
        `Adjudicators (${participants.adjudicators.length}): ${participants.adjudicators.map((adj) => adj.name).join(", ") || "none"}`,
        `Venues (${participants.venues.length}): ${participants.venues.map((venue) => venue.name).join(", ") || "none"}`,
        `Institutions (${participants.institutions.length}): ${participants.institutions.map((i) => i.name).join(", ") || "none"}`,
      ].join("\n"),
    };
  } catch (err) {
    wrap(err);
  }
}

async function addVenueTool(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = ready(await resolve(userId, args.instanceId ?? args.tournament));
  try {
    const name = String(args.name ?? "").trim();
    const result = await addVenue(instance, name, Number(args.priority ?? 10));
    return {
      text: result.existing
        ? (result.message ?? `A venue called "${name}" already exists. It was not added again.`)
        : `Added the venue "${name}" and read it back from the tournament.`,
    };
  } catch (err) {
    wrap(err);
  }
}

async function publicPagesTool(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = ready(await resolve(userId, args.instanceId ?? args.tournament));
  try {
    const pages = await checkPublicPages(instance);
    return {
      text: pages
        .map(
          (page) =>
            `${page.label} (${page.path}): HTTP ${page.status || "no answer"}${page.error ? ` — ${page.error}` : " — working"}`,
        )
        .join("\n"),
    };
  } catch (err) {
    wrap(err);
  }
}

const instanceIdOnly = (extra: Record<string, unknown> = {}, required: string[] = ["instanceId"]) => ({
  type: "object",
  properties: {
    instanceId: { type: "string", description: "Tournament id from find_tournaments, or its exact name" },
    ...extra,
  },
  required,
});

export const tournamentTools: ToolSpec[] = [
  {
    definition: {
      type: "function",
      function: {
        name: "get_tournament_overview",
        description:
          "Read the tournament's real state: teams, speakers, adjudicators, venues, rounds, motions, debates, ballots, each round's draw and motion status, availability, and whether the public pages answer. Use this before planning any tournament operation, because it shows what is missing.",
        parameters: instanceIdOnly(),
      },
    },
    execute: overview,
  },
  {
    definition: {
      type: "function",
      function: {
        name: "list_rounds",
        description: "List the tournament's rounds with their draw status, motion status and how many teams are available.",
        parameters: instanceIdOnly(),
      },
    },
    execute: roundsTool,
  },
  {
    definition: {
      type: "function",
      function: {
        name: "create_round",
        description:
          "Create a round, or update one when roundId is given. Preliminary rounds use a draw type such as power_paired or random; elimination rounds must use elimination. Values are validated by Tabbycat and read back.",
        parameters: instanceIdOnly(
          {
            roundId: { type: "integer", description: "Set to update an existing round" },
            name: { type: "string", description: "For example Round 1" },
            abbreviation: { type: "string", description: "For example R1" },
            seq: { type: "integer", description: "Position in the tournament, starting at 1" },
            stage: { type: "string", enum: ["preliminary", "elimination"] },
            drawType: {
              type: "string",
              enum: ["power_paired", "random", "manual", "round_robin", "seeded", "elimination"],
            },
          },
          ["instanceId", "name", "abbreviation", "seq"],
        ),
      },
    },
    execute: createRound,
  },
  {
    definition: {
      type: "function",
      function: {
        name: "list_motions",
        description: "List every motion in the tournament with its reference, text, info slide presence and rounds.",
        parameters: instanceIdOnly(),
      },
    },
    execute: motionsTool,
  },
  {
    definition: {
      type: "function",
      function: {
        name: "save_motion",
        description:
          "Add a motion, or update one when motionId is given, including its info slide, and attach it to rounds by their numbers. Duplicate references are refused. Nothing becomes public until release_motions is called.",
        parameters: instanceIdOnly(
          {
            motionId: { type: "integer", description: "Set to edit an existing motion" },
            reference: { type: "string", description: "A short name, for example THW ban social media" },
            text: { type: "string", description: "The full motion text" },
            infoSlide: { type: "string", description: "Info slide text or simple HTML; may be empty" },
            roundNumbers: {
              type: "array",
              items: { type: "integer" },
              description: "Round numbers this motion belongs to, for example [1]",
            },
          },
          ["instanceId", "reference", "text"],
        ),
      },
    },
    execute: saveMotionTool,
  },
  {
    definition: {
      type: "function",
      function: {
        name: "delete_motion",
        description: "Delete a motion. This cannot be undone. Ask the person first, then call again with confirm: true.",
        parameters: instanceIdOnly(
          {
            motionId: { type: "integer" },
            confirm: { type: "boolean", description: "Only true after the person explicitly agrees" },
          },
          ["instanceId", "motionId", "confirm"],
        ),
      },
    },
    execute: deleteMotionTool,
  },
  {
    definition: {
      type: "function",
      function: {
        name: "release_motions",
        description:
          "Publish a round's motions or info slides on the public page, or hide them again. Publishing is public-facing: ask first, then call again with confirm: true.",
        parameters: instanceIdOnly(
          {
            roundNumber: { type: "integer" },
            mode: { type: "string", enum: ["motions", "info", "none"] },
            confirm: { type: "boolean", description: "Only true after the person explicitly agrees" },
          },
          ["instanceId", "roundNumber", "mode"],
        ),
      },
    },
    execute: releaseMotionsTool,
  },
  {
    definition: {
      type: "function",
      function: {
        name: "mark_round_available",
        description:
          "Mark every team, adjudicator and venue in the tournament as available for a round. A draw cannot be generated without this. Refused once the round already has a draw.",
        parameters: instanceIdOnly({ roundNumber: { type: "integer" } }, ["instanceId", "roundNumber"]),
      },
    },
    execute: availabilityTool,
  },
  {
    definition: {
      type: "function",
      function: {
        name: "create_draw",
        description:
          "Generate a real draft draw for a round using Tabbycat's own draw engine, then verify its debates. Requires enough teams, adjudicators and venues, and availability. Ask the person first, then call again with confirm: true.",
        parameters: instanceIdOnly(
          {
            roundNumber: { type: "integer" },
            confirm: { type: "boolean", description: "Only true after the person explicitly agrees" },
          },
          ["instanceId", "roundNumber", "confirm"],
        ),
      },
    },
    execute: createDrawTool,
  },
  {
    definition: {
      type: "function",
      function: {
        name: "publish_draw",
        description:
          "Make a round's draw visible on the public site. This is public-facing and hard to take back: ask first, then call again with confirm: true.",
        parameters: instanceIdOnly(
          {
            roundNumber: { type: "integer" },
            confirm: { type: "boolean", description: "Only true after the person explicitly agrees" },
          },
          ["instanceId", "roundNumber", "confirm"],
        ),
      },
    },
    execute: publishDrawTool,
  },
  {
    definition: {
      type: "function",
      function: {
        name: "list_standings",
        description: "Show team standings calculated from confirmed ballots only.",
        parameters: instanceIdOnly(),
      },
    },
    execute: standingsTool,
  },
  {
    definition: {
      type: "function",
      function: {
        name: "list_participants",
        description: "List the tournament's teams, speakers, adjudicators, venues and institutions.",
        parameters: instanceIdOnly(),
      },
    },
    execute: participantsTool,
  },
  {
    definition: {
      type: "function",
      function: {
        name: "add_venue",
        description: "Add a venue by name. Duplicates are detected and not added twice.",
        parameters: instanceIdOnly(
          { name: { type: "string" }, priority: { type: "integer", description: "1 (first choice) to 100" } },
          ["instanceId", "name"],
        ),
      },
    },
    execute: addVenueTool,
  },
  {
    definition: {
      type: "function",
      function: {
        name: "check_public_pages",
        description:
          "Ask the tournament for its own public pages (welcome, motions and info slides, standings, draw) and report the real HTTP status and error. Use this when someone says a public page is broken.",
        parameters: instanceIdOnly(),
      },
    },
    execute: publicPagesTool,
  },
];
