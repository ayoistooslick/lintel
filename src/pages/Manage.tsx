import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ClipboardList,
  ExternalLink,
  Play,
  Plus,
  ScrollText,
  Trophy,
  Users,
} from "../components/icons";
import { api, useApi } from "../lib/api";
import { Badge, Button, Card, ConfirmDialog, EmptyState, ErrorBanner, Field, Input, Spinner, StatusPill, TextArea } from "../components/ui";
import type { InstanceDto } from "../shared/types";
import { TournamentSetup } from "../components/TournamentSetup";
import { toast, reportActionError } from "../components/Toast";
import { useSubscriptionGate } from "../components/SubscriptionGate";
import { PageHelp } from "../components/Help";

interface RoundInfo {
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
}

interface MotionInfo {
  id: number;
  reference: string;
  text: string;
  infoSlide: string;
  rounds: { id: number; seq: number; name: string; abbreviation: string; position: number }[];
}

interface Overview {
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
  publicPages: { label: string; path: string; status: number; ok: boolean; error: string | null }[];
}

interface Standings {
  standings: { team: string; institution: string; points: number; wins: number; debates: number }[];
  basedOn: string;
}

type Tab = "motions" | "rounds" | "results" | "setup";

export function ManagePage() {
  const { id } = useParams<{ id: string }>();
  const instance = useApi<{ instance: InstanceDto }>(id ? `/api/instances/${id}` : null, { pollMs: 15000 });
  const info = instance.data?.instance;
  const canManage = Boolean(info && ["running", "stopped", "failed", "error"].includes(info.status));
  // Each refresh starts a short-lived Django process inside the tournament.
  // Polling every minute is enough for a page a person is reading, and keeps
  // the tournament's memory free for serving it. A tournament that cannot be
  // managed is not read at all, so the page shows one clear message instead of
  // a request error on top of it.
  const overview = useApi<{ overview: Overview }>(
    id && canManage ? `/api/instances/${id}/tournament` : null,
    { pollMs: 60000 },
  );
  const [params] = useSearchParams();
  const requestedTab = params.get("tab");
  const initialTab: Tab =
    requestedTab === "motions" || requestedTab === "rounds" || requestedTab === "results" || requestedTab === "setup"
      ? requestedTab
      : "motions";
  const [tab, setTab] = useState<Tab>(initialTab);
  const tabChosen = useRef(Boolean(requestedTab));
  const [busy, setBusy] = useState<string | null>(null);
  const { gate } = useSubscriptionGate();

  const data = overview.data?.overview;

  // Run tournament opens the same setup experience when the core setup is not
  // ready yet, instead of dropping the organiser on an empty motions tab.
  useEffect(() => {
    if (!data || tabChosen.current) return;
    tabChosen.current = true;
    if (data.counts.teams < 2 || data.counts.adjudicators < 1 || data.counts.venues < 1) {
      setTab("setup");
    }
  }, [data]);

  const run = async (key: string, call: () => Promise<string>) => {
    // Every edit in this page is a paid operation. Ask before sending anything,
    // so an unpaid account gets the explanation instead of a failed request.
    await gate("tournament.content", async () => {
      setBusy(key);
      try {
        toast.success(await call());
        overview.refresh();
      } catch (err) {
        reportActionError(err, "That action did not finish. Try again.");
      } finally {
        setBusy(null);
      }
    });
  };

  if (instance.loading && !info) return <Spinner label="Loading tournament…" />;
  if (instance.error) return <ErrorBanner message={instance.error} />;
  if (!info) return <ErrorBanner message="This tournament could not be found. It may have been deleted." />;

  const start = async () => {
    await gate("tournament.operate", async () => {
      setBusy("start");
      try {
        await api.post(`/api/instances/${info.id}/actions`, { action: "start" });
        instance.refresh();
        toast.success("Starting the tournament. This page updates when it is ready.");
      } catch (err) {
        reportActionError(err, "The tournament could not start. Try again.");
      } finally {
        setBusy(null);
      }
    });
  };

  return (
    <div className="space-y-5">
      <Link to={`/hosting/${info.id}`} className="inline-flex items-center gap-1.5 text-xs text-haze hover:text-mist">
        <ArrowLeft className="h-3.5 w-3.5" />
        Back to tournament
      </Link>

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-56">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-semibold tracking-tight">{info.name}</h1>
            <StatusPill status={info.status} />
          </div>
          <p className="mt-1 text-sm text-haze">Rounds, motions, draws and results.</p>
        </div>
        {info.status === "running" ? (
          <a
            href={`${info.url.replace(/\/$/, "")}/accounts/login/`}
            target="_blank"
            rel="noreferrer"
            className="inline-flex max-w-full shrink-0 items-center gap-1.5 rounded-md border border-line-strong bg-ink-750 px-3 py-2 text-sm text-mist hover:bg-ink-700"
          >
            <ExternalLink className="h-4 w-4" />
            Open Tabbycat
          </a>
        ) : (info.status === "stopped" || info.status === "failed" || info.status === "error") ? (
          <Button className="shrink-0" onClick={() => void start()} disabled={busy === "start"}>
            <Play className="h-4 w-4" />
            {busy === "start" ? "Starting…" : "Start tournament"}
          </Button>
        ) : null}
      </div>

      <PageHelp topic="manage" tourContext={{ instanceId: info.id }} />

      {!canManage && (
        <ErrorBanner
          message={
            info.status === "deploying"
              ? "This tournament is still being set up. Rounds and motions open when it finishes."
              : "This tournament is stopped. Start it to manage rounds, motions and results."
          }
        />
      )}

      {overview.loading && !data && <Spinner label="Reading the tournament…" />}
      {overview.error && <ErrorBanner message={overview.error} />}

      {data && (
        <>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
            <Stat label="Teams" value={data.counts.teams} />
            <Stat label="Speakers" value={data.counts.speakers} />
            <Stat label="Adjudicators" value={data.counts.adjudicators} />
            <Stat label="Venues" value={data.counts.venues} />
            <Stat label="Rounds" value={data.counts.rounds} />
            <Stat label="Motions" value={data.counts.motions} />
          </div>

          <MissingChecklist instanceId={info.id} overview={data} onGoRounds={() => setTab("rounds")} />

          <div data-tour="manage-tabs" className="flex gap-1 rounded-lg border border-line bg-ink-900/60 p-1">
            {(
              [
                { id: "motions", label: "Motions", icon: ScrollText },
                { id: "rounds", label: "Rounds", icon: Users },
                { id: "results", label: "Results", icon: Trophy },
                { id: "setup", label: "Setup", icon: ClipboardList },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  tabChosen.current = true;
                  setTab(item.id);
                }}
                aria-pressed={tab === item.id}
                className={`flex min-w-0 flex-1 items-center justify-center gap-1.5 rounded-md px-2 py-2 text-xs transition-colors sm:gap-2 sm:px-3 sm:text-sm ${
                  tab === item.id ? "bg-signal/15 text-mist" : "text-haze hover:text-mist"
                }`}
              >
                <item.icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="truncate">{item.label}</span>
              </button>
            ))}
          </div>

          {tab === "motions" && (
            <MotionsPanel instanceId={info.id} instanceUrl={info.url} overview={data} run={run} busy={busy} canManage={canManage} />
          )}
          {tab === "rounds" && (
            <RoundsPanel instanceId={info.id} overview={data} run={run} busy={busy} canManage={canManage} />
          )}
          {tab === "results" && <ResultsPanel instanceId={info.id} />}
          {tab === "setup" && <TournamentSetup instanceId={info.id} instance={info} onChanged={() => overview.refresh()} />}
        </>
      )}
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

