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
  deleteAdjudicator,
  deleteInstitution,
  deleteMotion,
  deleteTeam,
  deleteVenue,
  publishDraw,
  readParticipants,
  readMotions,
  readStandings,
  readTournamentOverview,
  releaseMotions,
  saveAdjudicators,
  saveInstitutions,
  saveMotion,
  saveRound,
  saveTeams,
  saveVenues,
  setRoundAvailability,
  type ParticipantData,
  type RoundInfo,
} from "../tabbycat/operations";
import { buildTournamentRecommendations } from "./context";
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

function deriveCode(name: string): string {
  const words = name
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9 ]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length > 1) {
    const initials = words.map((word) => word[0]!.toUpperCase()).join("");
    if (initials.length >= 2) return initials.slice(0, 12);
  }
  const single = (words[0] ?? name).toUpperCase().replace(/[^A-Z0-9]/g, "");
  return (single || "INST").slice(0, 12);
}

function resolveInstitutionId(participants: ParticipantData, instance: InstanceRow, rawId: unknown, rawName: unknown): number | null {
  if (rawId !== undefined && rawId !== null && rawId !== "") {
    const id = Number(rawId);
    if (participants.institutions.some((item) => item.id === id)) return id;
    throw new ToolError(`Institution id ${rawId} is not in ${instance.name}. Use list_participants to see this tournament's institutions.`);
  }
  const value = String(rawName ?? "").trim();
  if (value === "") return null;
  const needle = value.toLowerCase();
  const match = participants.institutions.find(
    (item) => item.name.toLowerCase() === needle || item.code.toLowerCase() === needle || String(item.id) === needle,
  );
  if (match) return match.id;
  throw new ToolError(
    `Institution "${value}" is not in ${instance.name}. Add it first with add_institutions, or choose one of: ${participants.institutions.map((item) => item.name).join(", ") || "none yet"}.`,
  );
}

function parseSpeakerList(raw: unknown): { name: string; email?: string }[] {
  if (!Array.isArray(raw)) return [];
  const result: { name: string; email?: string }[] = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      const name = entry.trim();
      if (name) result.push({ name });
    } else if (entry && typeof entry === "object") {
      const item = entry as { name?: unknown; email?: unknown };
      const name = String(item.name ?? "").trim();
      if (name) result.push({ name, ...(item.email ? { email: String(item.email).trim() } : {}) });
    }
  }
  return result;
}

async function institutionsTool(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = ready(await resolve(userId, args.instanceId ?? args.tournament));
  const rawItems = Array.isArray(args.items)
    ? args.items
    : Array.isArray(args.institutions)
      ? (args.institutions as unknown[]).map((value) => (typeof value === "string" ? { name: value } : value))
      : [];
  if (rawItems.length === 0) {
    throw new ToolError("Give at least one institution as { name, code } in an items list. A short code is derived from the name when omitted.");
  }
  try {
    const current = (await readParticipants(instance)).participants;
    const existingByName = new Map(current.institutions.map((item) => [item.name.toLowerCase(), item]));
    const items: { id?: number; name: string; code: string }[] = [];
    const skipped: string[] = [];
    for (const entry of rawItems) {
      const input = typeof entry === "string" ? { name: entry } : ((entry ?? {}) as { id?: unknown; name?: unknown; code?: unknown });
      const name = String(input.name ?? "").trim();
      if (!name) throw new ToolError("Every institution needs a name.");
      const code = String(input.code ?? "").trim() || deriveCode(name);
      const existing = existingByName.get(name.toLowerCase());
      if (existing && input.id === undefined) {
        skipped.push(name);
        continue;
      }
      items.push({
        ...(input.id !== undefined || existing ? { id: input.id !== undefined ? Number(input.id) : existing!.id } : {}),
        name,
        code,
      });
    }
    if (items.length === 0) {
      return { text: `No new institutions were added; already present: ${skipped.join(", ")}. Current total: ${current.counts.institutions}.` };
    }
    const result = await saveInstitutions(instance, items);
    const labels = items.map((item) => `${item.name} (${item.code})`).join(", ");
    return {
      text: `Saved ${items.length} institution(s) and read them back: ${labels}.${skipped.length ? ` Already present and skipped: ${skipped.join(", ")}.` : ""} Current total: ${result.participants.counts.institutions}.`,
    };
  } catch (err) {
    wrap(err);
  }
}

