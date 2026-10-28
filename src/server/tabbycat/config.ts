import { config } from "../config";
import { createLogger } from "../lib/logger";
import { runInstanceScript, InstanceScriptError } from "./python";
import type { InstanceRow } from "../instances/service";
import type {
  NormalizedChange,
  PreferenceIssue,
  PreferenceSection,
  TournamentConfig,
  TournamentSummary,
} from "../../shared/preferences";

const log = createLogger("tabbycat-config");

const MARKER = "LINTEL_CONFIG_JSON:";

/** Raised when the tournament cannot be reached or answered unexpectedly. */
export class TabbycatConfigError extends InstanceScriptError {}

export interface ConfigReadResult {
  config: TournamentConfig;
  issues: PreferenceIssue[];
}

export interface ApplyResult {
  ok: boolean;
  issues: PreferenceIssue[];
  applied: string[];
  rolledBack: boolean;
  config: TournamentConfig | null;
}

interface HelperResponse {
  ok: boolean;
  error?: string;
  detail?: string;
  issues?: PreferenceIssue[];
  tournament?: { slug: string; name: string; shortName: string; active: boolean };
  sections?: PreferenceSection[];
  applied?: string[];
  rolledBack?: boolean;
}

/**
 * Python helper executed inside the instance's own virtualenv.
 *
 * Tabbycat's bundled `exportconfig` command cannot be used here: it writes to a
 * file instead of stdout, ignores `--compact`, and crashes on Decimal
 * preferences ("Object of type Decimal is not JSON serializable"), so it can
 * never report the real configuration. This helper reads the preference
 * registry directly — the same source Tabbycat's own settings pages use — so
 * the values, labels and validation rules are exactly the installed version's.
 *
 * Two guarantees matter for safety:
 *
 *   1. Nothing is written until every change in the batch validates, and the
 *      writes plus their read-back verification happen inside one transaction,
 *      so a half-applied configuration is impossible.
 *   2. Each value is pushed through the preference's own Django form field and
 *      serializer, so range checks, choice membership and Tabbycat's own
 *      validators (metric duplication, for example) decide what is acceptable
 *      instead of Lintel guessing.
 */