function MissingChecklist({
  instanceId,
  overview,
  onGoRounds,
}: {
  instanceId: string;
  overview: Overview;
  onGoRounds: () => void;
}) {
  const missing: string[] = [];
  if (overview.counts.teams < 2) missing.push("at least 2 teams");
  if (overview.counts.adjudicators < 1) missing.push("an adjudicator");
  if (overview.counts.venues < 1) missing.push("a venue");
  if (overview.counts.rounds < 1) missing.push("a round");
  const brokenPages = overview.publicPages.filter((page) => page.status >= 500);
  if (missing.length === 0 && brokenPages.length === 0) {
    return (
      <div className="flex items-start gap-2 rounded-md border border-moss-600/30 bg-moss-600/5 px-3 py-2 text-sm text-haze">
        <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-moss-500" aria-hidden="true" />
        <span>
          Everything a draw needs is here. Open <button className="text-accent hover:text-accent-hover" onClick={onGoRounds}>Rounds</button> to
          mark people available and make the draw.
        </span>
      </div>
    );
  }
  return (
    <div className="rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2.5">
      <div className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" aria-hidden="true" />
        <div className="min-w-0 text-sm text-haze">
          {missing.length > 0 && (
            <p>
              Before a draw, add {missing.join(", ")}. Use{" "}
              <Link to={`/setup?instance=${encodeURIComponent(instanceId)}`} className="text-accent hover:text-accent-hover">
                Setup
              </Link>{" "}
              or open Tabbycat.
            </p>
          )}
          {brokenPages.map((page) => (
            <p key={page.path} className="mt-1 text-rose-500">
              {page.label} is failing (HTTP {page.status}): {page.error ?? "no detail from the tournament"}.
            </p>
          ))}
        </div>
      </div>
    </div>
  );
}