async function teamsTool(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = ready(await resolve(userId, args.instanceId ?? args.tournament));
  const rawItems = Array.isArray(args.items) ? args.items : Array.isArray(args.teams) ? (args.teams as unknown[]) : [];
  if (rawItems.length === 0) {
    throw new ToolError("Give at least one team as { reference, institution, speakers: [\"Name\", ...] } in an items list.");
  }
  try {
    const current = (await readParticipants(instance)).participants;
    const required = current.substantiveSpeakers || 2;
    const items: {
      reference: string;
      institutionId: number | null;
      useInstitutionPrefix: boolean;
      seed?: number | null;
      speakers: { name: string; email?: string }[];
    }[] = [];
    const skipped: string[] = [];
    for (const entry of rawItems) {
      const input = (entry ?? {}) as {
        reference?: unknown;
        name?: unknown;
        institution?: unknown;
        institutionId?: unknown;
        speakers?: unknown;
        useInstitutionPrefix?: unknown;
        seed?: unknown;
      };
      const reference = String(input.reference ?? input.name ?? "").trim();
      if (!reference) throw new ToolError("Every team needs a name (reference).");
      const institutionId = resolveInstitutionId(current, instance, input.institutionId, input.institution);
      const duplicate = current.teams.find(
        (team) => team.reference.toLowerCase() === reference.toLowerCase() && (team.institutionId ?? null) === institutionId,
      );
      if (duplicate) {
        skipped.push(reference);
        continue;
      }
      const speakers = parseSpeakerList(input.speakers);
      if (speakers.length !== required) {
        throw new ToolError(
          `Team "${reference}" needs exactly ${required} speaker name(s), but ${speakers.length} were given. Pass speakers as ["First Last", ...].`,
        );
      }
      items.push({
        reference,
        institutionId,
        useInstitutionPrefix: Boolean(input.useInstitutionPrefix),
        ...(input.seed !== undefined && input.seed !== null && input.seed !== "" ? { seed: Number(input.seed) } : {}),
        speakers,
      });
    }
    if (items.length === 0) {
      return { text: `No new teams were added; already registered: ${skipped.join(", ")}. Current total: ${current.counts.teams} teams.` };
    }
    const result = await saveTeams(instance, items);
    const labels = items.map((item) => `${item.reference} (${item.speakers.map((s) => s.name).join(", ")})`).join("; ");
    return {
      text: `Saved ${items.length} team(s) and their speakers, read back from the tournament: ${labels}.${skipped.length ? ` Already present and skipped: ${skipped.join(", ")}.` : ""} Current total: ${result.participants.counts.teams} teams, ${result.participants.counts.speakers} speakers.`,
    };
  } catch (err) {
    wrap(err);
  }
}

