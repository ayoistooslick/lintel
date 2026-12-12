/**
 * Real tournament operations, run inside the instance's own Django environment.
 *
 * Everything here uses Tabbycat's own models, validation and draw engine, then
 * reads the result back from the database before reporting success. Nothing is
 * inferred from an HTTP status: a motion is only "saved" when it is found again
 * with the values that were asked for, and a draw is only "created" when its
 * debates exist.
 *
 * The helper is one script with an action, so there is one place where Tabbycat
 * internals are touched and one place to update when the pinned version moves.
 */
import { runInstanceScript, InstanceScriptError } from "./python";
import type { InstanceRow } from "../instances/service";

const MARKER = "LINTEL_TOURNAMENT_JSON:";

export interface RoundInfo {
  id: number;
  seq: number;
  name: string;
  abbreviation: string;
  stage: "preliminary" | "elimination";
  drawType: string;
  drawStatus: "none" | "draft" | "confirmed" | "teams_released" | "released";
  motionsReleased: "none" | "info" | "motions";
  debateCount: number;
  availableTeams: number;
  availableAdjudicators: number;
  availableVenues: number;
  startsAt: string | null;
}

export interface MotionInfo {
  id: number;
  reference: string;
  text: string;
  infoSlide: string;
  rounds: { id: number; seq: number; name: string; abbreviation: string; position: number }[];
}

export interface TournamentOverview {
  tournament: { name: string; slug: string; shortName: string; active: boolean };
  counts: {
    institutions: number;
    teams: number;
    speakers: number;
    adjudicators: number;
    venues: number;
    rounds: number;
    motions: number;
    debates: number;
    ballots: number;
    confirmedBallots: number;
  };
  rounds: RoundInfo[];
  publicMotionsEnabled: boolean;
  motionsEnabled: boolean;
  publicPages: PublicPageResult[];
}

export interface PublicPageResult {
  label: string;
  path: string;
  status: number;
  ok: boolean;
  error: string | null;
}

export interface StandingRow {
  team: string;
  institution: string;
  points: number;
  wins: number;
  debates: number;
}

interface HelperResponse {
  ok: boolean;
  error?: string;
  detail?: string;
  [key: string]: unknown;
}

/** Readable failure for an organiser, never a raw traceback unless asked for. */
export class TournamentOperationError extends Error {
  constructor(
    message: string,
    readonly detail?: string,
  ) {
    super(message);
  }
}

/** Exposed so the helper can be exercised against a real Tabbycat install. */
export function tournamentHelperSource(): string {
  return helperSource();
}

