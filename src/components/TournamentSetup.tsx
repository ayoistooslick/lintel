import { useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, FileUp, Plus, Settings2, Trash2, Users } from "lucide-react";
import { api, ApiError, useApi } from "../lib/api";
import { TournamentSettings } from "./TournamentSettings";
import { ImportPanel } from "./ImportPanel";
import type { InstanceDto } from "../shared/types";
import { toast } from "../components/Toast";
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  ErrorBanner,
  Field,
  Input,
  Select,
  Spinner,
  TextArea,
} from "./ui";

/**
 * Visual setup for the tournament's own Tabbycat records.
 *
 * Every save posts to `/api/instances/<id>/...`, which runs Tabbycat's models
 * and validation inside the instance and reads the records back before
 * answering. Nothing here keeps a Lintel-only copy of a team or room.
 */

interface Speaker {
  id: number;
  name: string;
  email: string;
}

interface ParticipantTeam {
  id: number;
  reference: string;
  shortReference: string;
  shortName: string;
  institutionId: number | null;
  useInstitutionPrefix: boolean;
  seed: number | null;
  debateCount: number;
  speakers: Speaker[];
}

interface ParticipantAdjudicator {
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

interface ParticipantVenue {
  id: number;
  name: string;
  priority: number;
  url: string;
  categoryIds: number[];
}

interface ParticipantData {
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

type Section = "institutions" | "teams" | "adjudicators" | "rooms";

const SECTIONS: { id: Section; label: string }[] = [
  { id: "institutions", label: "Institutions" },
  { id: "teams", label: "Teams" },
  { id: "adjudicators", label: "Adjudicators" },
  { id: "rooms", label: "Rooms" },
];

/** Initials of a name, or its first three letters, as a Tabbycat short code. */
function shortCodeFor(name: string): string {
  const words = name.split(/[^A-Za-z0-9]+/).filter(Boolean);
  const initials = words.map((word) => word[0]!).join("").toUpperCase();
  return (initials.length >= 2 ? initials : name.replace(/[^A-Za-z0-9]/g, "").slice(0, 3).toUpperCase()).slice(0, 20);
}

let rowKey = 0;
function nextKey(): string {
  rowKey += 1;
  return `row-${rowKey}`;
}

export function TournamentSetup({
  instanceId,
  instance,
  onChanged,
}: {
  instanceId: string;
  instance?: InstanceDto;
  onChanged?: () => void;
}) {
  const request = useApi<{ participants: ParticipantData }>(`/api/instances/${instanceId}/participants`, {
    pollMs: 60_000,
  });
  const fallbackInstances = useApi<{ instances: InstanceDto[] }>(instance ? null : "/api/instances", { pollMs: 15_000 });
  const resolvedInstance = instance ?? fallbackInstances.data?.instances.find((item) => item.id === instanceId) ?? null;
  const [section, setSection] = useState<Section>("institutions");
  const [mode, setMode] = useState<"people" | "settings" | "import">("people");
  const [busy, setBusy] = useState<string | null>(null);

  const data = request.data?.participants ?? null;

  const run = async (key: string, call: () => Promise<string>) => {
    setBusy(key);
    try {
      toast.success(await call());
      request.refresh();
      onChanged?.();
    } catch (err) {
      toast.error(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : "That change did not finish. Try again.",
      );
    } finally {
      setBusy(null);
    }
  };

  const remove = async (path: string, label: string) => {
    await run(`delete-${path}`, async () => {
      await api.del(`/api/instances/${instanceId}/${path}`);
      return `${label} was removed from the tournament.`;
    });
  };

  if (request.loading && !data) return <Spinner label="Reading the tournament's records…" />;
  if (request.error && !data) return <ErrorBanner message={request.error} />;
  if (!data) return <ErrorBanner message="This tournament's records could not be read." />;

  const missing: string[] = [];
  if (data.counts.teams < 2) missing.push("at least 2 teams");
  if (data.counts.adjudicators < 1) missing.push("an adjudicator");
  if (data.counts.venues < 1) missing.push("a room");

  const modeTabs = [
    { id: "people" as const, label: "People and rooms", icon: Users },
    { id: "settings" as const, label: "Settings", icon: Settings2 },
    { id: "import" as const, label: "Add data from a file", icon: FileUp },
  ];

  return (
    <div className="space-y-4" data-tour="setup-workspace">
      <div data-tour="setup-tabs" className="flex gap-1 overflow-x-auto rounded-lg border border-line bg-ink-900/60 p-1">
        {modeTabs.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={mode === item.id}
            onClick={() => setMode(item.id)}
            className={`flex min-w-max flex-1 items-center justify-center gap-2 rounded-md px-3 py-2 text-sm transition-colors ${
              mode === item.id ? "bg-signal/15 text-mist" : "text-haze hover:text-mist"
            }`}
          >
            <item.icon className="h-4 w-4 shrink-0" aria-hidden="true" />
            {item.label}
          </button>
        ))}
      </div>

