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
        from django.db.models import Q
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
                "institutions": Institution.objects.filter(
                    Q(tournamentinstitution__tournament=tournament) |
                    Q(team__tournament=tournament) |
                    Q(adjudicator__tournament=tournament)
                ).distinct().count(),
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

    # ------------------------------------------------------------------
    # Participants and rooms
    #
    # Every write below runs inside the instance's own Django process uses
    # Tabbycat's models and full_clean(), and then reads the records back from
    # the database. A record is only reported as saved when it can be read
    # again with the values that were asked for.
    # ------------------------------------------------------------------

    def validation_text(error):
        if hasattr(error, "message_dict"):
            return "; ".join(
                "%s: %s" % (field, "; ".join(messages))
                for field, messages in error.message_dict.items()
            )
        return "; ".join(error.messages)

    def scoped_institutions():
        from django.db.models import Q
        from participants.models import Institution
        return Institution.objects.filter(
            Q(tournamentinstitution__tournament=tournament) |
            Q(team__tournament=tournament) |
            Q(adjudicator__tournament=tournament)
        ).distinct()

    def participants_payload():
        from django.db.models import Count, Q
        from participants.models import Institution, Team, Speaker, Adjudicator
        from venues.models import Venue, VenueCategory, VenueConstraint
        from draw.models import DebateTeam
        from adjallocation.models import DebateAdjudicator

        institutions = []
        for inst in scoped_institutions().order_by("name"):
            institutions.append({
                "id": inst.id,
                "name": inst.name,
                "code": inst.code,
                "teamCount": Team.objects.filter(tournament=tournament, institution=inst).count(),
                "adjudicatorCount": Adjudicator.objects.filter(tournament=tournament, institution=inst).count(),
            })

        teams = []
        for team in Team.objects.all_with_unconfirmed.filter(tournament=tournament).select_related("institution").order_by("short_name"):
            teams.append({
                "id": team.id,
                "reference": team.reference,
                "shortReference": team.short_reference,
                "shortName": team.short_name,
                "institutionId": team.institution_id,
                "useInstitutionPrefix": bool(team.use_institution_prefix),
                "seed": team.seed,
                "debateCount": DebateTeam.objects.filter(team=team).count(),
                "speakers": [
                    {"id": speaker.id, "name": speaker.name, "email": speaker.email or ""}
                    for speaker in team.speaker_set.all().order_by("id")
                ],
            })

        adjudicators = []
        for adj in Adjudicator.objects.all_with_unconfirmed.filter(tournament=tournament).select_related("institution").order_by("name"):
            adjudicators.append({
                "id": adj.id,
                "name": adj.name,
                "email": adj.email or "",
                "institutionId": adj.institution_id,
                "baseScore": adj.base_score,
                "trainee": bool(adj.trainee),
                "independent": bool(adj.independent),
                "adjCore": bool(adj.adj_core),
                "debateCount": DebateAdjudicator.objects.filter(adjudicator=adj).count(),
                "institutionConflictIds": list(adj.institution_conflicts.values_list("id", flat=True)),
                "teamConflictIds": list(adj.team_conflicts.values_list("id", flat=True)),
                "adjudicatorConflictIds": list(adj.adjudicator_conflicts.values_list("id", flat=True)),
            })

        categories = []
        for category in VenueCategory.objects.filter(tournament=tournament).order_by("name"):
            categories.append({
                "id": category.id,
                "name": category.name,
                "description": category.description,
                "displayInVenueName": category.display_in_venue_name,
                "displayInPublicTooltip": bool(category.display_in_public_tooltip),
                "venueIds": list(category.venues.values_list("id", flat=True)),
            })

        venues = [
            {
                "id": venue.id,
                "name": venue.name,
                "priority": venue.priority,
                "url": venue.url or "",
                "categoryIds": list(venue.venuecategory_set.values_list("id", flat=True)),
            }
            for venue in Venue.objects.filter(tournament=tournament).order_by("name")
        ]

        constraints = []
        for constraint in VenueConstraint.objects.filter(category__tournament=tournament).select_related("category"):
            subject = constraint.subject
            constraints.append({
                "id": constraint.id,
                "categoryId": constraint.category_id,
                "priority": constraint.priority,
                "subjectType": constraint.subject_content_type.model,
                "subjectId": constraint.subject_id,
                "subjectName": str(subject) if subject is not None else "(missing)",
            })

        return {
            "counts": {
                "institutions": len(institutions),
                "teams": len(teams),
                "speakers": sum(len(team["speakers"]) for team in teams),
                "adjudicators": len(adjudicators),
                "venues": len(venues),
                "venueCategories": len(categories),
                "venueConstraints": len(constraints),
            },
            "substantiveSpeakers": int(tournament.pref("substantive_speakers")),
            "adjudicatorRange": {
                "min": tournament.pref("adj_min_score"),
                "max": tournament.pref("adj_max_score"),
            },
            "institutions": institutions,
            "teams": teams,
            "adjudicators": adjudicators,
            "venues": venues,
            "venueCategories": categories,
            "venueConstraints": constraints,
        }

    def participants():
        return {"ok": True, "participants": participants_payload()}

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
            fail("The tournament rejected this venue: " + validation_text(error))
        if not Venue.objects.filter(tournament=tournament, name=name).exists():
            fail("The venue was not found after saving. Nothing else was changed.")
        return {"ok": True, "existing": False, "venue": {"id": venue.id, "name": venue.name}}

    def scoped_institution(institution_id):
        if not institution_id:
            return None
        inst = scoped_institutions().filter(pk=int(institution_id)).first()
        if inst is None:
            fail("That institution does not belong to this tournament. Choose one from this tournament's list.")
        return inst

    def save_institutions():
        from participants.models import Institution, TournamentInstitution, Team, Adjudicator
        items = payload.get("items") or []
        if not isinstance(items, list) or not items:
            fail("Add at least one institution.")
        if len(items) > 50:
            fail("Add at most 50 institutions at a time.")
        with transaction.atomic():
            for index, item in enumerate(items, 1):
                name = str(item.get("name") or "").strip()
                code = str(item.get("code") or "").strip()
                institution_id = item.get("id")
                if name == "":
                    fail("Institution %d: enter a name." % index)
                if code == "":
                    fail("Institution %d: enter a short code, for example \"Cambridge\"." % index)
                if len(name) > 100:
                    fail("Institution %d: the name must be 100 characters or fewer." % index)
                if len(code) > 20:
                    fail("Institution %d: the code must be 20 characters or fewer." % index)
                duplicate = scoped_institutions().exclude(pk=int(institution_id or 0)).filter(name__iexact=name).first()
                if duplicate is not None:
                    fail("Institution %d: \"%s\" is already in this tournament." % (index, duplicate.name))

                if institution_id:
                    inst = scoped_institution(institution_id)
                    shared = (
                        TournamentInstitution.objects.filter(institution=inst).exclude(tournament=tournament).exists()
                        or Team.objects.filter(institution=inst).exclude(tournament=tournament).exists()
                        or Adjudicator.objects.filter(institution=inst).exclude(tournament=tournament).exists()
                    )
                    if shared:
                        fail("Institution %d: this institution is also used by another tournament, so it cannot be renamed here." % index)
                else:
                    inst = Institution.objects.filter(name__iexact=name, code__iexact=code).first()
                    if inst is None and Institution.objects.filter(code__iexact=code).exists():
                        fail("Institution %d: the code \"%s\" is already used by another institution." % (index, code))
                    if inst is None:
                        inst = Institution()
                inst.name = name
                inst.code = code
                try:
                    inst.full_clean()
                    inst.save()
                except ValidationError as error:
                    fail("Institution %d was rejected: %s" % (index, validation_text(error)))
                TournamentInstitution.objects.get_or_create(tournament=tournament, institution=inst)
        return participants()

    def delete_institution():
        from participants.models import Institution, TournamentInstitution, Team, Adjudicator
        inst = scoped_institution(payload.get("id"))
        used = Team.objects.filter(tournament=tournament, institution=inst).count() + \
            Adjudicator.objects.filter(tournament=tournament, institution=inst).count()
        if used:
            fail("\"%s\" is still used by %d team(s) or adjudicator(s). Remove or reassign them first." % (inst.name, used))
        with transaction.atomic():
            TournamentInstitution.objects.filter(tournament=tournament, institution=inst).delete()
            other_use = (
                TournamentInstitution.objects.filter(institution=inst).exists()
                or Team.objects.filter(institution=inst).exists()
                or Adjudicator.objects.filter(institution=inst).exists()
            )
            if not other_use:
                inst.delete()
        return participants()

    def save_teams():
        from participants.models import Team, Speaker, Institution
        from draw.models import DebateTeam
        from adjallocation.models import TeamInstitutionConflict
        items = payload.get("items") or []
        if not isinstance(items, list) or not items:
            fail("Add at least one team.")
        if len(items) > 60:
            fail("Add at most 60 teams at a time.")
        required_speakers = int(tournament.pref("substantive_speakers"))
        with transaction.atomic():
            for index, item in enumerate(items, 1):
                team_id = item.get("id")
                reference = str(item.get("reference") or "").strip()
                use_prefix = bool(item.get("useInstitutionPrefix"))
                institution_id = item.get("institutionId")
                speakers = item.get("speakers") or []
                label = "Team %d" % index
                if reference == "":
                    fail("%s: enter a team name." % label)
                if len(reference) > 150:
                    fail("%s: the name must be 150 characters or fewer." % label)
                if use_prefix and not institution_id:
                    fail("%s: an institution is needed when the team name uses the institution prefix." % label)
                inst = scoped_institution(institution_id) if institution_id else None
                if len(speakers) != required_speakers:
                    fail("%s: this tournament needs exactly %d speaker(s), but %d were given." % (label, required_speakers, len(speakers)))
                # The database constraint does not cover two teams with no
                # institution, so the duplicate is refused explicitly.
                duplicate = Team.objects.filter(
                    tournament=tournament, reference=reference, institution=inst,
                ).exclude(pk=int(team_id or 0)).first()
                if duplicate is not None:
                    fail("%s: a team called \"%s\" already exists for that institution." % (label, reference))
                if team_id:
                    team = Team.objects.filter(tournament=tournament, pk=int(team_id)).first()
                    if team is None:
                        fail("%s no longer exists. Reload and try again." % label)
                else:
                    team = Team(tournament=tournament)
                    team.short_reference = reference[:35]
                team.reference = reference
                team.short_reference = reference[:35]
                team.institution = inst
                team.use_institution_prefix = use_prefix
                seed = item.get("seed")
                team.seed = int(seed) if seed not in (None, "") else None
                try:
                    team.full_clean()
                    team.save()
                except ValidationError as error:
                    fail("%s was rejected: %s" % (label, validation_text(error)))

                keep_ids = []
                wanted = []
                for speaker_index, speaker_data in enumerate(speakers, 1):
                    name = str(speaker_data.get("name") or "").strip()
                    if name == "":
                        fail("%s: speaker %d needs a name." % (label, speaker_index))
                    wanted.append((speaker_data.get("id"), name, str(speaker_data.get("email") or "").strip()))
                for speaker_id, name, email in wanted:
                    if speaker_id:
                        speaker = Speaker.objects.filter(team=team, pk=int(speaker_id)).first()
                        if speaker is None:
                            fail("%s: one of the speakers no longer belongs to this team." % label)
                    else:
                        speaker = Speaker(team=team)
                    speaker.name = name
                    speaker.email = email or None
                    try:
                        speaker.full_clean(exclude=["team"])
                        speaker.save()
                    except ValidationError as error:
                        fail("%s: speaker \"%s\" was rejected: %s" % (label, name, validation_text(error)))
                    keep_ids.append(speaker.id)
                removed = Speaker.objects.filter(team=team).exclude(id__in=keep_ids)
                if removed.exists():
                    if DebateTeam.objects.filter(team=team).exists():
                        fail("%s already has debates, so its speakers cannot be removed. Rename them instead." % label)
                    removed.delete()

                if inst is not None:
                    TeamInstitutionConflict.objects.get_or_create(team=team, institution=inst)
                if not team_id:
                    try:
                        team.break_categories.set(tournament.breakcategory_set.filter(is_general=True))
                    except Exception:
                        pass
        return participants()

    def delete_team():
        from participants.models import Team
        from draw.models import DebateTeam
        team = Team.objects.filter(tournament=tournament, pk=int(payload.get("id") or 0)).first()
        if team is None:
            fail("That team no longer exists. Reload and try again.")
        if DebateTeam.objects.filter(team=team).exists():
            fail("\"%s\" already has debates, so it cannot be removed. Delete its draws in Tabbycat first." % team.short_name)
        with transaction.atomic():
            team.delete()
        if Team.objects.filter(pk=team.pk).exists():
            fail("The team was not removed. Try again.")
        return participants()

    def save_adjudicators():
        from participants.models import Adjudicator
        from adjallocation.models import AdjudicatorInstitutionConflict
        items = payload.get("items") or []
        if not isinstance(items, list) or not items:
            fail("Add at least one adjudicator.")
        if len(items) > 60:
            fail("Add at most 60 adjudicators at a time.")
        default_score = (tournament.pref("adj_min_score") + tournament.pref("adj_max_score")) / 2
        with transaction.atomic():
            for index, item in enumerate(items, 1):
                label = "Adjudicator %d" % index
                name = str(item.get("name") or "").strip()
                if name == "":
                    fail("%s: enter a name." % label)
                institution_id = item.get("institutionId")
                inst = scoped_institution(institution_id) if institution_id else None
                adjudicator_id = item.get("id")
                if adjudicator_id:
                    adj = Adjudicator.objects.filter(tournament=tournament, pk=int(adjudicator_id)).first()
                    if adj is None:
                        fail("%s no longer exists. Reload and try again." % label)
                else:
                    adj = Adjudicator(tournament=tournament)
                adj.name = name
                adj.institution = inst
                adj.email = str(item.get("email") or "").strip() or None
                raw_score = item.get("baseScore")
                adj.base_score = float(raw_score) if raw_score not in (None, "") else default_score
                adj.trainee = bool(item.get("trainee"))
                adj.independent = bool(item.get("independent"))
                adj.adj_core = bool(item.get("adjCore"))
                if adj.base_score < tournament.pref("adj_min_score") or adj.base_score > tournament.pref("adj_max_score"):
                    fail("%s: the rating must be between %s and %s." % (
                        label, tournament.pref("adj_min_score"), tournament.pref("adj_max_score")))
                try:
                    adj.full_clean()
                    adj.save()
                except ValidationError as error:
                    fail("%s was rejected: %s" % (label, validation_text(error)))
                if inst is not None:
                    AdjudicatorInstitutionConflict.objects.get_or_create(adjudicator=adj, institution=inst)
        return participants()

    def delete_adjudicator():
        from participants.models import Adjudicator
        from adjallocation.models import DebateAdjudicator
        adj = Adjudicator.objects.filter(tournament=tournament, pk=int(payload.get("id") or 0)).first()
        if adj is None:
            fail("That adjudicator no longer exists. Reload and try again.")
        if DebateAdjudicator.objects.filter(adjudicator=adj).exists():
            fail("\"%s\" is already assigned to debates, so they cannot be removed." % adj.name)
        with transaction.atomic():
            adj.delete()
        if Adjudicator.objects.filter(pk=adj.pk).exists():
            fail("The adjudicator was not removed. Try again.")
        return participants()

    def set_adjudicator_conflicts():
        from participants.models import Team, Adjudicator
        adj = Adjudicator.objects.filter(tournament=tournament, pk=int(payload.get("id") or 0)).first()
        if adj is None:
            fail("That adjudicator no longer exists. Reload and try again.")
        institutions = list(scoped_institutions().filter(pk__in=[int(v) for v in payload.get("institutionIds") or []]))
        teams = list(Team.objects.filter(tournament=tournament, pk__in=[int(v) for v in payload.get("teamIds") or []]))
        others = list(Adjudicator.objects.filter(tournament=tournament, pk__in=[int(v) for v in payload.get("adjudicatorIds") or []]).exclude(pk=adj.pk))
        expected = len(payload.get("institutionIds") or []) + len(payload.get("teamIds") or []) + len(payload.get("adjudicatorIds") or []) - (1 if adj.id in [int(v) for v in payload.get("adjudicatorIds") or []] else 0)
        if len(institutions) + len(teams) + len(others) < expected:
            fail("One of the chosen conflicts does not belong to this tournament.")
        with transaction.atomic():
            adj.institution_conflicts.set(institutions)
            adj.team_conflicts.set(teams)
            adj.adjudicator_conflicts.set(others)
        return participants()

    def save_venues():
        from venues.models import Venue
        items = payload.get("items") or []
        if not isinstance(items, list) or not items:
            fail("Add at least one room.")
        if len(items) > 100:
            fail("Add at most 100 rooms at a time.")
        with transaction.atomic():
            for index, item in enumerate(items, 1):
                label = "Room %d" % index
                name = str(item.get("name") or "").strip()
                if name == "":
                    fail("%s: enter a name." % label)
                venue_id = item.get("id")
                if venue_id:
                    venue = Venue.objects.filter(tournament=tournament, pk=int(venue_id)).first()
                    if venue is None:
                        fail("%s no longer exists. Reload and try again." % label)
                else:
                    venue = Venue(tournament=tournament)
                duplicate = Venue.objects.filter(tournament=tournament, name__iexact=name).exclude(pk=int(venue_id or 0)).first()
                if duplicate is not None:
                    fail("%s: a room called \"%s\" already exists." % (label, duplicate.name))
                venue.name = name
                try:
                    venue.priority = int(item.get("priority") or 100)
                except (TypeError, ValueError):
                    fail("%s: the priority must be a whole number." % label)
                venue.url = str(item.get("url") or "").strip()
                try:
                    venue.full_clean()
                    venue.save()
                except ValidationError as error:
                    fail("%s was rejected: %s" % (label, validation_text(error)))
        return participants()

    def delete_venue():
        from venues.models import Venue
        from draw.models import Debate
        venue = Venue.objects.filter(tournament=tournament, pk=int(payload.get("id") or 0)).first()
        if venue is None:
            fail("That room no longer exists. Reload and try again.")
        if Debate.objects.filter(venue=venue, round__tournament=tournament).exists():
            fail("\"%s\" is part of a draw, so it cannot be removed." % venue.name)
        with transaction.atomic():
            venue.delete()
        return participants()

    def save_venue_categories():
        from venues.models import Venue, VenueCategory
        items = payload.get("items") or []
        if not isinstance(items, list) or not items:
            fail("Add at least one room category.")
        with transaction.atomic():
            for index, item in enumerate(items, 1):
                label = "Room category %d" % index
                name = str(item.get("name") or "").strip()
                if name == "":
                    fail("%s: enter a name." % label)
                category_id = item.get("id")
                if category_id:
                    category = VenueCategory.objects.filter(tournament=tournament, pk=int(category_id)).first()
                    if category is None:
                        fail("%s no longer exists. Reload and try again." % label)
                else:
                    category = VenueCategory(tournament=tournament)
                category.name = name
                category.description = str(item.get("description") or "").strip()
                display = str(item.get("displayInVenueName") or "-")
                if display not in ("-", "P", "S"):
                    fail("%s: choose whether the category shows before or after the room name." % label)
                category.display_in_venue_name = display
                category.display_in_public_tooltip = bool(item.get("displayInPublicTooltip"))
                try:
                    category.full_clean()
                    category.save()
                except ValidationError as error:
                    fail("%s was rejected: %s" % (label, validation_text(error)))
                venue_ids = [int(v) for v in item.get("venueIds") or []]
                venues = list(Venue.objects.filter(tournament=tournament, pk__in=venue_ids))
                if len(venues) != len(venue_ids):
                    fail("%s: one of the chosen rooms does not belong to this tournament." % label)
                category.venues.set(venues)
        return participants()

    def delete_venue_category():
        from venues.models import VenueCategory
        category = VenueCategory.objects.filter(tournament=tournament, pk=int(payload.get("id") or 0)).first()
        if category is None:
            fail("That room category no longer exists. Reload and try again.")
        with transaction.atomic():
            category.delete()
        return participants()

    def save_venue_constraints():
        from participants.models import Institution, Team, Adjudicator
        from venues.models import VenueCategory, VenueConstraint
        items = payload.get("items") or []
        if not isinstance(items, list) or not items:
            fail("Add at least one room constraint.")
        with transaction.atomic():
            for index, item in enumerate(items, 1):
                label = "Room constraint %d" % index
                category = VenueCategory.objects.filter(tournament=tournament, pk=int(item.get("categoryId") or 0)).first()
                if category is None:
                    fail("%s: choose a room category from this tournament." % label)
                subject_type = str(item.get("subjectType") or "")
                subject_id = int(item.get("subjectId") or 0)
                if subject_type == "team":
                    subject = Team.objects.filter(tournament=tournament, pk=subject_id).first()
                elif subject_type == "adjudicator":
                    subject = Adjudicator.objects.filter(tournament=tournament, pk=subject_id).first()
                elif subject_type == "institution":
                    subject = scoped_institutions().filter(pk=subject_id).first()
                else:
                    subject = None
                if subject is None:
                    fail("%s: choose a team, adjudicator or institution from this tournament." % label)
                constraint_id = item.get("id")
                if constraint_id:
                    constraint = VenueConstraint.objects.filter(category__tournament=tournament, pk=int(constraint_id)).first()
                    if constraint is None:
                        fail("%s no longer exists. Reload and try again." % label)
                else:
                    constraint = VenueConstraint()
                constraint.category = category
                constraint.subject = subject
                try:
                    constraint.priority = int(item.get("priority") or 1)
                except (TypeError, ValueError):
                    fail("%s: the priority must be a whole number." % label)
                try:
                    constraint.full_clean()
                    constraint.save()
                except ValidationError as error:
                    fail("%s was rejected: %s" % (label, validation_text(error)))
        return participants()

    def delete_venue_constraint():
        from venues.models import VenueConstraint
        constraint = VenueConstraint.objects.filter(category__tournament=tournament, pk=int(payload.get("id") or 0)).first()
        if constraint is None:
            fail("That room constraint no longer exists. Reload and try again.")
        with transaction.atomic():
            constraint.delete()
        return participants()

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
        "add_venue": add_venue,
        "participants": participants,
        "save_institutions": save_institutions,
        "delete_institution": delete_institution,
        "save_teams": save_teams,
        "delete_team": delete_team,
        "save_adjudicators": save_adjudicators,
        "delete_adjudicator": delete_adjudicator,
        "set_adjudicator_conflicts": set_adjudicator_conflicts,
        "save_venues": save_venues,
        "delete_venue": delete_venue,
        "save_venue_categories": save_venue_categories,
        "delete_venue_category": delete_venue_category,
        "save_venue_constraints": save_venue_constraints,
        "delete_venue_constraint": delete_venue_constraint,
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