function helperSource(): string {
  return String.raw`
import json
import os
import sys
import traceback

MARKER = "LINTEL_TOURNAMENT_JSON:"
# Tabbycat prints progress while it works; keep that out of the JSON channel but
# never let a redirected stream swallow the result line itself.
REAL_STDOUT = sys.stdout


def emit(payload):
    print(MARKER + json.dumps(payload, default=str), file=REAL_STDOUT)
    REAL_STDOUT.flush()


def fail(message, detail=""):
    emit({"ok": False, "error": str(message), "detail": (detail or "")[-4000:]})
    sys.exit(0)


def main():
    payload = {}
    if len(sys.argv) > 1 and os.path.exists(sys.argv[1]):
        with open(sys.argv[1]) as handle:
            payload = json.load(handle)
    action = payload.get("action", "overview")

    project_dir = os.environ["LINTEL_PROJECT_DIR"]
    if project_dir not in sys.path:
        sys.path.insert(0, project_dir)
    os.environ.setdefault("DJANGO_SETTINGS_MODULE", "lintel_settings")

    import django
    django.setup()

    from django.core.exceptions import ValidationError
    from django.db import transaction
    from django.test import Client
    from tournaments.models import Tournament, Round
    from motions.models import Motion, RoundMotion

    slug = os.environ["LINTEL_TOURNAMENT_SLUG"]
    try:
        tournament = Tournament.objects.get(slug=slug)
    except Tournament.DoesNotExist:
        fail("This tournament is not in its own database yet. Redeploy it and try again.")

    def round_status(round_obj):
        return {
            "id": round_obj.id,
            "seq": round_obj.seq,
            "name": round_obj.name,
            "abbreviation": round_obj.abbreviation,
            "stage": "elimination" if round_obj.stage == Round.Stage.ELIMINATION else "preliminary",
            "drawType": round_obj.get_draw_type_display(),
            "drawStatus": {
                "N": "none", "D": "draft", "C": "confirmed",
                "T": "teams_released", "R": "released",
            }.get(round_obj.draw_status, "none"),
            "motionsReleased": {
                "N": "none", "I": "info", "M": "motions",
            }.get(round_obj.motions_status, "none"),
            "debateCount": round_obj.debate_set.count(),
            "availableTeams": round_obj.active_teams.count(),
            "availableAdjudicators": round_obj.active_adjudicators.count(),
            "availableVenues": round_obj.active_venues.count(),
            "startsAt": round_obj.starts_at.isoformat() if round_obj.starts_at else None,
        }

    def all_rounds():
        return [round_status(r) for r in tournament.round_set.order_by("seq")]

    def motion_json(motion):
        links = []
        for link in RoundMotion.objects.filter(motion=motion).select_related("round").order_by("round__seq"):
            links.append({
                "id": link.round.id,
                "seq": link.round.seq,
                "name": link.round.name,
                "abbreviation": link.round.abbreviation,
                "position": link.seq,
            })
        return {
            "id": motion.id,
            "reference": motion.reference,
            "text": motion.text,
            "infoSlide": motion.info_slide or "",
            "rounds": links,
        }

    def all_motions():
        return [
            motion_json(m)
            for m in Motion.objects.filter(tournament=tournament).order_by("reference")
        ]

    def motions():
        # The public page status is read in the same Django process as the list,
        # so opening the Motions tab does not start a second interpreter.
        return {"ok": True, "motions": all_motions(), "rounds": all_rounds(), "publicPages": check_public_pages()}

    def check_public_pages():
        """Ask this instance for its own public pages and keep the real reason."""
        results = []
        client = Client(raise_request_exception=False)
        for label, path in (
            ("Welcome page", "/%s/" % slug),
            ("Motions and info slides", "/%s/motions/" % slug),
            ("Team standings", "/%s/standings/" % slug),
            ("Draw", "/%s/draw/" % slug),
        ):
            try:
                response = client.get(path)
                status = response.status_code
                body = response.content.decode("utf-8", "replace")
                error = None
                if status >= 500:
                    marker = "Internal Server Error"
                    error = "Internal Server Error" if marker in body else "The page failed with HTTP %d" % status
                elif status == 404 or status == 403:
                    error = "This page is turned off in the tournament's public settings."
                results.append({
                    "label": label, "path": path, "status": status,
                    "ok": 0 < status < 500, "error": error,
                })
            except Exception as error:
                results.append({
                    "label": label, "path": path, "status": 0, "ok": False,
                    "error": str(error) or error.__class__.__name__,
                })
        return results

    def overview():
        from participants.models import Institution, Team, Speaker, Adjudicator
        from venues.models import Venue
        from draw.models import Debate
        from results.models import BallotSubmission
        return {
            "ok": True,
            "tournament": {
                "name": tournament.name,
                "slug": tournament.slug,
                "shortName": tournament.short_name,
                "active": bool(tournament.active),
            },
            "counts": {
                "institutions": Institution.objects.filter(team__tournament=tournament).distinct().count(),
                "teams": Team.objects.filter(tournament=tournament).count(),
                "speakers": Speaker.objects.filter(team__tournament=tournament).distinct().count(),
                "adjudicators": Adjudicator.objects.filter(tournament=tournament).count(),
                "venues": Venue.objects.filter(tournament=tournament).count(),
                "rounds": tournament.round_set.count(),
                "motions": Motion.objects.filter(tournament=tournament).count(),
                "debates": Debate.objects.filter(round__tournament=tournament).count(),
                "ballots": BallotSubmission.objects.filter(debate__round__tournament=tournament).count(),
                "confirmedBallots": BallotSubmission.objects.filter(
                    debate__round__tournament=tournament, confirmed=True).count(),
            },
            "rounds": all_rounds(),
            "publicMotionsEnabled": bool(tournament.preferences["public_features__public_motions"]),
            "motionsEnabled": bool(tournament.preferences["motions__enable_motions"]),
            "publicPages": check_public_pages(),
        }

    def save_motion():
        from django.db import IntegrityError
        motion_id = payload.get("motionId")
        reference = str(payload.get("reference") or "").strip()
        text = str(payload.get("text") or "").strip()
        info_slide = str(payload.get("infoSlide") or "").strip()
        round_ids = [int(v) for v in (payload.get("roundIds") or [])]
        if reference == "":
            fail("A motion needs a short reference, for example \"THW ban X\".")
        if text == "":
            fail("A motion needs its full text, for example \"This House would ...\".")
        rounds = list(Round.objects.filter(tournament=tournament, id__in=round_ids))
        if round_ids and len(rounds) != len(round_ids):
            fail("One of the chosen rounds does not belong to this tournament.")
        with transaction.atomic():
            if motion_id:
                motion = Motion.objects.filter(tournament=tournament, id=int(motion_id)).first()
                if motion is None:
                    fail("That motion no longer exists. Reload the list and try again.")
            else:
                duplicate = Motion.objects.filter(tournament=tournament, reference__iexact=reference).first()
                if duplicate is not None:
                    fail(
                        "A motion with the reference \"%s\" already exists (id %d). Edit that one instead of adding a duplicate."
                        % (duplicate.reference, duplicate.id)
                    )
                motion = Motion(tournament=tournament)
            motion.reference = reference
            motion.text = text
            motion.info_slide = info_slide
            try:
                motion.full_clean()
                motion.save()
            except ValidationError as error:
                fail("The tournament rejected this motion: " + "; ".join(
                    "%s: %s" % (field, "; ".join(messages)) for field, messages in error.message_dict.items()
                ))
            # Attach to exactly the requested rounds, keeping existing positions
            # where a motion stays in the same round.
            existing = {link.round_id: link for link in RoundMotion.objects.filter(motion=motion)}
            for round_id in round_ids:
                if round_id in existing:
                    continue
                used = set(RoundMotion.objects.filter(round_id=round_id).values_list("seq", flat=True))
                position = 1
                while position in used:
                    position += 1
                RoundMotion.objects.create(motion=motion, round_id=round_id, seq=position)
            for round_id, link in existing.items():
                if round_id not in round_ids:
                    link.delete()
        saved = Motion.objects.get(pk=motion.pk)
        if saved.reference != reference or saved.text != text or (saved.info_slide or "") != info_slide:
            fail("The motion was saved but did not read back with the same values. Nothing else was changed.")
        attached = set(RoundMotion.objects.filter(motion=saved).values_list("round_id", flat=True))
        if attached != set(round_ids):
            fail("The motion was saved, but its rounds did not read back correctly. Check the motions list.")
        return {"ok": True, "motion": motion_json(saved), "motions": all_motions(), "rounds": all_rounds()}

    def delete_motion():
        motion = Motion.objects.filter(tournament=tournament, id=int(payload.get("motionId") or 0)).first()
        if motion is None:
            fail("That motion no longer exists. Reload the list and try again.")
        from motions.models import DebateTeamMotionPreference
        used = DebateTeamMotionPreference.objects.filter(motion=motion).count()
        if used:
            fail(
                "This motion is part of %d submitted ballot(s), so it cannot be deleted without damaging results. "
                "Remove it from rounds instead, or leave it." % used
            )
        reference = motion.reference
        motion.delete()
        if Motion.objects.filter(tournament=tournament, reference=reference).exists():
            fail("The delete did not take effect. Try again from the tournament page.")
        return {"ok": True, "deleted": reference, "motions": all_motions(), "rounds": all_rounds()}

    def release_motions():
        round_obj = Round.objects.filter(tournament=tournament, id=int(payload.get("roundId") or 0)).first()
        if round_obj is None:
            fail("That round does not belong to this tournament.")
        mode = payload.get("mode")
        if mode == "motions":
            round_obj.motions_status = Round.MotionsStatus.MOTIONS_RELEASED
        elif mode == "info":
            round_obj.motions_status = Round.MotionsStatus.INFO_SLIDES_RELEASED
        elif mode == "none":
            round_obj.motions_status = Round.MotionsStatus.NOT_RELEASED
        else:
            fail("Choose whether to release the motions, the info slides, or nothing.")
        round_obj.save(update_fields=["motions_status"])
        round_obj.refresh_from_db()
        expected = {"motions": "M", "info": "I", "none": "N"}[mode]
        if round_obj.motions_status != expected:
            fail("The release state did not save. Try again.")
        return {"ok": True, "round": round_status(round_obj), "rounds": all_rounds()}

    def set_availability():
        from django.contrib.contenttypes.models import ContentType
        from availability.models import RoundAvailability
        from participants.models import Team, Adjudicator
        from venues.models import Venue
        round_obj = Round.objects.filter(tournament=tournament, id=int(payload.get("roundId") or 0)).first()
        if round_obj is None:
            fail("That round does not belong to this tournament.")
        mode = payload.get("mode") or "all"
        if mode == "clear":
            removed = RoundAvailability.objects.filter(round=round_obj).count()
            RoundAvailability.objects.filter(round=round_obj).delete()
            return {"ok": True, "cleared": removed, "round": round_status(round_obj)}
        created = 0
        for model in (Team, Adjudicator, Venue):
            content_type = ContentType.objects.get_for_model(model)
            ids = list(model.objects.filter(tournament=tournament).values_list("id", flat=True))
            existing = set(RoundAvailability.objects.filter(
                round=round_obj, content_type=content_type,
            ).values_list("object_id", flat=True))
            for object_id in ids:
                if object_id in existing:
                    continue
                RoundAvailability.objects.create(
                    round=round_obj, content_type=content_type, object_id=object_id)
                created += 1
        fresh = Round.objects.get(pk=round_obj.pk)
        return {"ok": True, "created": created, "round": round_status(fresh)}

    def save_round():
        from django.db import IntegrityError
        round_id = payload.get("roundId")
        name = str(payload.get("name") or "").strip()
        abbreviation = str(payload.get("abbreviation") or "").strip()
        seq = int(payload.get("seq") or 0)
        stage = payload.get("stage") or "preliminary"
        draw_type = payload.get("drawType") or "power_paired"
        if name == "" or abbreviation == "":
            fail("A round needs a name and a short abbreviation, for example \"Round 1\" and \"R1\".")
        if seq < 1:
            fail("A round needs a sequence number of 1 or more.")
        stage_code = Round.Stage.ELIMINATION if stage == "elimination" else Round.Stage.PRELIMINARY
        draw_map = {
            "random": Round.DrawType.RANDOM, "manual": Round.DrawType.MANUAL,
            "round_robin": Round.DrawType.ROUNDROBIN, "power_paired": Round.DrawType.POWERPAIRED,
            "elimination": Round.DrawType.ELIMINATION, "seeded": Round.DrawType.SEEDED,
        }
        if draw_type not in draw_map:
            fail("Unknown draw type \"%s\"." % draw_type)
        if (stage_code == Round.Stage.ELIMINATION) != (draw_map[draw_type] == Round.DrawType.ELIMINATION):
            fail("Elimination rounds must use the elimination draw type, and preliminary rounds must not.")
        if round_id:
            round_obj = Round.objects.filter(tournament=tournament, id=int(round_id)).first()
            if round_obj is None:
                fail("That round no longer exists.")
        else:
            if Round.objects.filter(tournament=tournament, seq=seq).exists():
                fail("Round %d already exists in this tournament." % seq)
            round_obj = Round(tournament=tournament)
        round_obj.name = name
        round_obj.abbreviation = abbreviation
        round_obj.seq = seq
        round_obj.stage = stage_code
        round_obj.draw_type = draw_map[draw_type]
        if round_obj.schedule_group is None:
            round_obj.schedule_group = seq
        try:
            round_obj.full_clean()
            round_obj.save()
        except ValidationError as error:
            fail("The tournament rejected this round: " + "; ".join(
                "%s: %s" % (field, "; ".join(messages)) for field, messages in error.message_dict.items()
            ))
        except IntegrityError:
            fail("Another round already uses sequence %d. Choose a different number." % seq)
        round_obj.refresh_from_db()
        if (round_obj.name, round_obj.seq) != (name, seq):
            fail("The round was saved but did not read back with the same values.")
        return {"ok": True, "round": round_status(round_obj), "rounds": all_rounds()}

    def create_draw():
        from draw.manager import DrawManager
        from draw.generator import DrawUserError, DrawFatalError
        from venues.allocator import allocate_venues
        round_obj = Round.objects.filter(tournament=tournament, id=int(payload.get("roundId") or 0)).first()
        if round_obj is None:
            fail("That round does not belong to this tournament.")
        if round_obj.draw_status != Round.Status.NONE:
            fail("Round %s already has a draw. Delete or unpublish it in Tabbycat before generating a new one." % round_obj.name)
        teams = tournament.team_set.count()
        if teams < 2:
            fail("A draw needs at least two teams. Add teams before generating the draw.")
        available = round_obj.active_teams.count()
        if available < 2:
            fail(
                "No teams are marked available for %s yet. Mark the tournament available for this round first, "
                "then generate the draw." % round_obj.name
            )
        try:
            with transaction.atomic():
                DrawManager(round_obj).create()
                allocate_venues(round_obj)
        except (DrawUserError, DrawFatalError) as error:
            fail("Tabbycat could not make the draw: %s" % error)
        except Exception as error:
            fail("The draw failed: %s" % (error or error.__class__.__name__), traceback.format_exc()[-3000:])
        round_obj.refresh_from_db()
        debates = round_obj.debate_set.count()
        if debates == 0:
            fail("Tabbycat reported no error but the round has no debates. The draw was not created.")
        return {
            "ok": True,
            "round": round_status(round_obj),
            "debates": debates,
            "teamsInDraw": sum(d.debateteam_set.count() for d in round_obj.debate_set.all()),
        }

    def publish_draw():
        round_obj = Round.objects.filter(tournament=tournament, id=int(payload.get("roundId") or 0)).first()
        if round_obj is None:
            fail("That round does not belong to this tournament.")
        if round_obj.debate_set.count() == 0:
            fail("This round has no draw to publish. Generate the draw first.")
        round_obj.draw_status = Round.Status.RELEASED
        round_obj.save(update_fields=["draw_status"])
        round_obj.refresh_from_db()
        if round_obj.draw_status != Round.Status.RELEASED:
            fail("The draw was not published. Try again.")
        return {"ok": True, "round": round_status(round_obj)}

    def list_participants():
        from participants.models import Institution, Team, Speaker, Adjudicator
        from venues.models import Venue
        return {
            "ok": True,
            "institutions": list(Institution.objects.filter(team__tournament=tournament).distinct().values("id", "name")),
            "teams": list(Team.objects.filter(tournament=tournament).values("id", "short_reference", "reference")),
            "speakers": list(Speaker.objects.filter(team__tournament=tournament).distinct().values("id", "name")),
            "adjudicators": list(Adjudicator.objects.filter(tournament=tournament).values("id", "name")),
            "venues": list(Venue.objects.filter(tournament=tournament).values("id", "name")),
        }

    def add_venue():
        from venues.models import Venue
        name = str(payload.get("name") or "").strip()
        if name == "":
            fail("A venue needs a name.")
        if Venue.objects.filter(tournament=tournament, name__iexact=name).exists():
            return {"ok": True, "existing": True, "message": "A venue called \"%s\" already exists; it was not added again." % name}
        venue = Venue(tournament=tournament, name=name, priority=int(payload.get("priority") or 10))
        try:
            venue.full_clean()
            venue.save()
        except ValidationError as error:
            fail("The tournament rejected this venue: " + "; ".join(
                "%s: %s" % (field, "; ".join(messages)) for field, messages in error.message_dict.items()
            ))
        if not Venue.objects.filter(tournament=tournament, name=name).exists():
            fail("The venue was not found after saving. Nothing else was changed.")
        return {"ok": True, "existing": False, "venue": {"id": venue.id, "name": venue.name}}

    def standings():
        from results.models import TeamScore
        scores = {}
        for score in TeamScore.objects.filter(
            ballot_submission__confirmed=True,
            ballot_submission__debate__round__tournament=tournament,
        ).select_related("debate_team__team__institution", "ballot_submission__debate__round"):
            key = score.debate_team.team.id
            entry = scores.setdefault(key, {
                "team": score.debate_team.team.short_reference or score.debate_team.team.reference,
                "institution": score.debate_team.team.institution.name if score.debate_team.team.institution else "",
                "points": 0, "wins": 0, "debates": 0,
            })
            entry["points"] += int(score.points or 0)
            if score.win:
                entry["wins"] += 1
            entry["debates"] += 1
        ordered = sorted(scores.values(), key=lambda r: (-r["points"], r["team"]))
        return {"ok": True, "standings": ordered, "basedOn": "confirmed ballots only"}

    import io
    import contextlib

    handlers = {
        "overview": overview,
        "motions": motions,
        "save_motion": save_motion,
        "delete_motion": delete_motion,
        "release_motions": release_motions,
        "save_round": save_round,
        "set_availability": set_availability,
        "create_draw": create_draw,
        "publish_draw": publish_draw,
        "list_participants": list_participants,
        "add_venue": add_venue,
        "standings": standings,
    }
    handler = handlers.get(action)
    if handler is None:
        fail("Unknown tournament operation \"%s\"." % action)
    try:
        buffer = io.StringIO()
        with contextlib.redirect_stdout(buffer):
            result = handler()
        emit(result)
        if buffer.getvalue().strip():
            print(buffer.getvalue()[-4000:], file=sys.stderr)
    except Exception as error:
        fail(str(error) or error.__class__.__name__, traceback.format_exc()[-4000:])


try:
    main()
except SystemExit:
    raise
except Exception as error:
    emit({"ok": False, "error": str(error) or error.__class__.__name__, "detail": traceback.format_exc()[-4000:]})
`;
}