async function adjudicatorsTool(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = ready(await resolve(userId, args.instanceId ?? args.tournament));
  const rawItems = Array.isArray(args.items) ? args.items : Array.isArray(args.adjudicators) ? (args.adjudicators as unknown[]) : [];
  if (rawItems.length === 0) {
    throw new ToolError("Give at least one adjudicator as { name, institution?, email?, baseScore? } in an items list.");
  }
  try {
    const current = (await readParticipants(instance)).participants;
    const existingNames = new Set(current.adjudicators.map((item) => item.name.toLowerCase()));
    const items: {
      name: string;
      institutionId: number | null;
      email?: string;
      baseScore?: number;
      trainee?: boolean;
      independent?: boolean;
      adjCore?: boolean;
    }[] = [];
    const skipped: string[] = [];
    for (const entry of rawItems) {
      const input = typeof entry === "string" ? { name: entry } : ((entry ?? {}) as Record<string, unknown>);
      const name = String(input.name ?? "").trim();
      if (!name) throw new ToolError("Every adjudicator needs a name.");
      if (existingNames.has(name.toLowerCase()) && input.id === undefined) {
        skipped.push(name);
        continue;
      }
      const institutionId = resolveInstitutionId(current, instance, input.institutionId, input.institution);
      items.push({
        name,
        institutionId,
        ...(input.email ? { email: String(input.email).trim() } : {}),
        ...(input.baseScore !== undefined && input.baseScore !== null && input.baseScore !== "" ? { baseScore: Number(input.baseScore) } : {}),
        ...(input.trainee !== undefined ? { trainee: Boolean(input.trainee) } : {}),
        ...(input.independent !== undefined ? { independent: Boolean(input.independent) } : {}),
        ...(input.adjCore !== undefined ? { adjCore: Boolean(input.adjCore) } : {}),
      });
    }
    if (items.length === 0) {
      return { text: `No new adjudicators were added; already present: ${skipped.join(", ")}. Current total: ${current.counts.adjudicators}.` };
    }
    const result = await saveAdjudicators(instance, items);
    return {
      text: `Saved ${items.length} adjudicator(s) and read them back: ${items.map((item) => item.name).join(", ")}.${skipped.length ? ` Already present and skipped: ${skipped.join(", ")}.` : ""} Current total: ${result.participants.counts.adjudicators}.`,
    };
  } catch (err) {
    wrap(err);
  }
}

async function venuesTool(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = ready(await resolve(userId, args.instanceId ?? args.tournament));
  const rawItems = Array.isArray(args.items) ? args.items : Array.isArray(args.venues) ? (args.venues as unknown[]) : [];
  if (rawItems.length === 0) throw new ToolError("Give at least one room as { name, priority? } in an items list.");
  try {
    const current = (await readParticipants(instance)).participants;
    const existing = new Set(current.venues.map((item) => item.name.toLowerCase()));
    const items: { name: string; priority: number; url?: string }[] = [];
    const skipped: string[] = [];
    for (const entry of rawItems) {
      const input = typeof entry === "string" ? { name: entry } : ((entry ?? {}) as Record<string, unknown>);
      const name = String(input.name ?? "").trim();
      if (!name) throw new ToolError("Every room needs a name.");
      if (existing.has(name.toLowerCase())) {
        skipped.push(name);
        continue;
      }
      const priority = input.priority === undefined || input.priority === null ? 100 : Number(input.priority);
      if (!Number.isInteger(priority)) throw new ToolError(`Room "${name}": priority must be a whole number.`);
      items.push({ name, priority, ...(input.url ? { url: String(input.url).trim() } : {}) });
    }
    if (items.length === 0) {
      return { text: `No new rooms were added; already present: ${skipped.join(", ")}. Current total: ${current.counts.venues}.` };
    }
    const result = await saveVenues(instance, items);
    return {
      text: `Saved ${items.length} room(s) and read them back: ${items.map((item) => item.name).join(", ")}.${skipped.length ? ` Already present and skipped: ${skipped.join(", ")}.` : ""} Current total: ${result.participants.counts.venues}.`,
    };
  } catch (err) {
    wrap(err);
  }
}

async function deleteParticipantTool(
  userId: string,
  args: Record<string, unknown>,
  kind: "institution" | "team" | "adjudicator" | "venue",
): Promise<{ text: string }> {
  const instance = ready(await resolve(userId, args.instanceId ?? args.tournament));
  requireConfirm(args.confirm, `deleting a ${kind}`);
  const id = Number(args.id);
  if (!Number.isInteger(id) || id < 1) throw new ToolError(`Give the numeric id of the ${kind} to delete.`);
  try {
    if (kind === "institution") await deleteInstitution(instance, id);
    else if (kind === "team") await deleteTeam(instance, id);
    else if (kind === "adjudicator") await deleteAdjudicator(instance, id);
    else await deleteVenue(instance, id);
    return { text: `Removed the ${kind} (id ${id}) from ${instance.name} and read the updated participant list back.` };
  } catch (err) {
    wrap(err);
  }
}