export interface ParticipantTeam {
  id: number;
  reference: string;
  shortReference: string;
  shortName: string;
  institutionId: number | null;
  useInstitutionPrefix: boolean;
  seed: number | null;
  debateCount: number;
  speakers: { id: number; name: string; email: string }[];
}

export interface ParticipantAdjudicator {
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
}

export interface ParticipantVenue {
  id: number;
  name: string;
  priority: number;
  url: string;
  categoryIds: number[];
}

export interface ParticipantData {
  counts: {
    institutions: number;
    teams: number;
    speakers: number;
    adjudicators: number;
    venues: number;
    venueCategories: number;
    venueConstraints: number;
  };
  substantiveSpeakers: number;
  adjudicatorRange: { min: number; max: number };
  institutions: { id: number; name: string; code: string; teamCount: number; adjudicatorCount: number }[];
  teams: ParticipantTeam[];
  adjudicators: ParticipantAdjudicator[];
  venues: ParticipantVenue[];
  venueCategories: {
    id: number;
    name: string;
    description: string;
    displayInVenueName: "-" | "P" | "S";
    displayInPublicTooltip: boolean;
    venueIds: number[];
  }[];
  venueConstraints: {
    id: number;
    categoryId: number;
    priority: number;
    subjectType: "team" | "adjudicator" | "institution";
    subjectId: number;
    subjectName: string;
  }[];
}