function helperSource(): string {
  return String.raw`
import json
import os
import re
import sys
import traceback
from decimal import Decimal, InvalidOperation

MARKER = "LINTEL_CONFIG_JSON:"


class FieldFailure(Exception):
    pass


class Encoder(json.JSONEncoder):
    def default(self, obj):
        if isinstance(obj, Decimal):
            return str(obj)
        if isinstance(obj, (set, tuple)):
            return list(obj)
        return str(obj)


def json_value(value):
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    if isinstance(value, Decimal):
        return str(value)
    if isinstance(value, (list, tuple)):
        return [json_value(v) for v in value]
    if hasattr(value, "all") and callable(getattr(value, "all")):
        try:
            return [json_value(v) for v in value.all()]
        except Exception:
            return str(value)
    return str(value)


def values_match(left, right):
    if type(left) is not type(right):
        return False
    try:
        return left == right
    except Exception:
        return False


def emit(payload):
    print(MARKER + json.dumps(payload, cls=Encoder))
    sys.stdout.flush()


def main():
    action = sys.argv[1] if len(sys.argv) > 1 else "read"
    payload_path = sys.argv[2] if len(sys.argv) > 2 else None

    project_dir = os.environ["LINTEL_PROJECT_DIR"]
    if project_dir not in sys.path:
        sys.path.insert(0, project_dir)
    os.environ.setdefault("DJANGO_SETTINGS_MODULE", "lintel_settings")

    import django

    django.setup()

    from django.core.exceptions import ValidationError
    from django.db import transaction
    from dynamic_preferences.types import (
        BooleanPreference, ChoicePreference, DecimalPreference, FloatPreference,
        IntegerPreference, LongStringPreference, MultipleChoicePreference, StringPreference)
    from options.fields import EMPTY_CHOICE
    from options.models import tournament_preferences_registry as registry
    from options.types import MultiValueChoicePreference
    from tournaments.models import Tournament

    slug = os.environ["LINTEL_TOURNAMENT_SLUG"]

    def type_of(pref):
        # Order matters: several concrete types subclass ChoicePreference.
        if isinstance(pref, (MultiValueChoicePreference, MultipleChoicePreference)):
            return "multiple_choice"
        if isinstance(pref, BooleanPreference):
            return "boolean"
        if isinstance(pref, IntegerPreference):
            return "integer"
        if isinstance(pref, DecimalPreference):
            return "decimal"
        if isinstance(pref, FloatPreference):
            return "float"
        if isinstance(pref, ChoicePreference):
            return "choice"
        if isinstance(pref, LongStringPreference):
            return "long_string"
        if isinstance(pref, StringPreference):
            return "string"
        return "unsupported"

    def label_of(pref):
        value = pref.get("verbose_name")
        text = str(value).strip() if value else ""
        return text or pref.name.replace("_", " ")

    def help_of(pref):
        value = pref.get("help_text")
        return str(value).strip() if value else ""

    def choices_of(pref):
        raw = pref.get("choices") or ()
        out = []
        for entry in raw:
            try:
                value, label = entry
            except Exception:
                value, label = entry, entry
            out.append({"value": str(value), "label": str(label)})
        return out or None

    def section_label(pref):
        section = pref.section
        if section is not None:
            verbose = getattr(section, "verbose_name", None)
            if verbose:
                return str(verbose)
            if getattr(section, "name", None):
                return str(section.name)
        return "Other settings"

    def option_limit(pref, kind):
        if kind != "multiple_choice":
            return None
        try:
            return getattr(pref.setup_field(), "nfields", None)
        except Exception:
            return None

    def meta_for(pref, value):
        kind = type_of(pref)
        return {
            "key": pref.identifier(),
            "section": (pref.section.name if pref.section and pref.section.name else ""),
            "sectionLabel": section_label(pref),
            "name": pref.name,
            "label": label_of(pref),
            "help": help_of(pref),
            "type": kind,
            "choices": choices_of(pref) if kind in ("choice", "multiple_choice") else None,
            "limit": option_limit(pref, kind),
            "defaultValue": json_value(pref.get("default")) if kind != "unsupported" else None,
            "value": json_value(value),
            "editable": kind != "unsupported",
        }

    def read_state():
        tournament = Tournament.objects.get(slug=slug)
        manager = tournament.preferences
        try:
            values = manager.all()
        except Exception:
            values = manager.load_from_db()
        flat = []
        sections = []
        index = {}
        for pref in registry.preferences():
            key = pref.identifier()
            try:
                value = values.get(key, pref.get("default"))
            except Exception:
                value = None
            meta = meta_for(pref, value)
            flat.append(meta)
            entry = index.get(meta["section"])
            if entry is None:
                entry = {"name": meta["section"], "label": meta["sectionLabel"], "preferences": []}
                index[meta["section"]] = entry
                sections.append(entry)
            entry["preferences"].append(meta)
        return {
            "tournament": {
                "slug": tournament.slug,
                "name": tournament.name,
                "shortName": tournament.short_name,
                "active": bool(tournament.active),
            },
            "sections": sections,
            "preferences": flat,
        }

    def coerce(pref, kind, raw):
        if kind == "boolean":
            if isinstance(raw, bool):
                return raw
            text = str(raw).strip().lower()
            if text in ("true", "1", "yes", "on"):
                return True
            if text in ("false", "0", "no", "off"):
                return False
            raise FieldFailure("Choose Yes or No.")
        if isinstance(raw, bool):
            raise FieldFailure("Enter a value, not yes/no.")
        if kind == "integer":
            if isinstance(raw, int):
                return raw
            text = str(raw).strip()
            if not re.match(r"^[+-]?\d+$", text):
                raise FieldFailure("Enter a whole number with no decimal point.")
            return int(text)
        if kind == "decimal":
            text = raw if isinstance(raw, str) else str(raw)
            text = text.strip()
            if text == "":
                raise FieldFailure("Enter a number.")
            try:
                return Decimal(text)
            except (InvalidOperation, ValueError):
                raise FieldFailure("Enter a number like 4 or 4.5.")
        if kind == "float":
            text = str(raw).strip()
            try:
                return float(text)
            except (TypeError, ValueError):
                raise FieldFailure("Enter a number like 1.5.")
        if kind in ("string", "long_string", "choice"):
            if isinstance(raw, (dict, list)):
                raise FieldFailure("Enter text.")
            return str(raw)
        if kind == "multiple_choice":
            if isinstance(raw, (list, tuple)):
                items = [str(v).strip() for v in raw]
            else:
                items = [part.strip() for part in str(raw).split(",")]
            items = [item for item in items if item != ""]
            if not items:
                raise FieldFailure("Choose at least one option.")
            return items
        raise FieldFailure("This setting cannot be changed from Lintel.")

    def validate_with_field(pref, kind, value):
        """Run the value through Tabbycat's own form field (and its validators)."""
        field = pref.setup_field()
        if kind == "multiple_choice":
            limit = getattr(field, "nfields", None)
            if limit:
                if len(value) > limit:
                    raise FieldFailure(
                        "Choose at most %d options (you selected %d)." % (limit, len(value)))
                # Tabbycat's widget submits a fixed number of slots; unused
                # slots carry this sentinel and are dropped by compress().
                if getattr(pref, "allow_empty", False):
                    value = list(value) + [EMPTY_CHOICE] * (limit - len(value))
                elif len(value) != limit:
                    raise FieldFailure("Choose exactly %d options." % limit)
        try:
            return field.clean(value)
        except ValidationError as error:
            messages = "; ".join(str(m) for m in error.messages)
            raise FieldFailure("%s: %s" % (label_of(pref), messages))
        except Exception as error:
            raise FieldFailure("%s: %s" % (label_of(pref), error))

    def stage_change(pref, kind, raw):
        try:
            value = coerce(pref, kind, raw)
        except FieldFailure as error:
            raise FieldFailure("%s: %s" % (label_of(pref), error))
        except Exception as error:
            raise FieldFailure("%s: %s" % (label_of(pref), error))
        cleaned = validate_with_field(pref, kind, value)
        serializer = pref.serializer
        serialized = serializer.serialize(cleaned)
        back = serializer.deserialize(serialized)
        if not values_match(back, cleaned):
            raise FieldFailure(
                "%s: this value cannot be stored exactly as entered." % label_of(pref))
        return cleaned

    def collect(payload):
        """Validate every change; returns (tournament, issues, staged, name, short_name)."""
        tournament = Tournament.objects.get(slug=slug)
        by_key = {}
        for pref in registry.preferences():
            by_key[pref.identifier()] = pref

        issues = []
        staged = []
        seen = set()
        for change in payload.get("changes") or []:
            if not isinstance(change, dict):
                issues.append({"severity": "error", "message": "Every change needs a setting name."})
                continue
            key = str(change.get("key", "")).strip()
            if key == "":
                issues.append({"severity": "error", "message": "Every change needs a setting name."})
                continue
            if key in seen:
                continue
            seen.add(key)
            pref = by_key.get(key)
            if pref is None:
                issues.append({
                    "field": key,
                    "severity": "error",
                    "message": "%s is not a setting in this tournament's Tabbycat version." % key,
                })
                continue
            kind = type_of(pref)
            if kind == "unsupported":
                issues.append({
                    "field": key,
                    "severity": "error",
                    "message": "%s cannot be changed from Lintel." % label_of(pref),
                })
                continue
            try:
                staged.append((key, pref, stage_change(pref, kind, change.get("value"))))
            except FieldFailure as error:
                issues.append({"field": key, "severity": "error", "message": str(error)})
            except Exception as error:
                issues.append({
                    "field": key,
                    "severity": "error",
                    "message": "%s: %s" % (label_of(pref), error),
                })

        name = payload.get("name")
        if name is not None:
            name = str(name).strip()
            if name == "":
                issues.append({"field": "name", "severity": "error",
                               "message": "Tournament name: enter a name."})
            elif len(name) > 100:
                issues.append({"field": "name", "severity": "error",
                               "message": "Tournament name: use 100 characters or fewer."})
        short_name = payload.get("shortName")
        if short_name is not None:
            short_name = str(short_name).strip()
            if len(short_name) > 25:
                issues.append({"field": "shortName", "severity": "error",
                               "message": "Short name: use 25 characters or fewer."})
        return tournament, issues, staged, name, short_name

    if action == "read":
        emit({"ok": True, **read_state()})
        return

    payload = {}
    if payload_path:
        with open(payload_path, "r") as handle:
            payload = json.load(handle)

    tournament, issues, staged, name, short_name = collect(payload)

    if action == "validate":
        state = read_state()
        emit({"ok": not issues, "issues": issues, **state})
        return

    if action == "apply":
        if issues:
            emit({"ok": False, "issues": issues, "applied": [], "rolledBack": False})
            return

        manager = tournament.preferences
        verification = []
        try:
            with transaction.atomic():
                for key, pref, value in staged:
                    manager[key] = value
                update_fields = []
                if name is not None and name != tournament.name:
                    tournament.name = name
                    update_fields.append("name")
                if short_name is not None and short_name != tournament.short_name:
                    tournament.short_name = short_name
                    update_fields.append("short_name")
                if update_fields:
                    tournament.save(update_fields=update_fields)

                # Verify from the database inside the transaction: if anything
                # did not stick, the whole batch is rolled back and the
                # tournament keeps its previous configuration.
                for key, pref, value in staged:
                    stored = manager.get(key, no_cache=True)
                    if not values_match(stored, value):
                        verification.append({
                            "field": key,
                            "severity": "error",
                            "message": "%s did not save correctly (wanted %s, stored %s)."
                                       % (label_of(pref), json_value(value), json_value(stored)),
                        })
                if name is not None:
                    fresh = Tournament.objects.get(pk=tournament.pk)
                    if fresh.name != name:
                        verification.append({"field": "name", "severity": "error",
                                             "message": "Tournament name did not save correctly."})
                if short_name is not None:
                    fresh = Tournament.objects.get(pk=tournament.pk)
                    if fresh.short_name != short_name:
                        verification.append({"field": "shortName", "severity": "error",
                                             "message": "Short name did not save correctly."})
                if verification:
                    raise FieldFailure("verification failed")
        except Exception as error:
            detail = "" if isinstance(error, FieldFailure) else traceback.format_exc()[-4000:]
            if not verification:
                verification = [{
                    "severity": "error",
                    "message": ("Nothing was saved, so your tournament is unchanged. %s"
                                % (str(error) if not isinstance(error, FieldFailure) else "")),
                }]
            emit({
                "ok": False,
                "issues": verification,
                "applied": [],
                "rolledBack": True,
                "detail": detail,
            })
            return

        state = read_state()
        emit({"ok": True, "issues": [], "applied": [key for key, _p, _v in staged],
              "rolledBack": False, **state})
        return

    emit({"ok": False, "error": "Unknown action %s" % action})


try:
    main()
except Exception as error:
    emit({
        "ok": False,
        "error": str(error) or error.__class__.__name__,
        "detail": traceback.format_exc()[-4000:],
    })
`;
}

