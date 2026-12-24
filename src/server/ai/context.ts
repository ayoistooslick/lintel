import type { RoundInfo, TournamentOverview } from "../tabbycat/operations";

export type RecommendationSeverity = "high" | "medium" | "info";

export interface TournamentRecommendation {
  id: string;
  severity: RecommendationSeverity;
  title: string;
  detail: string;
  /** A short message the person can send to the assistant to fix it. */
  prompt?: string;
}

function roundName(round: RoundInfo): string {
  return round.name || `Round ${round.seq}`;
}

/**
 * Build recommendations only from the tournament's real database state.
 * Nothing is suggested unless the data shows it is missing or inconsistent.
 */
export function buildTournamentRecommendations(overview: TournamentOverview): TournamentRecommendation[] {
  const items: TournamentRecommendation[] = [];
  const { counts, rounds, tournament } = overview;

  for (const page of overview.publicPages) {
    if (page.status >= 500) {
      items.push({
        id: `page-${page.path}`,
        severity: "high",
        title: `${page.label} is failing`,
        detail: `${page.path} returned HTTP ${page.status}${page.error ? `: ${page.error}` : "."}`,
        prompt: `Check why the public page ${page.path} is failing and fix what you can.`,
      });
    }
  }

  if (counts.teams < 2) {
    items.push({
      id: "teams",
      severity: "high",
      title: "Add at least two teams",
      detail: `This tournament has ${counts.teams} team${counts.teams === 1 ? "" : "s"}. A draw needs at least two.`,
      prompt: "Help me add teams and speakers to this tournament.",
    });
  }
  if (counts.adjudicators < 1) {
    items.push({
      id: "adjudicators",
      severity: "high",
      title: "Add adjudicators",
      detail: "No adjudicators are registered yet.",
      prompt: "Add adjudicators to this tournament.",
    });
  }
  if (counts.venues < 1) {
    items.push({
      id: "venues",
      severity: "high",
      title: "Add rooms",
      detail: "No venues are registered yet, so a draw cannot allocate rooms.",
      prompt: "Add rooms to this tournament.",
    });
  }
  if (counts.rounds < 1) {
    items.push({
      id: "rounds",
      severity: "high",
      title: "Create the rounds",
      detail: `No rounds exist yet for ${tournament.name}.`,
      prompt: "Create the preliminary rounds for this tournament and prepare Round 1.",
    });
  }

  for (const round of rounds) {
    const name = roundName(round);
    if (round.drawStatus === "none") {
      if (counts.teams >= 2 && round.availableTeams < 2) {
        items.push({
          id: `round-${round.id}-availability`,
          severity: "medium",
          title: `${name}: teams are not marked available`,
          detail: `${round.availableTeams} of ${counts.teams} teams are available, so the draw cannot run yet.`,
          prompt: `Prepare ${name}: mark everyone available and generate its draw.`,
        });
      } else if (counts.teams >= 2 && counts.adjudicators >= 1 && counts.venues >= 1 && round.availableTeams >= 2) {
        items.push({
          id: `round-${round.id}-draw`,
          severity: "info",
          title: `Draft draw not created for ${name}`,
          detail: `${round.availableTeams} teams are available. Generate the draft draw before publishing it.`,
          prompt: `Generate the draft draw for ${name}.`,
        });
      }
    } else if (round.drawStatus === "draft" || round.drawStatus === "confirmed" || round.drawStatus === "teams_released") {
      items.push({
        id: `round-${round.id}-publish`,
        severity: "medium",
        title: `${name}: draw is not published`,
        detail: `The draw exists (${round.debateCount} debate${round.debateCount === 1 ? "" : "s"}) but participants cannot see it yet.`,
        prompt: `Publish the draw for ${name}.`,
      });
    }
  }

  if (counts.debates > 0 && counts.ballots === 0) {
    items.push({
      id: "results",
      severity: "medium",
      title: "No results entered yet",
      detail: `${counts.debates} debate${counts.debates === 1 ? "" : "s"} exist, but no ballots have been submitted.`,
      prompt: "What results are still missing, and how do I enter them?",
    });
  } else if (counts.ballots > counts.confirmedBallots) {
    const pending = counts.ballots - counts.confirmedBallots;
    items.push({
      id: "unconfirmed-ballots",
      severity: "medium",
      title: `${pending} ballot${pending === 1 ? "" : "s"} not confirmed`,
      detail: "Standings only use confirmed ballots. Confirm the pending ballots to include them.",
      prompt: "Show me the current standings and which ballots still need confirming.",
    });
  }

  if (counts.motions === 0 && counts.rounds > 0) {
    items.push({
      id: "motions",
      severity: "info",
      title: "No motions added yet",
      detail: "Add each motion and its info slide, then publish it for the round.",
      prompt: "Add a motion and info slide for Round 1.",
    });
  }

  if (!overview.publicMotionsEnabled && counts.motions > 0) {
    items.push({
      id: "public-motions",
      severity: "info",
      title: "Public motions page is turned off",
      detail: "Motions stay hidden on the public site until Tabbycat's public motions feature is enabled.",
    });
  }

  const order: Record<RecommendationSeverity, number> = { high: 0, medium: 1, info: 2 };
  return items.sort((a, b) => order[a.severity] - order[b.severity]).slice(0, 8);
}