async function run<T>(instance: InstanceRow, payload: Record<string, unknown>): Promise<T> {
  let response: HelperResponse;
  try {
    response = await runInstanceScript<HelperResponse>({
      instance,
      script: helperSource(),
      args: [],
      marker: MARKER,
      payload,
      timeoutMs: 180_000,
    });
  } catch (err) {
    if (err instanceof InstanceScriptError) throw new TournamentOperationError(err.message, err.detail);
    throw err;
  }
  if (!response.ok) {
    throw new TournamentOperationError(
      response.error ?? "The tournament could not complete that operation.",
      response.detail,
    );
  }
  return response as T;
}

export function readTournamentOverview(instance: InstanceRow): Promise<TournamentOverview> {
  return run<TournamentOverview>(instance, { action: "overview" });
}

export interface MotionList {
  motions: MotionInfo[];
  rounds: RoundInfo[];
  publicPages: PublicPageResult[];
}

export function readMotions(instance: InstanceRow): Promise<MotionList> {
  return run<MotionList>(instance, { action: "motions" });
}

export function saveMotion(
  instance: InstanceRow,
  input: { motionId?: number; reference: string; text: string; infoSlide: string; roundIds: number[] },
): Promise<{ motion: MotionInfo; motions: MotionInfo[]; rounds: RoundInfo[] }> {
  return run(instance, { action: "save_motion", ...input });
}