async function runHelper(
  instance: InstanceRow,
  action: "read" | "validate" | "apply",
  payload?: Record<string, unknown>,
): Promise<HelperResponse> {
  try {
    return await runInstanceScript<HelperResponse>({
      instance,
      script: helperSource(),
      args: [action],
      marker: MARKER,
      payload,
    });
  } catch (err) {
    if (err instanceof InstanceScriptError) {
      throw new TabbycatConfigError(err.message, err.detail);
    }
    throw err;
  }
}

function toConfig(instance: InstanceRow, response: HelperResponse): TournamentConfig {
  const sections = response.sections ?? [];
  const tournament: TournamentSummary = response.tournament ?? {
    slug: instance.slug,
    name: instance.name,
    shortName: "",
    active: true,
  };
  return {
    tournament,
    sections,
    preferences: sections.flatMap((section) => section.preferences ?? []),
    readAt: Date.now(),
    tabbycatVersion: instance.tabbycat_version,
  };
}

/** Read the tournament's real name and preferences from the instance. */
export async function readTournamentConfig(instance: InstanceRow): Promise<TournamentConfig> {
  const response = await runHelper(instance, "read");
  if (!response.ok || !response.tournament || !response.sections) {
    throw new TabbycatConfigError(response.error ?? "Could not read the tournament's settings.", response.detail);
  }
  return toConfig(instance, response);
}