async function recommendationsTool(userId: string, args: Record<string, unknown>): Promise<{ text: string }> {
  const instance = ready(await resolve(userId, args.instanceId ?? args.tournament));
  try {
    const report = await readTournamentOverview(instance);
    const recommendations = buildTournamentRecommendations(report);
    if (recommendations.length === 0) {
      return {
        text: `No outstanding issues found in ${report.tournament.name}. Teams ${report.counts.teams}, adjudicators ${report.counts.adjudicators}, venues ${report.counts.venues}, rounds ${report.counts.rounds}, confirmed ballots ${report.counts.confirmedBallots}.`,
      };
    }
    return {
      text: `What needs attention in ${report.tournament.name}:\n${recommendations
        .map((item) => `- [${item.severity}] ${item.title}: ${item.detail}`)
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
    const unassignedTeams = participants.teams.filter((team) => team.debateCount === 0).map((team) => team.shortReference || team.reference);
    const unassignedAdjudicators = participants.adjudicators.filter((adj) => adj.debateCount === 0).map((adj) => adj.name);
    return {
      text: [
        `Teams (${participants.teams.length}): ${participants.teams.map((team) => team.shortReference || team.reference).join(", ") || "none"}`,
        `Teams with no debate in any draw yet (${unassignedTeams.length}): ${unassignedTeams.join(", ") || "none"}`,
        `Speakers (${speakers.length}): ${speakers.map((speaker) => speaker.name).join(", ") || "none"}`,
        `Adjudicators (${participants.adjudicators.length}): ${participants.adjudicators.map((adj) => adj.name).join(", ") || "none"}`,
        `Adjudicators not yet assigned to a debate (${unassignedAdjudicators.length}): ${unassignedAdjudicators.join(", ") || "none"}`,
        `Venues (${participants.venues.length}): ${participants.venues.map((venue) => venue.name).join(", ") || "none"}`,
        `Institutions (${participants.institutions.length}): ${participants.institutions.map((i) => `${i.name} (id ${i.id}, code ${i.code})`).join(", ") || "none"}`,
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
  {
    definition: {
      type: "function",
      function: {
        name: "add_institutions",
        description:
          "Add or update institutions in one request. Give items as {name, code}; code is derived from the name when omitted. Existing names are skipped unless an id is supplied. Values are saved through Tabbycat and read back.",
        parameters: instanceIdOnly(
          {
            items: {
              type: "array",
              minItems: 1,
              items: {
                type: "object",
                properties: {
                  id: { type: "integer", description: "Set to update an existing institution" },
                  name: { type: "string", description: "Institution name" },
                  code: { type: "string", description: "Short code, for example REGENT" },
                },
                required: ["name"],
              },
            },
          },
          ["instanceId", "items"],
        ),
      },
    },
    execute: institutionsTool,
  },
  {
    definition: {
      type: "function",
      function: {
        name: "add_teams",
        description:
          "Register one or more teams with their speakers. Each team needs its name (reference), optional institution name or id, and exactly the tournament's number of speaker names. Existing teams are skipped. Saved and read back through Tabbycat.",
        parameters: instanceIdOnly(
          {
            items: {
              type: "array",
              minItems: 1,
              items: {
                type: "object",
                properties: {
                  reference: { type: "string", description: "Team name" },
                  institution: { type: "string", description: "Institution name or code already in this tournament" },
                  institutionId: { type: "integer", description: "Institution id from list_participants" },
                  useInstitutionPrefix: { type: "boolean", description: "Add the institution name before the team name" },
                  seed: { type: "integer" },
                  speakers: {
                    type: "array",
                    items: { type: "string" },
                    description: "Speaker names, for example [\"Ada Obi\", \"Tunde Bello\"]",
                  },
                },
                required: ["reference", "speakers"],
              },
            },
          },
          ["instanceId", "items"],
        ),
      },
    },
    execute: teamsTool,
  },
  {
    definition: {
      type: "function",
      function: {
        name: "add_adjudicators",
        description:
          "Add one or more adjudicators with optional institution, email, rating (baseScore), trainee, independent or core status. Existing names are skipped. Saved and read back through Tabbycat.",
        parameters: instanceIdOnly(
          {
            items: {
              type: "array",
              minItems: 1,
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  institution: { type: "string", description: "Institution name or code in this tournament" },
                  institutionId: { type: "integer" },
                  email: { type: "string" },
                  baseScore: { type: "number", description: "Rating within the tournament's allowed range" },
                  trainee: { type: "boolean" },
                  independent: { type: "boolean" },
                  adjCore: { type: "boolean" },
                },
                required: ["name"],
              },
            },
          },
          ["instanceId", "items"],
        ),
      },
    },
    execute: adjudicatorsTool,
  },
  {
    definition: {
      type: "function",
      function: {
        name: "save_venues",
        description:
          "Add several rooms at once as {name, priority?}. Duplicates are skipped. Saved and read back through Tabbycat.",
        parameters: instanceIdOnly(
          {
            items: {
              type: "array",
              minItems: 1,
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  priority: { type: "integer", description: "1 (first choice) to 100" },
                  url: { type: "string" },
                },
                required: ["name"],
              },
            },
          },
          ["instanceId", "items"],
        ),
      },
    },
    execute: venuesTool,
  },
  {
    definition: {
      type: "function",
      function: {
        name: "delete_institution",
        description:
          "Delete an institution by numeric id. This cannot be undone. Ask the person first, then call again with confirm: true. Refused while teams or adjudicators still use it.",
        parameters: instanceIdOnly(
          { id: { type: "integer" }, confirm: { type: "boolean", description: "Only true after the person agrees" } },
          ["instanceId", "id", "confirm"],
        ),
      },
    },
    execute: (userId, args) => deleteParticipantTool(userId, args, "institution"),
  },
  {
    definition: {
      type: "function",
      function: {
        name: "delete_team",
        description:
          "Delete a team by numeric id. This cannot be undone. Ask first, then call again with confirm: true. Refused once the team has debates.",
        parameters: instanceIdOnly(
          { id: { type: "integer" }, confirm: { type: "boolean", description: "Only true after the person agrees" } },
          ["instanceId", "id", "confirm"],
        ),
      },
    },
    execute: (userId, args) => deleteParticipantTool(userId, args, "team"),
  },
  {
    definition: {
      type: "function",
      function: {
        name: "delete_adjudicator",
        description:
          "Delete an adjudicator by numeric id. This cannot be undone. Ask first, then call again with confirm: true. Refused once assigned to debates.",
        parameters: instanceIdOnly(
          { id: { type: "integer" }, confirm: { type: "boolean", description: "Only true after the person agrees" } },
          ["instanceId", "id", "confirm"],
        ),
      },
    },
    execute: (userId, args) => deleteParticipantTool(userId, args, "adjudicator"),
  },
  {
    definition: {
      type: "function",
      function: {
        name: "delete_venue",
        description:
          "Delete a room by numeric id. This cannot be undone. Ask first, then call again with confirm: true. Refused once the room is part of a draw.",
        parameters: instanceIdOnly(
          { id: { type: "integer" }, confirm: { type: "boolean", description: "Only true after the person agrees" } },
          ["instanceId", "id", "confirm"],
        ),
      },
    },
    execute: (userId, args) => deleteParticipantTool(userId, args, "venue"),
  },
  {
    definition: {
      type: "function",
      function: {
        name: "get_recommendations",
        description:
          "Read the tournament's real data and list only the administrative tasks that are actually missing or inconsistent: participants, rounds, availability, unpublished draws, missing results and broken public pages. Use it when asked what needs attention or what to do next.",
        parameters: instanceIdOnly(),
      },
    },
    execute: recommendationsTool,
  },
];