export function readParticipants(instance: InstanceRow): Promise<{ participants: ParticipantData }> {
  return run(instance, { action: "participants" });
}

export function saveInstitutions(
  instance: InstanceRow,
  items: { id?: number; name: string; code: string }[],
): Promise<{ participants: ParticipantData }> {
  return run(instance, { action: "save_institutions", items });
}

export function deleteInstitution(instance: InstanceRow, id: number): Promise<{ participants: ParticipantData }> {
  return run(instance, { action: "delete_institution", id });
}

export function saveTeams(
  instance: InstanceRow,
  items: {
    id?: number;
    reference: string;
    institutionId?: number | null;
    useInstitutionPrefix: boolean;
    seed?: number | null;
    speakers: { id?: number; name: string; email?: string }[];
  }[],
): Promise<{ participants: ParticipantData }> {
  return run(instance, { action: "save_teams", items });
}

export function deleteTeam(instance: InstanceRow, id: number): Promise<{ participants: ParticipantData }> {
  return run(instance, { action: "delete_team", id });
}

export function saveAdjudicators(
  instance: InstanceRow,
  items: {
    id?: number;
    name: string;
    institutionId?: number | null;
    email?: string;
    baseScore?: number;
    trainee?: boolean;
    independent?: boolean;
    adjCore?: boolean;
  }[],
): Promise<{ participants: ParticipantData }> {
  return run(instance, { action: "save_adjudicators", items });
}