/**
 * Authoritative validation of a set of changes, run inside the instance against
 * Tabbycat's own registry. Nothing is written. Also returns the current
 * configuration so callers get both in a single round trip.
 */
export async function validateTournamentChanges(
  instance: InstanceRow,
  input: { changes: { key: string; value: unknown }[]; name?: string | null; shortName?: string | null },
): Promise<ConfigReadResult & { ok: boolean }> {
  const response = await runHelper(instance, "validate", {
    changes: input.changes,
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.shortName !== undefined ? { shortName: input.shortName } : {}),
  });
  if (response.error) throw new TabbycatConfigError(response.error, response.detail);
  return {
    ok: Boolean(response.ok),
    issues: response.issues ?? [],
    config: toConfig(instance, response),
  };
}

/**
 * Apply changes transactionally and verify them. On any failure the tournament
 * keeps (or is restored to) its previous configuration.
 */
export async function applyTournamentChanges(
  instance: InstanceRow,
  input: { changes: NormalizedChange[]; name?: string | null; shortName?: string | null },
): Promise<ApplyResult> {
  const response = await runHelper(instance, "apply", {
    changes: input.changes,
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.shortName !== undefined ? { shortName: input.shortName } : {}),
  });
  if (response.error && !response.issues) {
    throw new TabbycatConfigError(response.error, response.detail);
  }
  const issues = response.issues ?? [];
  if (!response.ok) {
    if (response.detail) {
      log.error("tournament configuration write failed", { detail: response.detail });
    }
    return { ok: false, issues, applied: [], rolledBack: Boolean(response.rolledBack), config: null };
  }
  return {
    ok: true,
    issues: [],
    applied: response.applied ?? [],
    rolledBack: false,
    config: toConfig(instance, response),
  };
}

/** The tournament's own settings page, linked as a fallback or for the rest. */
export function tournamentSettingsPath(instance: InstanceRow): string {
  return `${config.baseUrl}/t/${instance.slug}/`;
}

/** One sentence summarising what went wrong, for messages shown to users. */
export function summarizeIssues(issues: PreferenceIssue[], limit = 3): string {
  const errors = issues.filter((issue) => issue.severity === "error").map((issue) => issue.message);
  if (errors.length === 0) return "The changes could not be applied.";
  const shown = errors.slice(0, limit).join(" ");
  return errors.length > limit ? `${shown} (+${errors.length - limit} more)` : shown;
}
