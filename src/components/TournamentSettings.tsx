import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Info,
  RotateCcw,
  Search,
  Settings2,
  XCircle,
} from "lucide-react";
import { api, ApiError, useApi, useJob } from "../lib/api";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorBanner,
  Input,
  Select,
  Spinner,
  SuccessBanner,
  TextArea,
} from "./ui";
import { JobProgress } from "./JobProgress";
import {
  coercePreferenceValue,
  formatPreferenceValue,
  preferenceValueMap,
  validatePreferenceChanges,
  validatePreferenceRelationships,
  validateTournamentName,
  type PreferenceIssue,
  type PreferenceMeta,
  type TournamentConfig,
} from "../shared/preferences";
import type { InstanceDto, SetupRequestDto, ValidationReport } from "../shared/types";

type DraftValue = string | boolean | string[];

/** One editable control, rendered from what the instance itself reports. */
function PreferenceControl({
  meta,
  raw,
  onChange,
  invalid,
  describedBy,
}: {
  meta: PreferenceMeta;
  raw: DraftValue;
  onChange: (value: DraftValue) => void;
  invalid: boolean;
  describedBy: string;
}) {
  const common = {
    id: `pref-${meta.key}`,
    "aria-describedby": describedBy,
    "aria-invalid": invalid || undefined,
  };

  if (meta.type === "boolean") {
    return (
      <Select
        {...common}
        value={raw === true ? "true" : "false"}
        onChange={(event) => onChange(event.target.value === "true")}
      >
        <option value="true">Yes</option>
        <option value="false">No</option>
      </Select>
    );
  }

  if (meta.type === "choice") {
    const current = typeof raw === "string" ? raw : "";
    const options = meta.choices ?? [];
    return (
      <Select {...common} value={current} onChange={(event) => onChange(event.target.value)}>
        <option value="">Choose…</option>
        {options.map((choice) => (
          <option key={choice.value} value={choice.value}>
            {choice.label}
          </option>
        ))}
      </Select>
    );
  }

  if (meta.type === "multiple_choice") {
    const selected = Array.isArray(raw) ? raw : [];
    const options = meta.choices ?? [];
    return (
      <div className="space-y-1.5" id={common.id} aria-describedby={describedBy}>
        {meta.limit !== null && (
          <div className="text-xs text-haze">
            Choose up to {meta.limit} in order of importance; leave the rest unset.
          </div>
        )}
        <div className="flex flex-wrap gap-1.5">
          {options.map((choice) => {
            const active = selected.includes(choice.value);
            const position = selected.indexOf(choice.value);
            return (
              <button
                key={choice.value}
                type="button"
                aria-pressed={active}
                onClick={() =>
                  onChange(
                    active
                      ? selected.filter((value) => value !== choice.value)
                      : [...selected, choice.value],
                  )
                }
                className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs transition-colors ${
                  active
                    ? "border-signal-hover bg-signal/20 text-mist"
                    : "border-line-strong bg-ink-900 text-haze hover:text-mist"
                }`}
              >
                {active && position >= 0 && (
                  <span className="grid h-4 w-4 place-items-center rounded-full bg-signal text-[10px] font-semibold text-on-signal">
                    {position + 1}
                  </span>
                )}
                {choice.label}
              </button>
            );
          })}
        </div>
        <div className="text-xs text-haze">
          {selected.length === 0 ? "Nothing selected" : `${selected.length} selected`}
        </div>
      </div>
    );
  }

  if (meta.type === "long_string") {
    return (
      <TextArea
        {...common}
        rows={4}
        value={typeof raw === "string" ? raw : ""}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  }

  const text = typeof raw === "string" ? raw : String(raw ?? "");
  return (
    <Input
      {...common}
      type={meta.type === "integer" || meta.type === "float" ? "number" : "text"}
      inputMode={
        meta.type === "decimal" ? "decimal" : meta.type === "integer" ? "numeric" : undefined
      }
      step={meta.type === "decimal" || meta.type === "float" ? "any" : undefined}
      value={text}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

function initialDraftValue(meta: PreferenceMeta): DraftValue {
  if (meta.type === "boolean") return Boolean(meta.value);
  if (meta.type === "multiple_choice") {
    return Array.isArray(meta.value) ? meta.value.map((value) => String(value)) : [];
  }
  return formatPreferenceValue(meta, meta.value);
}

/**
 * Manage a tournament's own settings through Lintel.
 *
 * Everything shown here comes from the instance: the labels, help text and
 * allowed options are the ones the installed Tabbycat version defines, and the
 * current values are read from its database. Values are checked locally for
 * instant feedback, then re-checked inside the instance (Tabbycat's own
 * validators) before anything is written, in a single transaction that is
 * verified and rolled back if it does not stick.
 */
export function TournamentSettings({ instance }: { instance: InstanceDto }) {
  const endpoint = `/api/instances/${instance.id}/tournament-settings`;
  const settings = useApi<{ config: TournamentConfig }>(endpoint);

  const [config, setConfig] = useState<TournamentConfig | null>(null);
  const [draft, setDraft] = useState<Record<string, DraftValue>>({});
  const [name, setName] = useState("");
  const [shortName, setShortName] = useState("");
  const [query, setQuery] = useState("");
  const [openSections, setOpenSections] = useState<string[]>([]);
  const [phase, setPhase] = useState<"idle" | "reviewing" | "reviewed" | "saving">("idle");
  const [requestId, setRequestId] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [report, setReport] = useState<ValidationReport | null>(null);
  const [notice, setNotice] = useState<{ tone: "error" | "success" | "info"; message: string } | null>(null);
  const job = useJob(jobId);

  const applyLoadedConfig = (loaded: TournamentConfig) => {
    setConfig(loaded);
    setName(loaded.tournament.name);
    setShortName(loaded.tournament.shortName);
    setDraft({});
    setReport(null);
    setRequestId(null);
  };

  useEffect(() => {
    if (settings.data?.config) applyLoadedConfig(settings.data.config);
  }, [settings.data]);

  // The validate job tells us what the instance itself thinks of the changes.
  useEffect(() => {
    if (phase !== "reviewing" || !job.done || !requestId) return;
    void (async () => {
      try {
        const res = await api.get<{ request: SetupRequestDto }>(`/api/setup/requests/${requestId}`);
        setReport(res.request.validationReport);
        setPhase("reviewed");
        if (!res.request.validationReport?.ok) {
          setNotice({
            tone: "error",
            message: "Some values need fixing before this can be saved. The details are below each setting.",
          });
        }
      } catch (err) {
        setNotice({
          tone: "error",
          message: err instanceof ApiError ? err.message : "Could not load the check results.",
        });
        setPhase("idle");
      }
    })();
  }, [phase, job.done, requestId]);

  // The apply job reports whether the tournament accepted the new values.
  useEffect(() => {
    if (phase !== "saving" || !job.done) return;
    if (job.job?.status === "succeeded") {
      setNotice({ tone: "success", message: "Saved. The tournament is using the new settings now." });
      setPhase("idle");
      settings.refresh();
    } else {
      setNotice({
        tone: "error",
        message:
          job.job?.error ??
          "The changes were not saved. Nothing was altered; fix the reported problems and try again.",
      });
      setPhase("reviewed");
    }
  }, [phase, job.done, job.job?.status, job.job?.error]);

  const changes = useMemo(
    () => Object.entries(draft).map(([key, value]) => ({ key, value })),
    [draft],
  );

  const nameChanged = Boolean(config && name.trim() !== config.tournament.name);
  const shortNameChanged = Boolean(config && shortName.trim() !== config.tournament.shortName);

  const local = useMemo(() => {
    if (!config) return { ok: true, issues: [] as PreferenceIssue[], normalized: [] };
    const base = validatePreferenceChanges(config.preferences, changes);
    if (!base.ok) return { ok: false, issues: base.issues, normalized: [] };
    const relationships = validatePreferenceRelationships(
      base.normalized,
      preferenceValueMap(config),
    );
    return { ok: relationships.length === 0, issues: relationships, normalized: base.normalized };
  }, [config, changes]);

  const nameIssue = nameChanged ? validateTournamentName(name, "name") : null;
  const shortNameIssue = shortNameChanged ? validateTournamentName(shortName, "shortName") : null;
  const blockingLocal =
    !local.ok ||
    (nameIssue !== null && !nameIssue.ok) ||
    (shortNameIssue !== null && !shortNameIssue.ok);

  const fieldIssues = useMemo(() => {
    const map = new Map<string, string>();
    for (const issue of report?.issues ?? []) {
      if (issue.field && !map.has(issue.field)) map.set(issue.field, issue.message);
    }
    for (const issue of local.issues) {
      if (issue.field && !map.has(issue.field)) map.set(issue.field, issue.message);
    }
    if (nameIssue && !nameIssue.ok) map.set("name", nameIssue.message);
    if (shortNameIssue && !shortNameIssue.ok) map.set("shortName", shortNameIssue.message);
    return map;
  }, [report, local.issues, nameIssue, shortNameIssue]);

  const generalIssues = (report?.issues ?? []).filter((issue) => !issue.field);

  const setValue = (meta: PreferenceMeta, value: DraftValue) => {
    setDraft((previous) => {
      const next = { ...previous };
      const initial = initialDraftValue(meta);
      const unchanged = Array.isArray(initial)
        ? Array.isArray(value) && initial.join("\u0000") === value.join("\u0000")
        : initial === value;
      if (unchanged) delete next[meta.key];
      else next[meta.key] = value;
      return next;
    });
    setReport(null);
    setPhase("idle");
    setNotice(null);
  };

  const discard = () => {
    if (config) applyLoadedConfig(config);
    setNotice(null);
  };

  const review = async () => {
    setNotice(null);
    setReport(null);
    setPhase("reviewing");
    try {
      const created = await api.post<{ request: SetupRequestDto }>(
        `/api/instances/${instance.id}/setup/requests`,
        {
          kind: "configure",
          name: nameChanged ? name.trim() : undefined,
          shortName: shortNameChanged ? shortName.trim() : undefined,
          changes,
        },
      );
      setRequestId(created.request.id);
      const started = await api.post<{ job: { id: string } }>(
        `/api/setup/requests/${created.request.id}/validate`,
      );
      setJobId(started.job.id);
    } catch (err) {
      setNotice({
        tone: "error",
        message: err instanceof ApiError ? err.message : "Could not start the check.",
      });
      setPhase("idle");
    }
  };

  const save = async () => {
    if (!requestId) return;
    setNotice(null);
    setPhase("saving");
    try {
      const started = await api.post<{ job: { id: string } }>(
        `/api/setup/requests/${requestId}/apply`,
      );
      setJobId(started.job.id);
    } catch (err) {
      setNotice({
        tone: "error",
        message: err instanceof ApiError ? err.message : "Could not save the changes.",
      });
      setPhase("reviewed");
    }
  };

  if (settings.loading && !config) {
    return <Spinner label="Reading this tournament's settings…" />;
  }
  if (settings.error && !config) {
    return (
      <Card title="Tournament settings">
        <ErrorBanner message={settings.error} />
        <p className="mt-3 text-sm text-haze">
          Settings can only be read once the tournament has been deployed. If it is still deploying, wait for it to
          finish and reload this page.
        </p>
        <div className="mt-3">
          <Button variant="secondary" onClick={() => settings.refresh()}>
            Try again
          </Button>
        </div>
      </Card>
    );
  }
  if (!config) return null;

  const filter = query.trim().toLowerCase();
  const matches = (meta: PreferenceMeta) =>
    filter === "" ||
    meta.label.toLowerCase().includes(filter) ||
    meta.help.toLowerCase().includes(filter) ||
    meta.key.toLowerCase().includes(filter) ||
    meta.sectionLabel.toLowerCase().includes(filter);

  const visibleSections = config.sections
    .map((section) => ({ ...section, preferences: section.preferences.filter(matches) }))
    .filter((section) => section.preferences.length > 0);

  const changedCount = local.normalized.length;
  const isOpen = (sectionName: string) => filter !== "" || openSections.includes(sectionName);
  const toggleSection = (sectionName: string) =>
    setOpenSections((previous) =>
      previous.includes(sectionName)
        ? previous.filter((value) => value !== sectionName)
        : [...previous, sectionName],
    );

  return (
    <div className="space-y-4">
      {notice && (
        <div>
          {notice.tone === "error" ? (
            <ErrorBanner message={notice.message} />
          ) : notice.tone === "success" ? (
            <SuccessBanner message={notice.message} />
          ) : (
            <div className="flex items-start gap-2 rounded-md border border-info/30 bg-info/10 px-3 py-2 text-sm text-info">
              <Info className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{notice.message}</span>
            </div>
          )}
        </div>
      )}

      <Card
        title="Tournament details"
        actions={
          <Button size="sm" variant="secondary" onClick={() => settings.refresh()} disabled={phase !== "idle"}>
            <RotateCcw className="h-3.5 w-3.5" />
            Reload from tournament
          </Button>
        }
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label className="label-caps" htmlFor="tournament-name">
              Tournament name
            </label>
            <Input
              id="tournament-name"
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                setReport(null);
                setPhase("idle");
              }}
              aria-invalid={fieldIssues.has("name") || undefined}
              aria-describedby="tournament-name-help"
              maxLength={25}
            />
            <p className="text-xs text-haze" id="tournament-name-help">
              Shown to everyone who opens the tournament, e.g. “Northern Open 2026”. Up to 25 characters.
            </p>
            {fieldIssues.has("name") && (
              <p className="text-xs text-rose-500">{fieldIssues.get("name")}</p>
            )}
          </div>
          <div className="space-y-1.5">
            <label className="label-caps" htmlFor="tournament-short-name">
              Short name <span className="text-faint">(optional)</span>
            </label>
            <Input
              id="tournament-short-name"
              value={shortName}
              onChange={(event) => {
                setShortName(event.target.value);
                setReport(null);
                setPhase("idle");
              }}
              aria-invalid={fieldIssues.has("shortName") || undefined}
              aria-describedby="tournament-short-name-help"
            />
            <p className="text-xs text-haze" id="tournament-short-name-help">
              Used in the tournament's menu bar, e.g. “Northern 26”. Up to 25 characters.
            </p>
            {fieldIssues.has("shortName") && (
              <p className="text-xs text-rose-500">{fieldIssues.get("shortName")}</p>
            )}
          </div>
        </div>
      </Card>

      {generalIssues.length > 0 && (
        <div className="rounded-md border border-rose-600/40 bg-rose-600/10 p-3">
          {generalIssues.map((issue, index) => (
            <p key={index} className="text-sm text-rose-500">
              {issue.message}
            </p>
          ))}
        </div>
      )}

      <Card
        title={`Tournament settings (${config.preferences.length})`}
        actions={
          <div className="flex items-center gap-2">
            <div className="relative hidden sm:block">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-haze" />
              <Input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search settings…"
                className="w-52 pl-8"
                aria-label="Search settings"
              />
            </div>
            {changedCount > 0 && <Badge tone="warning">{changedCount} changed</Badge>}
          </div>
        }
      >
        <div className="mb-3 sm:hidden">
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search settings…"
            aria-label="Search settings"
          />
        </div>

        {visibleSections.length === 0 && (
          <EmptyState
            title="No settings match that search"
            body="Try a different word, or clear the search box to see every section."
          />
        )}

        <div className="space-y-2">
          {visibleSections.map((section) => {
            const open = isOpen(section.name);
            const sectionChanged = section.preferences.filter((meta) => meta.key in draft).length;
            return (
              <div key={section.name || "other"} className="rounded-lg border border-line">
                <button
                  type="button"
                  onClick={() => toggleSection(section.name)}
                  aria-expanded={open}
                  className="flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Settings2 className="h-3.5 w-3.5 shrink-0 text-accent" />
                    <span className="truncate text-sm font-medium text-mist">{section.label}</span>
                    <span className="shrink-0 text-xs text-faint">{section.preferences.length}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2">
                    {sectionChanged > 0 && <Badge tone="warning">{sectionChanged} changed</Badge>}
                    <ChevronDown
                      className={`h-4 w-4 text-haze transition-transform ${open ? "rotate-180" : ""}`}
                    />
                  </span>
                </button>

                {open && (
                  <div className="space-y-4 border-t border-line px-3 py-3">
                    {section.preferences.map((meta) => {
                      const raw = meta.key in draft ? draft[meta.key]! : initialDraftValue(meta);
                      const error = fieldIssues.get(meta.key);
                      const dirty = meta.key in draft;
                      const helpId = `help-${meta.key}`;
                      const localCheck = dirty ? coercePreferenceValue(meta, raw) : null;
                      return (
                        <div key={meta.key} className="space-y-1.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <label
                              className="text-sm font-medium text-mist"
                              htmlFor={`pref-${meta.key}`}
                            >
                              {meta.label}
                            </label>
                            {!meta.editable && <Badge tone="neutral">read-only here</Badge>}
                            {dirty && (
                              <Badge tone={error ? "danger" : "warning"}>
                                {error ? "needs fixing" : "changed"}
                              </Badge>
                            )}
                          </div>
                          {meta.help && (
                            <p className="text-xs leading-relaxed text-haze" id={helpId}>
                              {meta.help}
                            </p>
                          )}
                          {meta.editable ? (
                            <PreferenceControl
                              meta={meta}
                              raw={raw}
                              onChange={(value) => setValue(meta, value)}
                              invalid={Boolean(error) || (localCheck !== null && !localCheck.ok)}
                              describedBy={helpId}
                            />
                          ) : (
                            <div className="rounded-md border border-line bg-ink-900/60 px-3 py-2 text-xs text-haze">
                              This setting has to be changed inside the tournament itself.{" "}
                              <a
                                className="text-accent hover:text-accent-hover"
                                href={`${instance.url.replace(/\/$/, "/")}admin/`}
                                target="_blank"
                                rel="noreferrer"
                              >
                                Open the tournament
                              </a>
                              .
                            </div>
                          )}
                          {error && <p className="text-xs text-rose-500">{error}</p>}
                          {!error && localCheck !== null && !localCheck.ok && (
                            <p className="text-xs text-rose-500">{localCheck.message}</p>
                          )}
                          {dirty && (
                            <button
                              type="button"
                              className="text-xs text-haze underline-offset-2 hover:text-mist hover:underline"
                              onClick={() => setValue(meta, initialDraftValue(meta))}
                            >
                              Undo this change
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </Card>

      <Card title="Save your changes">
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            {changedCount === 0 && !nameChanged && !shortNameChanged ? (
              <span className="text-haze">Nothing has been changed yet.</span>
            ) : (
              <>
                {changedCount > 0 && (
                  <Badge tone="warning">
                    {changedCount} setting{changedCount === 1 ? "" : "s"} changed
                  </Badge>
                )}
                {nameChanged && <Badge tone="warning">name changed</Badge>}
                {shortNameChanged && <Badge tone="warning">short name changed</Badge>}
              </>
            )}
          </div>

          {phase === "reviewed" && report?.ok && (
            <div className="flex items-start gap-2 rounded-md border border-moss-600/40 bg-moss-600/10 px-3 py-2 text-sm text-moss-500">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                Checked against this tournament's Tabbycat: {report.normalizedChanges?.length ?? changedCount} setting
                {(report.normalizedChanges?.length ?? changedCount) === 1 ? "" : "s"} ready to save.
              </span>
            </div>
          )}
          {phase === "reviewed" && report && !report.ok && (
            <div className="flex items-start gap-2 rounded-md border border-rose-600/40 bg-rose-600/10 px-3 py-2 text-sm text-rose-500">
              <XCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>The tournament rejected at least one value. The reasons are shown next to each setting.</span>
            </div>
          )}

          <div className="flex flex-wrap gap-2">
            <Button
              onClick={() => void review()}
              disabled={
                phase !== "idle" ||
                blockingLocal ||
                (changedCount === 0 && !nameChanged && !shortNameChanged)
              }
            >
              {phase === "reviewing" ? "Checking…" : "Check my changes"}
            </Button>
            <Button
              variant="primary"
              onClick={() => void save()}
              disabled={phase !== "reviewed" || !report?.ok}
            >
              {phase === "saving" ? "Saving…" : "Save to tournament"}
            </Button>
            <Button variant="secondary" onClick={discard} disabled={phase !== "idle"}>
              Discard changes
            </Button>
          </div>

          {blockingLocal && (changedCount > 0 || nameChanged || shortNameChanged) && (
            <div className="flex items-start gap-2 text-xs text-amber-500">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>Fix the highlighted values to continue.</span>
            </div>
          )}
        </div>
      </Card>

      {(jobId || phase === "reviewing") && (
        <JobProgress
          jobId={jobId}
          title={phase === "saving" ? "Saving settings" : "Checking settings"}
          onDone={() => undefined}
        />
      )}
    </div>
  );
}