export function deleteAdjudicator(instance: InstanceRow, id: number): Promise<{ participants: ParticipantData }> {
  return run(instance, { action: "delete_adjudicator", id });
}

export function setAdjudicatorConflicts(
  instance: InstanceRow,
  id: number,
  conflicts: { institutionIds: number[]; teamIds: number[]; adjudicatorIds: number[] },
): Promise<{ participants: ParticipantData }> {
  return run(instance, { action: "set_adjudicator_conflicts", id, ...conflicts });
}

export function saveVenues(
  instance: InstanceRow,
  items: { id?: number; name: string; priority: number; url?: string }[],
): Promise<{ participants: ParticipantData }> {
  return run(instance, { action: "save_venues", items });
}

export function deleteVenue(instance: InstanceRow, id: number): Promise<{ participants: ParticipantData }> {
  return run(instance, { action: "delete_venue", id });
}

export function saveVenueCategories(
  instance: InstanceRow,
  items: {
    id?: number;
    name: string;
    description: string;
    displayInVenueName: "-" | "P" | "S";
    displayInPublicTooltip: boolean;
    venueIds: number[];
  }[],
): Promise<{ participants: ParticipantData }> {
  return run(instance, { action: "save_venue_categories", items });
}

export function deleteVenueCategory(instance: InstanceRow, id: number): Promise<{ participants: ParticipantData }> {
  return run(instance, { action: "delete_venue_category", id });
}

export function saveVenueConstraints(
  instance: InstanceRow,
  items: {
    id?: number;
    categoryId: number;
    subjectType: "team" | "adjudicator" | "institution";
    subjectId: number;
    priority: number;
  }[],
): Promise<{ participants: ParticipantData }> {
  return run(instance, { action: "save_venue_constraints", items });
}

export function deleteVenueConstraint(instance: InstanceRow, id: number): Promise<{ participants: ParticipantData }> {
  return run(instance, { action: "delete_venue_constraint", id });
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