export function deleteMotion(
  instance: InstanceRow,
  motionId: number,
): Promise<{ deleted: string; motions: MotionInfo[]; rounds: RoundInfo[] }> {
  return run(instance, { action: "delete_motion", motionId });
}

export function releaseMotions(
  instance: InstanceRow,
  roundId: number,
  mode: "motions" | "info" | "none",
): Promise<{ round: RoundInfo; rounds: RoundInfo[] }> {
  return run(instance, { action: "release_motions", roundId, mode });
}

export function saveRound(
  instance: InstanceRow,
  input: {
    roundId?: number;
    name: string;
    abbreviation: string;
    seq: number;
    stage: "preliminary" | "elimination";
    drawType: string;
  },
): Promise<{ round: RoundInfo; rounds: RoundInfo[] }> {
  return run(instance, { action: "save_round", ...input });
}

export function setRoundAvailability(
  instance: InstanceRow,
  roundId: number,
  mode: "all" | "clear" = "all",
): Promise<{ created?: number; cleared?: number; round: RoundInfo }> {
  return run(instance, { action: "set_availability", roundId, mode });
}

export function createDraw(
  instance: InstanceRow,
  roundId: number,
): Promise<{ round: RoundInfo; debates: number; teamsInDraw: number }> {
  return run(instance, { action: "create_draw", roundId });
}

export function publishDraw(instance: InstanceRow, roundId: number): Promise<{ round: RoundInfo }> {
  return run(instance, { action: "publish_draw", roundId });
}

export function listParticipants(instance: InstanceRow): Promise<{
  institutions: { id: number; name: string }[];
  teams: { id: number; reference: string; short_reference: string }[];
  speakers: { id: number; name: string }[];
  adjudicators: { id: number; name: string }[];
  venues: { id: number; name: string }[];
}> {
  return run(instance, { action: "list_participants" });
}

export function addVenue(
  instance: InstanceRow,
  name: string,
  priority = 10,
): Promise<{ existing: boolean; message?: string; venue?: { id: number; name: string } }> {
  return run(instance, { action: "add_venue", name, priority });
}

export function readStandings(instance: InstanceRow): Promise<{ standings: StandingRow[]; basedOn: string }> {
  return run(instance, { action: "standings" });
}

/** Public pages, checked inside the instance so the real error is captured. */
export function checkPublicPages(instance: InstanceRow): Promise<PublicPageResult[]> {
  return run<TournamentOverview>(instance, { action: "overview" }).then((overview) => overview.publicPages);
}