      {mode === "people" && (
        <div className="space-y-4">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
        <Stat label="Institutions" value={data.counts.institutions} />
        <Stat label="Teams" value={data.counts.teams} />
        <Stat label="Speakers" value={data.counts.speakers} />
        <Stat label="Adjudicators" value={data.counts.adjudicators} />
        <Stat label="Rooms" value={data.counts.venues} />
        <Stat label="Categories" value={data.counts.venueCategories} />
        <Stat label="Constraints" value={data.counts.venueConstraints} />
      </div>

      {missing.length > 0 ? (
        <div className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-sm text-haze">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
          <span>Before a draw, this tournament still needs {missing.join(", ")}.</span>
        </div>
      ) : (
        <div className="flex items-start gap-2 rounded-md border border-moss-600/30 bg-moss-600/5 px-3 py-2 text-sm text-haze">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-moss-500" />
          <span>The core setup is complete. Rounds, motions and draws are in their own tabs.</span>
        </div>
      )}

      <div className="flex flex-wrap gap-1 rounded-lg border border-line bg-ink-900/60 p-1">
        {SECTIONS.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={section === item.id}
            onClick={() => setSection(item.id)}
            className={`min-w-0 flex-1 rounded-md px-3 py-2 text-sm transition-colors ${
              section === item.id ? "bg-signal/15 text-mist" : "text-haze hover:text-mist"
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {section === "institutions" && (
        <InstitutionsPanel
          instanceId={instanceId}
          data={data}
          busy={busy}
          run={run}
          remove={remove}
        />
      )}
      {section === "teams" && (
        <TeamsPanel instanceId={instanceId} data={data} busy={busy} run={run} remove={remove} />
      )}
      {section === "adjudicators" && (
        <AdjudicatorsPanel instanceId={instanceId} data={data} busy={busy} run={run} remove={remove} />
      )}
      {section === "rooms" && (
        <RoomsPanel instanceId={instanceId} data={data} busy={busy} run={run} remove={remove} />
      )}

      <Card title="Tournament settings">
        <p className="text-sm text-haze">
          Names, speaker counts, scoring and public pages are in the tournament settings, read from this Tabbycat
          version.
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setMode("settings")}
            className="inline-flex items-center gap-1.5 rounded-md border border-line-strong bg-ink-750 px-3 py-2 text-sm text-mist hover:bg-ink-700"
          >
            <Settings2 className="h-4 w-4" />
            Open tournament settings
          </button>
        </div>
      </Card>
        </div>
      )}

      {mode === "settings" &&
        (resolvedInstance ? (
          <TournamentSettings instance={resolvedInstance} />
        ) : (
          <Spinner label="Loading tournament settings…" />
        ))}

      {mode === "import" &&
        (resolvedInstance ? <ImportPanel instance={resolvedInstance} /> : <Spinner label="Loading import…" />)}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="panel px-3 py-2.5">
      <div className="label-caps">{label}</div>
      <div className="mt-0.5 text-xl font-semibold text-mist">{value}</div>
    </div>
  );
}

/* ------------------------------------------------------------------------- */
/* Institutions                                                              */
/* ------------------------------------------------------------------------- */

interface InstitutionDraft {
  key: string;
  id?: number;
  name: string;
  code: string;
}

function InstitutionsPanel({
  instanceId,
  data,
  busy,
  run,
  remove,
}: PanelProps) {
  const [drafts, setDrafts] = useState<InstitutionDraft[]>([{ key: nextKey(), name: "", code: "" }]);
  const [deleting, setDeleting] = useState<{ id: number; name: string } | null>(null);

  const update = (key: string, patch: Partial<InstitutionDraft>) =>
    setDrafts((rows) => rows.map((row) => (row.key === key ? { ...row, ...patch } : row)));

  const save = () =>
    run("institutions", async () => {
      const items = drafts
        .filter((row) => row.name.trim() !== "" || row.code.trim() !== "")
        .map((row) => {
          const name = row.name.trim();
          return {
            ...(row.id ? { id: row.id } : {}),
            name,
            // A short code is required by Tabbycat. Most people do not want to
            // invent one for every school, so derive it when it is left empty.
            code: row.code.trim() || shortCodeFor(name),
          };
        });
      await api.post(`/api/instances/${instanceId}/institutions`, { items });
      setDrafts([{ key: nextKey(), name: "", code: "" }]);
      return `${items.length} institution${items.length === 1 ? "" : "s"} saved to Tabbycat.`;
    });

  const edit = (row: { id: number; name: string; code: string }) =>
    setDrafts([{ key: nextKey(), id: row.id, name: row.name, code: row.code }]);

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card title={`Institutions (${data.institutions.length})`}>
        {data.institutions.length === 0 ? (
          <EmptyState title="No institutions yet" body="Add the schools or organisations taking part. Teams and adjudicators can then point at them." />
        ) : (
          <div className="space-y-2">
            {data.institutions.map((institution) => (
              <div key={institution.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-ink-900/40 p-3">
                <div className="min-w-0">
                  <div className="text-sm font-medium text-mist">
                    {institution.name} <span className="text-xs text-haze">({institution.code})</span>
                  </div>
                  <div className="text-xs text-haze">
                    {institution.teamCount} team(s) · {institution.adjudicatorCount} adjudicator(s)
                  </div>
                </div>
                <div className="flex gap-1.5">
                  <Button size="sm" variant="secondary" onClick={() => edit(institution)} disabled={busy !== null}>
                    Edit
                  </Button>
                  <Button size="sm" variant="danger" onClick={() => setDeleting(institution)} disabled={busy !== null}>
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      <Card title="Add or edit institutions">
        <p className="mb-3 text-xs text-haze">
          Add several in one session. Each row becomes a Tabbycat institution; duplicates are refused.
        </p>
        <div className="space-y-3">
          {drafts.map((row, index) => (
            <div key={row.key} className="space-y-2 rounded-md border border-line bg-ink-900/50 p-3">
              <div className="flex items-center justify-between">
                <span className="label-caps">Institution {index + 1}{row.id ? " (editing)" : ""}</span>
                <button
                  type="button"
                  className="text-xs text-haze hover:text-rose-500"
                  onClick={() => setDrafts((rows) => rows.filter((value) => value.key !== row.key))}
                >
                  Remove
                </button>
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <Field label="Name">
                  <Input value={row.name} onChange={(event) => update(row.key, { name: event.target.value })} maxLength={100} placeholder="University of Lagos" />
                </Field>
                <Field label="Short code" hint="Leave empty to use the initials.">
                  <Input value={row.code} onChange={(event) => update(row.key, { code: event.target.value })} maxLength={20} placeholder="Lagos" />
                </Field>
              </div>
            </div>
          ))}
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="secondary"
            onClick={() => setDrafts((rows) => [...rows, { key: nextKey(), name: "", code: "" }])}
          >
            <Plus className="h-4 w-4" />
            Add another
          </Button>
          <Button
            size="sm"
            onClick={() => void save()}
            disabled={busy === "institutions" || drafts.every((row) => row.name.trim() === "" && row.code.trim() === "")}
          >
            {busy === "institutions" ? "Saving…" : "Save institutions"}
          </Button>
        </div>
      </Card>

      {deleting && (
        <ConfirmDialog
          title={`Remove ${deleting.name}?`}
          body={<p>This removes the institution from this tournament. An institution still used by teams or adjudicators cannot be removed.</p>}
          confirmLabel="Remove"
          danger
          busy={busy !== null}
          onCancel={() => setDeleting(null)}
          onConfirm={() => {
            const target = deleting;
            setDeleting(null);
            void remove(`institutions/${target.id}`, target.name);
          }}
        />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------------- */
/* Teams                                                                     */
/* ------------------------------------------------------------------------- */

interface TeamDraft {
  key: string;
  id?: number;
  reference: string;
  institutionId: string;
  useInstitutionPrefix: boolean;
  seed: string;
  speakersText: string;
  speakerIds: number[];
}

function blankTeam(): TeamDraft {
  return {
    key: nextKey(),
    reference: "",
    institutionId: "",
    useInstitutionPrefix: false,
    seed: "",
    speakersText: "",
    speakerIds: [],
  };
}

function TeamsPanel({ instanceId, data, busy, run, remove }: PanelProps) {
  const [drafts, setDrafts] = useState<TeamDraft[]>([blankTeam()]);
  const [deleting, setDeleting] = useState<ParticipantTeam | null>(null);
  const required = data.substantiveSpeakers;

  const update = (key: string, patch: Partial<TeamDraft>) =>
    setDrafts((rows) => rows.map((row) => (row.key === key ? { ...row, ...patch } : row)));

  const save = () =>
    run("teams", async () => {
      const items = drafts
        .filter((row) => row.reference.trim() !== "")
        .map((row) => {
          const names = row.speakersText
            .split("\n")
            .map((name) => name.trim())
            .filter(Boolean);
          return {
            ...(row.id ? { id: row.id } : {}),
            reference: row.reference.trim(),
            institutionId: row.institutionId ? Number(row.institutionId) : null,
            useInstitutionPrefix: row.useInstitutionPrefix,
            seed: row.seed.trim() === "" ? null : Number(row.seed),
            speakers: names.map((name, index) => ({
              ...(row.speakerIds[index] ? { id: row.speakerIds[index] } : {}),
              name,
            })),
          };
        });
      for (const item of items) {
        if (item.speakers.length !== required) {
          throw new Error(`“${item.reference}” needs exactly ${required} speaker name(s); it has ${item.speakers.length}.`);
        }
      }
      await api.post(`/api/instances/${instanceId}/teams`, { items });
      setDrafts([blankTeam()]);
      return `${items.length} team${items.length === 1 ? "" : "s"} saved to Tabbycat with speakers.`;
    });

  const edit = (team: ParticipantTeam) =>
    setDrafts([
      {
        key: nextKey(),
        id: team.id,
        reference: team.reference,
        institutionId: team.institutionId ? String(team.institutionId) : "",
        useInstitutionPrefix: team.useInstitutionPrefix,
        seed: team.seed === null ? "" : String(team.seed),
        speakersText: team.speakers.map((speaker) => speaker.name).join("\n"),
        speakerIds: team.speakers.map((speaker) => speaker.id),
      },
    ]);

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card title={`Teams (${data.teams.length})`}>
        {data.teams.length === 0 ? (
          <EmptyState title="No teams yet" body="Add a team and its speakers. This tournament needs 2 teams before it can make a draw." />
        ) : (
          <div className="space-y-2">
            {data.teams.map((team) => (
              <div key={team.id} className="rounded-md border border-line bg-ink-900/40 p-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-mist">{team.shortName || team.reference}</div>
                    <div className="text-xs text-haze">
                      {team.speakers.map((speaker) => speaker.name).join(", ") || "no speakers"}
                    </div>
                    {team.debateCount > 0 && <div className="mt-0.5 text-[11px] text-haze">{team.debateCount} debate(s)</div>}
                  </div>
                  <div className="flex gap-1.5">
                    <Button size="sm" variant="secondary" onClick={() => edit(team)} disabled={busy !== null}>
                      Edit
                    </Button>
                    <Button size="sm" variant="danger" onClick={() => setDeleting(team)} disabled={busy !== null}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      <Card title="Add or edit teams">
        <p className="mb-3 text-xs text-haze">
          This tournament uses {required} speaker{required === 1 ? "" : "s"} per team. Put one name per line.
        </p>
        <div className="space-y-3">
          {drafts.map((row, index) => (
            <div key={row.key} className="space-y-2 rounded-md border border-line bg-ink-900/50 p-3">
              <div className="flex items-center justify-between">
                <span className="label-caps">Team {index + 1}{row.id ? " (editing)" : ""}</span>
                <button
                  type="button"
                  className="text-xs text-haze hover:text-rose-500"
                  onClick={() => setDrafts((rows) => rows.filter((value) => value.key !== row.key))}
                >
                  Remove
                </button>
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <Field label="Team name">
                  <Input value={row.reference} onChange={(event) => update(row.key, { reference: event.target.value })} maxLength={150} placeholder="1" />
                </Field>
                <Field label="Institution">
                  <Select
                    value={row.institutionId}
                    onChange={(event) => update(row.key, { institutionId: event.target.value, useInstitutionPrefix: event.target.value !== "" ? row.useInstitutionPrefix : false })}
                  >
                    <option value="">No institution</option>
                    {data.institutions.map((institution) => (
                      <option key={institution.id} value={institution.id}>
                        {institution.name}
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>
              <Field label={`Speakers (one per line, ${required} needed)`}>
                <TextArea
                  rows={Math.max(2, required)}
                  value={row.speakersText}
                  onChange={(event) => update(row.key, { speakersText: event.target.value })}
                />
              </Field>
              <div className="flex flex-wrap items-center gap-4">
                <label className="flex items-center gap-2 text-xs text-haze">
                  <input
                    type="checkbox"
                    checked={row.useInstitutionPrefix}
                    disabled={row.institutionId === ""}
                    onChange={(event) => update(row.key, { useInstitutionPrefix: event.target.checked })}
                  />
                  Show institution before team name
                </label>
                <label className="flex items-center gap-2 text-xs text-haze">
                  Seed
                  <Input
                    type="number"
                    min={0}
                    className="w-20"
                    value={row.seed}
                    onChange={(event) => update(row.key, { seed: event.target.value })}
                  />
                </label>
              </div>
            </div>
          ))}
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" onClick={() => setDrafts((rows) => [...rows, blankTeam()])}>
            <Plus className="h-4 w-4" />
            Add another
          </Button>
          <Button size="sm" onClick={() => void save()} disabled={busy === "teams" || drafts.every((row) => row.reference.trim() === "")}>
            {busy === "teams" ? "Saving…" : "Save teams"}
          </Button>
        </div>
      </Card>

      {deleting && (
        <ConfirmDialog
          title={`Remove ${deleting.shortName || deleting.reference}?`}
          body={<p>This removes the team and its speakers. A team that already has debates cannot be removed.</p>}
          confirmLabel="Remove team"
          danger
          busy={busy !== null}
          onCancel={() => setDeleting(null)}
          onConfirm={() => {
            const target = deleting;
            setDeleting(null);
            void remove(`teams/${target.id}`, target.shortName || target.reference);
          }}
        />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------------- */
/* Adjudicators                                                              */
/* ------------------------------------------------------------------------- */

interface AdjudicatorDraft {
  key: string;
  id?: number;
  name: string;
  institutionId: string;
  email: string;
  baseScore: string;
  trainee: boolean;
  independent: boolean;
  adjCore: boolean;
}

function blankAdjudicator(score: number): AdjudicatorDraft {
  return {
    key: nextKey(),
    name: "",
    institutionId: "",
    email: "",
    baseScore: String(score),
    trainee: false,
    independent: false,
    adjCore: false,
  };
}

function AdjudicatorsPanel({ instanceId, data, busy, run, remove }: PanelProps) {
  const defaultScore = useMemo(
    () => Math.round(((data.adjudicatorRange.min + data.adjudicatorRange.max) / 2) * 10) / 10,
    [data.adjudicatorRange],
  );
  const [drafts, setDrafts] = useState<AdjudicatorDraft[]>([blankAdjudicator(defaultScore)]);
  const [deleting, setDeleting] = useState<ParticipantAdjudicator | null>(null);
  const [conflictsFor, setConflictsFor] = useState<ParticipantAdjudicator | null>(null);

  const update = (key: string, patch: Partial<AdjudicatorDraft>) =>
    setDrafts((rows) => rows.map((row) => (row.key === key ? { ...row, ...patch } : row)));

  const save = () =>
    run("adjudicators", async () => {
      const items = drafts
        .filter((row) => row.name.trim() !== "")
        .map((row) => ({
          ...(row.id ? { id: row.id } : {}),
          name: row.name.trim(),
          institutionId: row.institutionId ? Number(row.institutionId) : null,
          email: row.email.trim(),
          baseScore: row.baseScore.trim() === "" ? undefined : Number(row.baseScore),
          trainee: row.trainee,
          independent: row.independent,
          adjCore: row.adjCore,
        }));
      await api.post(`/api/instances/${instanceId}/adjudicators`, { items });
      setDrafts([blankAdjudicator(defaultScore)]);
      return `${items.length} adjudicator${items.length === 1 ? "" : "s"} saved to Tabbycat.`;
    });

  const edit = (adj: ParticipantAdjudicator) =>
    setDrafts([
      {
        key: nextKey(),
        id: adj.id,
        name: adj.name,
        institutionId: adj.institutionId ? String(adj.institutionId) : "",
        email: adj.email,
        baseScore: String(adj.baseScore),
        trainee: adj.trainee,
        independent: adj.independent,
        adjCore: adj.adjCore,
      },
    ]);

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card title={`Adjudicators (${data.adjudicators.length})`}>
        {data.adjudicators.length === 0 ? (
          <EmptyState title="No adjudicators yet" body="Add the people who will judge. You can mark independent, trainee and core adjudicators." />
        ) : (
          <div className="space-y-2">
            {data.adjudicators.map((adj) => {
              const institution = data.institutions.find((item) => item.id === adj.institutionId);
              const conflictCount =
                adj.institutionConflictIds.length + adj.teamConflictIds.length + adj.adjudicatorConflictIds.length;
              return (
                <div key={adj.id} className="rounded-md border border-line bg-ink-900/40 p-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-mist">
                        {adj.name} <span className="text-xs text-haze">· rating {adj.baseScore}</span>
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-haze">
                        <span>{institution?.name ?? "Unaffiliated"}</span>
                        {adj.independent && <Badge tone="info">independent</Badge>}
                        {adj.trainee && <Badge tone="neutral">trainee</Badge>}
                        {adj.adjCore && <Badge tone="warning">core</Badge>}
                        {conflictCount > 0 && <Badge tone="neutral">{conflictCount} conflict(s)</Badge>}
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      <Button size="sm" variant="secondary" onClick={() => edit(adj)} disabled={busy !== null}>
                        Edit
                      </Button>
                      <Button size="sm" variant="secondary" onClick={() => setConflictsFor(adj)} disabled={busy !== null}>
                        Conflicts
                      </Button>
                      <Button size="sm" variant="danger" onClick={() => setDeleting(adj)} disabled={busy !== null}>
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>

      <Card title="Add or edit adjudicators">
        <p className="mb-3 text-xs text-haze">
          Ratings are checked against this tournament's range ({data.adjudicatorRange.min}–{data.adjudicatorRange.max}).
        </p>
        <div className="space-y-3">
          {drafts.map((row, index) => (
            <div key={row.key} className="space-y-2 rounded-md border border-line bg-ink-900/50 p-3">
              <div className="flex items-center justify-between">
                <span className="label-caps">Adjudicator {index + 1}{row.id ? " (editing)" : ""}</span>
                <button
                  type="button"
                  className="text-xs text-haze hover:text-rose-500"
                  onClick={() => setDrafts((rows) => rows.filter((value) => value.key !== row.key))}
                >
                  Remove
                </button>
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <Field label="Name">
                  <Input value={row.name} onChange={(event) => update(row.key, { name: event.target.value })} maxLength={70} />
                </Field>
                <Field label="Institution">
                  <Select value={row.institutionId} onChange={(event) => update(row.key, { institutionId: event.target.value })}>
                    <option value="">Unaffiliated</option>
                    {data.institutions.map((institution) => (
                      <option key={institution.id} value={institution.id}>
                        {institution.name}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Email (optional)">
                  <Input type="email" value={row.email} onChange={(event) => update(row.key, { email: event.target.value })} maxLength={254} />
                </Field>
                <Field label="Rating">
                  <Input
                    type="number"
                    step="0.5"
                    value={row.baseScore}
                    onChange={(event) => update(row.key, { baseScore: event.target.value })}
                  />
                </Field>
              </div>
              <div className="flex flex-wrap gap-4 text-xs text-haze">
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={row.independent} onChange={(event) => update(row.key, { independent: event.target.checked })} />
                  Independent
                </label>
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={row.trainee} onChange={(event) => update(row.key, { trainee: event.target.checked })} />
                  Always trainee
                </label>
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={row.adjCore} onChange={(event) => update(row.key, { adjCore: event.target.checked })} />
                  Adjudication core
                </label>
              </div>
            </div>
          ))}
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" onClick={() => setDrafts((rows) => [...rows, blankAdjudicator(defaultScore)])}>
            <Plus className="h-4 w-4" />
            Add another
          </Button>
          <Button size="sm" onClick={() => void save()} disabled={busy === "adjudicators" || drafts.every((row) => row.name.trim() === "")}>
            {busy === "adjudicators" ? "Saving…" : "Save adjudicators"}
          </Button>
        </div>
      </Card>

      {deleting && (
        <ConfirmDialog
          title={`Remove ${deleting.name}?`}
          body={<p>This removes the adjudicator. An adjudicator already assigned to debates cannot be removed.</p>}
          confirmLabel="Remove adjudicator"
          danger
          busy={busy !== null}
          onCancel={() => setDeleting(null)}
          onConfirm={() => {
            const target = deleting;
            setDeleting(null);
            void remove(`adjudicators/${target.id}`, target.name);
          }}
        />
      )}

      {conflictsFor && (
        <ConflictsDialog
          key={conflictsFor.id}
          instanceId={instanceId}
          adjudicator={conflictsFor}
          data={data}
          busy={busy}
          run={run}
          onClose={() => setConflictsFor(null)}
        />
      )}
    </div>
  );
}

function ConflictsDialog({
  instanceId,
  adjudicator,
  data,
  busy,
  run,
  onClose,
}: Omit<PanelProps, "remove"> & {
  adjudicator: ParticipantAdjudicator;
  onClose: () => void;
}) {
  const [institutions, setInstitutions] = useState<number[]>(adjudicator.institutionConflictIds);
  const [teams, setTeams] = useState<number[]>(adjudicator.teamConflictIds);
  const [adjudicators, setAdjudicators] = useState<number[]>(adjudicator.adjudicatorConflictIds);

  const toggle = (list: number[], id: number, set: (next: number[]) => void) =>
    set(list.includes(id) ? list.filter((value) => value !== id) : [...list, id]);

  const save = () =>
    run("conflicts", async () => {
      await api.post(`/api/instances/${instanceId}/adjudicators/${adjudicator.id}/conflicts`, {
        institutionIds: institutions,
        teamIds: teams,
        adjudicatorIds: adjudicators,
      });
      onClose();
      return `Conflicts for ${adjudicator.name} were saved.`;
    });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-overlay p-3 backdrop-blur-sm sm:p-4" onClick={onClose}>
      <div className="panel max-h-[90dvh] w-full max-w-2xl overflow-y-auto p-4 sm:p-5" onClick={(event) => event.stopPropagation()} role="dialog" aria-modal="true">
        <h3 className="mb-1 text-sm font-semibold text-mist">Conflicts for {adjudicator.name}</h3>
        <p className="mb-3 text-xs text-haze">Conflicts stop Tabbycat from assigning this adjudicator to those people or schools.</p>
        <div className="space-y-4">
          <ConflictGroup
            title="Institution conflicts"
            options={data.institutions.map((item) => ({ id: item.id, label: item.name }))}
            selected={institutions}
            onToggle={(id) => toggle(institutions, id, setInstitutions)}
          />
          <ConflictGroup
            title="Team conflicts"
            options={data.teams.map((item) => ({ id: item.id, label: item.shortName || item.reference }))}
            selected={teams}
            onToggle={(id) => toggle(teams, id, setTeams)}
          />
          <ConflictGroup
            title="Adjudicator conflicts"
            options={data.adjudicators.filter((item) => item.id !== adjudicator.id).map((item) => ({ id: item.id, label: item.name }))}
            selected={adjudicators}
            onToggle={(id) => toggle(adjudicators, id, setAdjudicators)}
          />
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose} disabled={busy === "conflicts"}>
            Cancel
          </Button>
          <Button onClick={() => void save()} disabled={busy === "conflicts"}>
            {busy === "conflicts" ? "Saving…" : "Save conflicts"}
          </Button>
        </div>
      </div>
    </div>
  );
}

function ConflictGroup({
  title,
  options,
  selected,
  onToggle,
}: {
  title: string;
  options: { id: number; label: string }[];
  selected: number[];
  onToggle: (id: number) => void;
}) {
  return (
    <div>
      <div className="label-caps mb-1.5">{title}</div>
      {options.length === 0 ? (
        <p className="text-xs text-haze">None added yet.</p>
      ) : (
        <div className="flex max-h-40 flex-wrap gap-1.5 overflow-y-auto rounded-md border border-line bg-ink-900/50 p-2">
          {options.map((option) => {
            const active = selected.includes(option.id);
            return (
              <button
                key={option.id}
                type="button"
                aria-pressed={active}
                onClick={() => onToggle(option.id)}
                className={`rounded-full border px-2.5 py-1 text-xs ${
                  active ? "border-signal-hover bg-signal/20 text-mist" : "border-line-strong bg-ink-850 text-haze hover:text-mist"
                }`}
              >
                {option.label}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------------- */
/* Rooms, categories and constraints                                         */
/* ------------------------------------------------------------------------- */

interface VenueDraft {
  key: string;
  id?: number;
  name: string;
  priority: string;
  url: string;
}

function blankVenue(): VenueDraft {
  return { key: nextKey(), name: "", priority: "100", url: "" };
}

function RoomsPanel({ instanceId, data, busy, run, remove }: PanelProps) {
  const [venues, setVenues] = useState<VenueDraft[]>([blankVenue()]);
  const [deletingVenue, setDeletingVenue] = useState<ParticipantVenue | null>(null);
  const [deletingCategory, setDeletingCategory] = useState<{ id: number; name: string } | null>(null);
  const [deletingConstraint, setDeletingConstraint] = useState<{ id: number; label: string } | null>(null);
  const [category, setCategory] = useState({
    id: undefined as number | undefined,
    name: "",
    description: "",
    displayInVenueName: "-" as "-" | "P" | "S",
    displayInPublicTooltip: false,
    venueIds: [] as number[],
  });
  const [constraint, setConstraint] = useState({
    key: nextKey(),
    id: undefined as number | undefined,
    categoryId: "",
    subjectType: "team" as "team" | "adjudicator" | "institution",
    subjectId: "",
    priority: "1",
  });

  const updateVenue = (key: string, patch: Partial<VenueDraft>) =>
    setVenues((rows) => rows.map((row) => (row.key === key ? { ...row, ...patch } : row)));

  const saveVenues = () =>
    run("venues", async () => {
      const items = venues
        .filter((row) => row.name.trim() !== "")
        .map((row) => ({
          ...(row.id ? { id: row.id } : {}),
          name: row.name.trim(),
          priority: Number(row.priority || 100),
          url: row.url.trim(),
        }));
      await api.post(`/api/instances/${instanceId}/venues`, { items });
      setVenues([blankVenue()]);
      return `${items.length} room${items.length === 1 ? "" : "s"} saved to Tabbycat.`;
    });

  const saveCategory = () =>
    run("category", async () => {
      await api.post(`/api/instances/${instanceId}/venue-categories`, {
        items: [
          {
            ...(category.id ? { id: category.id } : {}),
            name: category.name.trim(),
            description: category.description.trim(),
            displayInVenueName: category.displayInVenueName,
            displayInPublicTooltip: category.displayInPublicTooltip,
            venueIds: category.venueIds,
          },
        ],
      });
      setCategory({ id: undefined, name: "", description: "", displayInVenueName: "-", displayInPublicTooltip: false, venueIds: [] });
      return "Room category saved.";
    });

  const saveConstraint = () =>
    run("constraint", async () => {
      await api.post(`/api/instances/${instanceId}/venue-constraints`, {
        items: [
          {
            ...(constraint.id ? { id: constraint.id } : {}),
            categoryId: Number(constraint.categoryId),
            subjectType: constraint.subjectType,
            subjectId: Number(constraint.subjectId),
            priority: Number(constraint.priority || 1),
          },
        ],
      });
      setConstraint({ key: nextKey(), id: undefined, categoryId: "", subjectType: "team", subjectId: "", priority: "1" });
      return "Room constraint saved.";
    });

  const subjects =
    constraint.subjectType === "team"
      ? data.teams.map((team) => ({ id: team.id, label: team.shortName || team.reference }))
      : constraint.subjectType === "adjudicator"
        ? data.adjudicators.map((adj) => ({ id: adj.id, label: adj.name }))
        : data.institutions.map((institution) => ({ id: institution.id, label: institution.name }));

  return (
    <div className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title={`Rooms (${data.venues.length})`}>
          {data.venues.length === 0 ? (
            <EmptyState title="No rooms yet" body="Add the rooms debates will use. A draw allocates one room per debate." />
          ) : (
            <div className="space-y-2">
              {data.venues.map((venue) => (
                <div key={venue.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-ink-900/40 p-3">
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-mist">{venue.name}</div>
                    <div className="text-xs text-haze">
                      priority {venue.priority}
                      {venue.categoryIds.length > 0
                        ? ` · ${venue.categoryIds
                            .map((id) => data.venueCategories.find((item) => item.id === id)?.name)
                            .filter(Boolean)
                            .join(", ")}`
                        : ""}
                    </div>
                  </div>
                  <div className="flex gap-1.5">
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => setVenues([{ key: nextKey(), id: venue.id, name: venue.name, priority: String(venue.priority), url: venue.url }])}
                      disabled={busy !== null}
                    >
                      Edit
                    </Button>
                    <Button size="sm" variant="danger" onClick={() => setDeletingVenue(venue)} disabled={busy !== null}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Card>

        <Card title="Add or edit rooms">
          <div className="space-y-3">
            {venues.map((row, index) => (
              <div key={row.key} className="space-y-2 rounded-md border border-line bg-ink-900/50 p-3">
                <div className="flex items-center justify-between">
                  <span className="label-caps">Room {index + 1}{row.id ? " (editing)" : ""}</span>
                  <button
                    type="button"
                    className="text-xs text-haze hover:text-rose-500"
                    onClick={() => setVenues((rows) => rows.filter((value) => value.key !== row.key))}
                  >
                    Remove
                  </button>
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  <Field label="Name">
                    <Input value={row.name} onChange={(event) => updateVenue(row.key, { name: event.target.value })} maxLength={40} placeholder="G05" />
                  </Field>
                  <Field label="Priority" hint="Higher numbers are used first.">
                    <Input type="number" min={0} value={row.priority} onChange={(event) => updateVenue(row.key, { priority: event.target.value })} />
                  </Field>
                </div>
                <Field label="Link (optional)">
                  <Input value={row.url} onChange={(event) => updateVenue(row.key, { url: event.target.value })} placeholder="https://map.example.edu/g05" />
                </Field>
              </div>
            ))}
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" onClick={() => setVenues((rows) => [...rows, blankVenue()])}>
              <Plus className="h-4 w-4" />
              Add another
            </Button>
            <Button size="sm" onClick={() => void saveVenues()} disabled={busy === "venues" || venues.every((row) => row.name.trim() === "")}>
              {busy === "venues" ? "Saving…" : "Save rooms"}
            </Button>
          </div>
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title={`Room categories (${data.venueCategories.length})`}>
          {data.venueCategories.length === 0 ? (
            <EmptyState title="No categories yet" body="Categories group rooms, for example “Step-free access”." />
          ) : (
            <div className="space-y-2">
              {data.venueCategories.map((item) => (
                <div key={item.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-ink-900/40 p-3">
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-mist">{item.name}</div>
                    <div className="text-xs text-haze">
                      {item.venueIds.length} room(s)
                      {item.description ? ` · ${item.description}` : ""}
                    </div>
                  </div>
                  <div className="flex gap-1.5">
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() =>
                        setCategory({
                          id: item.id,
                          name: item.name,
                          description: item.description,
                          displayInVenueName: item.displayInVenueName,
                          displayInPublicTooltip: item.displayInPublicTooltip,
                          venueIds: item.venueIds,
                        })
                      }
                      disabled={busy !== null}
                    >
                      Edit
                    </Button>
                    <Button size="sm" variant="danger" onClick={() => setDeletingCategory({ id: item.id, name: item.name })} disabled={busy !== null}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Card>

        <Card title="Add or edit a room category">
          <div className="space-y-2">
            <Field label="Name">
              <Input value={category.name} onChange={(event) => setCategory({ ...category, name: event.target.value })} maxLength={80} placeholder="Step-free access" />
            </Field>
            <Field label="Description (optional)">
              <Input value={category.description} onChange={(event) => setCategory({ ...category, description: event.target.value })} maxLength={200} placeholder="has step-free access" />
            </Field>
            <Field label="Show in room name">
              <Select
                value={category.displayInVenueName}
                onChange={(event) => setCategory({ ...category, displayInVenueName: event.target.value as "-" | "P" | "S" })}
              >
                <option value="-">Do not show</option>
                <option value="P">Before the room name</option>
                <option value="S">After the room name</option>
              </Select>
            </Field>
            <label className="flex items-center gap-2 text-xs text-haze">
              <input
                type="checkbox"
                checked={category.displayInPublicTooltip}
                onChange={(event) => setCategory({ ...category, displayInPublicTooltip: event.target.checked })}
              />
              Show the description on public room tooltips
            </label>
            <div>
              <div className="label-caps mb-1.5">Rooms in this category</div>
              {data.venues.length === 0 ? (
                <p className="text-xs text-haze">Add rooms first.</p>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {data.venues.map((venue) => {
                    const active = category.venueIds.includes(venue.id);
                    return (
                      <button
                        key={venue.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() =>
                          setCategory({
                            ...category,
                            venueIds: active
                              ? category.venueIds.filter((id) => id !== venue.id)
                              : [...category.venueIds, venue.id],
                          })
                        }
                        className={`rounded-full border px-2.5 py-1 text-xs ${
                          active ? "border-signal-hover bg-signal/20 text-mist" : "border-line-strong bg-ink-850 text-haze"
                        }`}
                      >
                        {venue.name}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" onClick={() => void saveCategory()} disabled={busy === "category" || category.name.trim() === ""}>
                {busy === "category" ? "Saving…" : category.id ? "Save category" : "Add category"}
              </Button>
              {category.id && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => setCategory({ id: undefined, name: "", description: "", displayInVenueName: "-", displayInPublicTooltip: false, venueIds: [] })}
                >
                  Cancel edit
                </Button>
              )}
            </div>
          </div>
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title={`Room constraints (${data.venueConstraints.length})`}>
          {data.venueConstraints.length === 0 ? (
            <EmptyState title="No constraints yet" body="Use a constraint when a team, adjudicator or institution must (or must not) get a certain kind of room." />
          ) : (
            <div className="space-y-2">
              {data.venueConstraints.map((item) => (
                <div key={item.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-ink-900/40 p-3">
                  <div className="min-w-0 text-sm text-mist">
                    {item.subjectName} <span className="text-xs text-haze">→ {data.venueCategories.find((cat) => cat.id === item.categoryId)?.name ?? "missing category"} · priority {item.priority}</span>
                  </div>
                  <div className="flex gap-1.5">
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() =>
                        setConstraint({
                          key: nextKey(),
                          id: item.id,
                          categoryId: String(item.categoryId),
                          subjectType: item.subjectType,
                          subjectId: String(item.subjectId),
                          priority: String(item.priority),
                        })
                      }
                      disabled={busy !== null}
                    >
                      Edit
                    </Button>
                    <Button size="sm" variant="danger" onClick={() => setDeletingConstraint({ id: item.id, label: item.subjectName })} disabled={busy !== null}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Card>

        <Card title="Add or edit a room constraint">
          <div className="grid gap-2 sm:grid-cols-2">
            <Field label="Category">
              <Select value={constraint.categoryId} onChange={(event) => setConstraint({ ...constraint, categoryId: event.target.value })}>
                <option value="">Choose a category</option>
                {data.venueCategories.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Applies to">
              <Select
                value={constraint.subjectType}
                onChange={(event) => setConstraint({ ...constraint, subjectType: event.target.value as "team" | "adjudicator" | "institution", subjectId: "" })}
              >
                <option value="team">A team</option>
                <option value="adjudicator">An adjudicator</option>
                <option value="institution">An institution</option>
              </Select>
            </Field>
            <Field label="Person or institution">
              <Select value={constraint.subjectId} onChange={(event) => setConstraint({ ...constraint, subjectId: event.target.value })}>
                <option value="">Choose one</option>
                {subjects.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Priority" hint="Higher priority constraints are applied first.">
              <Input type="number" min={0} value={constraint.priority} onChange={(event) => setConstraint({ ...constraint, priority: event.target.value })} />
            </Field>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              size="sm"
              onClick={() => void saveConstraint()}
              disabled={busy === "constraint" || !constraint.categoryId || !constraint.subjectId}
            >
              {busy === "constraint" ? "Saving…" : constraint.id ? "Save constraint" : "Add constraint"}
            </Button>
            {constraint.id && (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => setConstraint({ key: nextKey(), id: undefined, categoryId: "", subjectType: "team", subjectId: "", priority: "1" })}
              >
                Cancel edit
              </Button>
            )}
          </div>
        </Card>
      </div>

      {deletingVenue && (
        <ConfirmDialog
          title={`Remove ${deletingVenue.name}?`}
          body={<p>This removes the room from this tournament. A room used in a published draw cannot be removed.</p>}
          confirmLabel="Remove room"
          danger
          busy={busy !== null}
          onCancel={() => setDeletingVenue(null)}
          onConfirm={() => {
            const target = deletingVenue;
            setDeletingVenue(null);
            void remove(`venues/${target.id}`, target.name);
          }}
        />
      )}

      {deletingCategory && (
        <ConfirmDialog
          title={`Remove ${deletingCategory.name}?`}
          body={<p>This removes the room category. Rooms stay in the tournament but leave this category.</p>}
          confirmLabel="Remove category"
          danger
          busy={busy !== null}
          onCancel={() => setDeletingCategory(null)}
          onConfirm={() => {
            const target = deletingCategory;
            setDeletingCategory(null);
            void remove(`venue-categories/${target.id}`, target.name);
          }}
        />
      )}

      {deletingConstraint && (
        <ConfirmDialog
          title={`Remove the room constraint for ${deletingConstraint.label}?`}
          body={<p>This removes the rule that gives this person or institution a certain kind of room.</p>}
          confirmLabel="Remove constraint"
          danger
          busy={busy !== null}
          onCancel={() => setDeletingConstraint(null)}
          onConfirm={() => {
            const target = deletingConstraint;
            setDeletingConstraint(null);
            void remove(`venue-constraints/${target.id}`, "The room constraint");
          }}
        />
      )}
    </div>
  );
}

interface PanelProps {
  instanceId: string;
  data: ParticipantData;
  busy: string | null;
  run: (key: string, call: () => Promise<string>) => Promise<void>;
  remove: (path: string, label: string) => Promise<void>;
}