function MotionsPanel({
  instanceId,
  instanceUrl,
  overview,
  run,
  busy,
  canManage,
}: {
  instanceId: string;
  instanceUrl: string;
  overview: Overview;
  run: (key: string, call: () => Promise<string>) => Promise<void>;
  busy: string | null;
  canManage: boolean;
}) {
  const motions = useApi<{ motions: MotionInfo[]; rounds: RoundInfo[]; publicPages: Overview["publicPages"] }>(
    `/api/instances/${instanceId}/motions`,
    { pollMs: 60000 },
  );
  const [showForm, setShowForm] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<MotionInfo | null>(null);
  const [editing, setEditing] = useState<MotionInfo | null>(null);
  const [reference, setReference] = useState("");
  const [text, setText] = useState("");
  const [infoSlide, setInfoSlide] = useState("");
  const [roundIds, setRoundIds] = useState<number[]>([]);
  const rounds = motions.data?.rounds ?? overview.rounds;
  const list = motions.data?.motions ?? [];
  const publicPages = motions.data?.publicPages ?? overview.publicPages;

  useEffect(() => {
    if (!editing) return;
    setReference(editing.reference);
    setText(editing.text);
    setInfoSlide(editing.infoSlide);
    setRoundIds(editing.rounds.map((round) => round.id));
    setShowForm(true);
  }, [editing]);

  const reset = () => {
    setEditing(null);
    setReference("");
    setText("");
    setInfoSlide("");
    setRoundIds([]);
  };

  const submit = async () => {
    await run("motion", async () => {
      await api.post(`/api/instances/${instanceId}/motions`, {
        ...(editing ? { motionId: editing.id } : {}),
        reference,
        text,
        infoSlide,
        roundIds,
      });
      motions.refresh();
      reset();
      setShowForm(false);
      return "Motion saved. Release it for a round when you want the public to see it.";
    });
  };

  const release = async (round: RoundInfo, mode: "motions" | "info" | "none") => {
    await run(`release-${round.id}`, async () => {
      await api.post(`/api/instances/${instanceId}/motions/release`, { roundId: round.id, mode });
      motions.refresh();
      return mode === "motions"
        ? `${round.name}: motions are now public.`
        : mode === "info"
          ? `${round.name}: info slides are public; the motion text is not.`
          : `${round.name}: motions are no longer public.`;
    });
  };

  const remove = async (motion: MotionInfo) => {
    await run(`delete-${motion.id}`, async () => {
      await api.del(`/api/instances/${instanceId}/motions/${motion.id}`);
      motions.refresh();
      setDeleteTarget(null);
      return `Deleted “${motion.reference}”.`;
    });
  };

  const motionPage = publicPages.find((page) => page.path.endsWith("/motions/"));

  return (
    <div className="space-y-4">
      <Card
        title="Motions"
        actions={
          canManage ? (
            <Button
              size="sm"
              onClick={() => {
                reset();
                setShowForm((open) => !open);
              }}
            >
              <Plus className="h-4 w-4" />
              Add motion
            </Button>
          ) : null
        }
      >
        {showForm && canManage && (
          <div className="mb-4 space-y-3 rounded-md border border-line bg-ink-900/50 p-3">
            <Field label="Reference">
              <Input value={reference} onChange={(event) => setReference(event.target.value)} placeholder="THW ban social media" maxLength={100} />
            </Field>
            <Field label="Motion text">
              <TextArea
                value={text}
                onChange={(event) => setText(event.target.value)}
                rows={2}
                maxLength={500}
                placeholder="This House would ban social media for under-16s"
              />
            </Field>
            <Field label="Info slide" hint="Optional. Short text, or simple HTML.">
              <TextArea value={infoSlide} onChange={(event) => setInfoSlide(event.target.value)} rows={3} maxLength={20000} />
            </Field>
            <div>
              <div className="label-caps mb-1.5">Rounds</div>
              {rounds.length === 0 ? (
                <p className="text-sm text-haze">Create a round first.</p>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {rounds.map((round) => {
                    const selected = roundIds.includes(round.id);
                    return (
                      <button
                        key={round.id}
                        type="button"
                        aria-pressed={selected}
                        onClick={() =>
                          setRoundIds((current) =>
                            current.includes(round.id) ? current.filter((value) => value !== round.id) : [...current, round.id],
                          )
                        }
                        className={`rounded-md border px-2.5 py-1.5 text-xs ${
                          selected ? "border-accent/50 bg-signal/15 text-mist" : "border-line-strong bg-ink-850 text-haze"
                        }`}
                      >
                        {round.name}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  reset();
                  setShowForm(false);
                }}
              >
                Cancel
              </Button>
              <Button size="sm" onClick={() => void submit()} disabled={busy === "motion" || !reference.trim() || !text.trim()}>
                {busy === "motion" ? "Saving…" : editing ? "Save changes" : "Add motion"}
              </Button>
            </div>
          </div>
        )}

        {motions.loading && !motions.data && <Spinner label="Reading motions…" />}
        {motions.error && <ErrorBanner message={motions.error} />}
        {!motions.loading && list.length === 0 && (
          <EmptyState
            title="No motions yet"
            body="Add the motion and its info slide here. You can publish it to the public motions page when the round starts."
          />
        )}

        <div className="space-y-2">
          {list.map((motion) => (
            <div key={motion.id} className="rounded-md border border-line bg-ink-900/40 p-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-sm font-medium text-mist">{motion.reference}</div>
                  <p className="mt-0.5 break-words text-sm text-haze">{motion.text}</p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {motion.rounds.map((round) => (
                    <Badge key={round.id} tone="neutral">
                      {round.name}
                    </Badge>
                  ))}
                  {motion.infoSlide.trim() !== "" && <Badge tone="info">Info slide</Badge>}
                </div>
              </div>
              {motion.infoSlide.trim() !== "" && (
                <details className="mt-2">
                  <summary className="cursor-pointer text-xs text-haze">Show info slide</summary>
                  <p className="mt-1 whitespace-pre-wrap break-words text-sm text-haze">{motion.infoSlide.replace(/<[^>]+>/g, " ").trim()}</p>
                </details>
              )}
              {canManage && (
                <div className="mt-2 flex flex-wrap gap-2">
                  <Button size="sm" variant="secondary" onClick={() => setEditing(motion)}>
                    Edit
                  </Button>
                  <Button size="sm" variant="danger" onClick={() => setDeleteTarget(motion)} disabled={busy === `delete-${motion.id}`}>
                    {busy === `delete-${motion.id}` ? "Deleting…" : "Delete"}
                  </Button>
                </div>
              )}
            </div>
          ))}
        </div>
      </Card>

      <Card title="Public motions page">
        <div className="space-y-3">
          {!overview.publicMotionsEnabled && (
            <p className="text-sm text-haze">
              The public motions page is turned off for this tournament. Turn it on in Tabbycat’s public settings, or the link
              will show “not found”.
            </p>
          )}
          {motionPage && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-ink-900/50 px-3 py-2 text-sm">
              <span className="text-haze">Page status</span>
              <span className={motionPage.status >= 500 ? "text-rose-500" : "text-mist"}>
                HTTP {motionPage.status}
                {motionPage.error ? ` — ${motionPage.error}` : " — working"}
              </span>
            </div>
          )}
          <a
            href={`${instanceUrl}motions/`}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 text-sm text-accent hover:text-accent-hover"
          >
            <ExternalLink className="h-4 w-4" />
            Open the public motions page
          </a>
          <div className="space-y-2 border-t border-line pt-3">
            {(rounds.length > 0 ? rounds : []).map((round) => (
              <div key={round.id} className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 text-sm">
                  <span className="text-mist">{round.name}</span>
                  <span className="ml-2 text-xs text-haze">
                    {round.motionsReleased === "motions"
                      ? "motions public"
                      : round.motionsReleased === "info"
                        ? "info slides public"
                        : "not public"}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <Button size="sm" variant="secondary" onClick={() => void release(round, "motions")} disabled={!canManage || busy === `release-${round.id}`}>
                    Publish motions
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => void release(round, "info")} disabled={!canManage || busy === `release-${round.id}`}>
                    Info slides only
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => void release(round, "none")} disabled={!canManage || busy === `release-${round.id}`}>
                    Hide
                  </Button>
                </div>
              </div>
            ))}
            {rounds.length === 0 && <p className="text-sm text-haze">Add a round before publishing motions.</p>}
          </div>
        </div>
      </Card>

      {deleteTarget && (
        <ConfirmDialog
          title={`Delete “${deleteTarget.reference}”?`}
          danger
          busy={busy === `delete-${deleteTarget.id}`}
          confirmLabel="Delete motion"
          body={
            <>
              <p>This removes the motion and its info slide from the tournament.</p>
              <p className="mt-2">This cannot be undone.</p>
            </>
          }
          onCancel={() => setDeleteTarget(null)}
          onConfirm={() => void remove(deleteTarget)}
        />
      )}
    </div>
  );
}

function RoundsPanel({
  instanceId,
  overview,
  run,
  busy,
  canManage,
}: {
  instanceId: string;
  overview: Overview;
  run: (key: string, call: () => Promise<string>) => Promise<void>;
  busy: string | null;
  canManage: boolean;
}) {
  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState("");
  const [abbreviation, setAbbreviation] = useState("");
  const [seq, setSeq] = useState(overview.rounds.length + 1);
  const [stage, setStage] = useState<"preliminary" | "elimination">("preliminary");
  const [drawType, setDrawType] = useState("power_paired");

  const rounds = overview.rounds;
  const nextSeq = useMemo(() => Math.max(0, ...rounds.map((round) => round.seq)) + 1, [rounds]);

  const addRound = async () => {
    await run("round", async () => {
      await api.post(`/api/instances/${instanceId}/rounds`, {
        name: name || `Round ${seq}`,
        abbreviation: abbreviation || `R${seq}`,
        seq,
        stage,
        drawType,
      });
      setShowForm(false);
      setName("");
      setAbbreviation("");
      return "Round saved.";
    });
  };

  const availability = async (round: RoundInfo) => {
    await run(`avail-${round.id}`, async () => {
      const result = await api.post<{ round: RoundInfo }>(`/api/instances/${instanceId}/rounds/availability`, {
        roundId: round.id,
        mode: "all",
      });
      return `Everyone is marked available for ${result.round.name}: ${result.round.availableTeams} teams, ${result.round.availableAdjudicators} adjudicators, ${result.round.availableVenues} venues.`;
    });
  };

  const draw = async (round: RoundInfo, action: "create" | "publish") => {
    await run(`${action}-${round.id}`, async () => {
      const result = await api.post<{ debates?: number; teamsInDraw?: number }>(`/api/instances/${instanceId}/draw`, {
        roundId: round.id,
        action,
      });
      return action === "create"
        ? `Draft draw made for ${round.name}: ${result.debates} debates, ${result.teamsInDraw} teams. Check it, then publish.`
        : `The ${round.name} draw is published.`;
    });
  };

  return (
    <div className="space-y-4">
      <Card
        title="Rounds"
        actions={
          canManage ? (
            <Button
              size="sm"
              onClick={() => {
                setSeq(nextSeq);
                setName(`Round ${nextSeq}`);
                setAbbreviation(`R${nextSeq}`);
                setShowForm((open) => !open);
              }}
            >
              <Plus className="h-4 w-4" />
              Add round
            </Button>
          ) : null
        }
      >
        {showForm && canManage && (
          <div className="mb-4 grid gap-3 rounded-md border border-line bg-ink-900/50 p-3 sm:grid-cols-2">
            <Field label="Name">
              <Input value={name} onChange={(event) => setName(event.target.value)} maxLength={40} />
            </Field>
            <Field label="Abbreviation">
              <Input value={abbreviation} onChange={(event) => setAbbreviation(event.target.value)} maxLength={10} />
            </Field>
            <Field label="Number">
              <Input type="number" min={1} max={100} value={seq} onChange={(event) => setSeq(Number(event.target.value))} />
            </Field>
            <Field label="Type">
              <select
                className="w-full rounded-md border border-line-strong bg-ink-900 px-3 py-2 text-sm text-mist"
                value={stage === "elimination" ? "elimination" : drawType}
                onChange={(event) => {
                  const value = event.target.value;
                  if (value === "elimination") {
                    setStage("elimination");
                    setDrawType("elimination");
                  } else {
                    setStage("preliminary");
                    setDrawType(value);
                  }
                }}
              >
                <option value="power_paired">Preliminary — power-paired</option>
                <option value="random">Preliminary — random</option>
                <option value="round_robin">Preliminary — round robin</option>
                <option value="seeded">Preliminary — seeded</option>
                <option value="elimination">Elimination round</option>
              </select>
            </Field>
            <div className="flex justify-end gap-2 sm:col-span-2">
              <Button size="sm" variant="secondary" onClick={() => setShowForm(false)}>
                Cancel
              </Button>
              <Button size="sm" onClick={() => void addRound()} disabled={busy === "round"}>
                {busy === "round" ? "Saving…" : "Save round"}
              </Button>
            </div>
          </div>
        )}

        {rounds.length === 0 ? (
          <EmptyState title="No rounds yet" body="Add the rounds for this tournament. Each one gets a draw later." />
        ) : (
          <div className="space-y-2">
            {rounds.map((round) => (
              <div key={round.id} className="rounded-md border border-line bg-ink-900/40 p-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-mist">
                      {round.name} <span className="text-xs text-haze">({round.abbreviation})</span>
                    </div>
                    <div className="mt-0.5 text-xs text-haze">
                      {round.drawType || "no draw type"} · {round.debateCount} debate(s) · {round.availableTeams} team(s) available
                      {round.availableAdjudicators === 0 ? " · no adjudicator available" : ""}
                    </div>
                  </div>
                  <Badge
                    tone={
                      round.drawStatus === "released"
                        ? "success"
                        : round.drawStatus === "draft" || round.drawStatus === "confirmed"
                          ? "info"
                          : "neutral"
                    }
                  >
                    {round.drawStatus === "none" ? "No draw" : round.drawStatus === "released" ? "Draw published" : "Draft draw"}
                  </Badge>
                </div>
                {canManage && (
                  <div className="mt-2 flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => void availability(round)}
                      disabled={busy === `avail-${round.id}` || round.drawStatus !== "none"}
                    >
                      Mark everyone available
                    </Button>
                    <Button
                      size="sm"
                      onClick={() => void draw(round, "create")}
                      disabled={busy === `create-${round.id}` || round.drawStatus !== "none"}
                    >
                      {busy === `create-${round.id}` ? "Making draw…" : "Make draw"}
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => void draw(round, "publish")}
                      disabled={busy === `publish-${round.id}` || round.debateCount === 0 || round.drawStatus === "released"}
                    >
                      Publish draw
                    </Button>
                  </div>
                )}
                {round.drawStatus === "none" && round.availableTeams < 2 && (
                  <p className="mt-2 text-xs text-amber-500">
                    A draw needs at least two available teams. Mark everyone available, or add teams first.
                  </p>
                )}
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}

function ResultsPanel({ instanceId }: { instanceId: string }) {
  const standings = useApi<Standings>(`/api/instances/${instanceId}/standings`, { pollMs: 60000 });
  return (
    <Card title="Standings" actions={<span className="text-xs text-haze">Confirmed ballots only</span>}>
      {standings.loading && !standings.data && <Spinner label="Reading results…" />}
      {standings.error && <ErrorBanner message={standings.error} />}
      {standings.data && standings.data.standings.length === 0 && (
        <EmptyState
          title="No confirmed results yet"
          body="Enter and confirm ballots in Tabbycat. Standings appear here when results are confirmed."
        />
      )}
      {standings.data && standings.data.standings.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-line text-left text-xs text-haze">
                <th className="py-1.5 pr-2 font-medium">#</th>
                <th className="py-1.5 pr-2 font-medium">Team</th>
                <th className="py-1.5 pr-2 font-medium">Institution</th>
                <th className="py-1.5 pr-2 text-right font-medium">Points</th>
                <th className="py-1.5 text-right font-medium">Wins</th>
              </tr>
            </thead>
            <tbody>
              {standings.data.standings.map((row, index) => (
                <tr key={`${row.team}-${index}`} className="border-b border-line/50">
                  <td className="py-1.5 pr-2 text-haze">{index + 1}</td>
                  <td className="py-1.5 pr-2 text-mist">{row.team}</td>
                  <td className="py-1.5 pr-2 text-haze">{row.institution || "—"}</td>
                  <td className="py-1.5 pr-2 text-right text-mist">{row.points}</td>
                  <td className="py-1.5 text-right text-haze">{row.wins}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
