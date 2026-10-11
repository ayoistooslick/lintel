import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { CheckCircle2, FileUp, Search, Settings2, Upload, XCircle } from "lucide-react";
import { api, ApiError, useApi, useJob } from "../lib/api";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorBanner,
  Field,
  Input,
  Select,
  Spinner,
  StatusPill,
  timeAgo,
} from "../components/ui";
import { JobProgress } from "../components/JobProgress";
import type { InstanceDto, JobDto, SetupRequestDto, ValidationReport } from "../shared/types";

export function SetupPage() {
  const [params, setParams] = useSearchParams();
  const instances = useApi<{ instances: InstanceDto[] }>("/api/instances");
  const list = useMemo(() => (instances.data?.instances ?? []).filter((i) => ["running", "stopped", "error"].includes(i.status)), [instances.data]);
  const selectedId = params.get("instance") ?? list[0]?.id ?? null;
  const instance = list.find((i) => i.id === selectedId) ?? null;

  const requests = useApi<{ requests: SetupRequestDto[] }>(selectedId ? `/api/instances/${selectedId}/setup/requests` : null, {
    pollMs: 5000,
  });

  const [tab, setTab] = useState<"configure" | "import">("configure");

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Setup</h1>
          <p className="mt-1 text-sm text-haze">
            Configure tournaments and import data using Tabbycat's own importer — validated before anything is applied.
          </p>
        </div>
        {list.length > 0 && (
          <div className="w-64">
            <Select
              value={selectedId ?? ""}
              onChange={(e) => setParams({ instance: e.target.value })}
              aria-label="Select instance"
            >
              {list.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.name} ({i.status})
                </option>
              ))}
            </Select>
          </div>
        )}
      </div>

      {instances.loading && <Spinner label="Loading instances…" />}
      {list.length === 0 && !instances.loading && (
        <EmptyState
          title="No instance available for setup"
          body="Deploy a Tabbycat instance from the Hosting page first, then return here to configure it or import tournament data."
        />
      )}

      {instance && (
        <>
          <div className="flex gap-1 rounded-lg border border-line bg-ink-900/60 p-1">
            {(
              [
                { id: "configure", label: "Configure tournament", icon: Settings2 },
                { id: "import", label: "Import CSV data", icon: FileUp },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                className={`flex flex-1 items-center justify-center gap-2 rounded-md px-3 py-2 text-sm transition-colors ${
                  tab === t.id ? "bg-ink-750 text-mist" : "text-haze hover:text-mist"
                }`}
              >
                <t.icon className="h-4 w-4" />
                {t.label}
              </button>
            ))}
          </div>

          {tab === "configure" ? <ConfigurePanel instance={instance} /> : <ImportPanel instance={instance} />}

          <Card title="Request history">
            {requests.loading && <Spinner label="Loading requests…" />}
            <div className="space-y-2">
              {(requests.data?.requests ?? []).slice(0, 10).map((req) => (
                <RequestRow key={req.id} request={req} />
              ))}
              {requests.data && requests.data.requests.length === 0 && (
                <div className="text-sm text-haze">No setup requests for this instance yet.</div>
              )}
            </div>
          </Card>
        </>
      )}
    </div>
  );
}

function RequestRow({ request }: { request: SetupRequestDto }) {
  const [open, setOpen] = useState(false);
  const report = request.validationReport;
  return (
    <div className="rounded-md border border-line bg-ink-900/50 px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <div className="flex items-center gap-2">
          <span className="capitalize">{request.kind}</span>
          <StatusPill status={request.status} />
          <span className="text-xs text-faint">{timeAgo(request.createdAt)}</span>
        </div>
        <div className="flex items-center gap-3">
          {report && (
            <button className="text-xs text-keystone-300 hover:text-keystone-500" onClick={() => setOpen((v) => !v)}>
              {open ? "Hide report" : "Validation report"}
            </button>
          )}
        </div>
      </div>
      {request.error && <div className="mt-1 text-xs text-rose-500">{request.error}</div>}
      {open && report && (
        <div className="mt-2 space-y-1 border-t border-line pt-2 text-xs">
          {report.files.length > 0 && (
            <div className="text-haze">
              Files: {report.files.map((f) => `${f.filename} (${f.rows} rows)`).join(", ")}
            </div>
          )}
          {report.issues.map((issue, idx) => (
            <div key={idx} className={issue.severity === "error" ? "text-rose-500" : "text-keystone-300"}>
              [{issue.severity}] {issue.file ?? ""} {issue.row ? `row ${issue.row}` : ""} {issue.message}
            </div>
          ))}
          {report.issues.length === 0 && <div className="text-moss-500">No issues found.</div>}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Configure
// ---------------------------------------------------------------------------

function ConfigurePanel({ instance }: { instance: InstanceDto }) {
  const [name, setName] = useState("");
  const [changes, setChanges] = useState<{ key: string; value: string }[]>([]);
  const [preferences, setPreferences] = useState<Record<string, unknown> | null>(null);
  const [filter, setFilter] = useState("");
  const [requestId, setRequestId] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [phase, setPhase] = useState<"idle" | "creating" | "validating" | "validated" | "applying">("idle");
  const [report, setReport] = useState<ValidationReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const job = useJob(jobId);

  const loadCurrent = async () => {
    setError(null);
    setPhase("creating");
    try {
      const created = await api.post<{ request: SetupRequestDto }>(`/api/instances/${instance.id}/setup/requests`, {
        kind: "configure",
        name: undefined,
        changes: [],
      });
      setRequestId(created.request.id);
      const started = await api.post<{ job: JobDto }>(`/api/setup/requests/${created.request.id}/validate`);
      setJobId(started.job.id);
      setPhase("validating");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to start validation");
      setPhase("idle");
    }
  };

  // When the validate job finishes, pull the report (and preferences).
  useEffect(() => {
    if (!job.done || !requestId || phase !== "validating") return;
    void (async () => {
      try {
        const res = await api.get<{ request: SetupRequestDto }>(`/api/setup/requests/${requestId}`);
        setReport(res.request.validationReport);
        if (res.request.validationReport?.preferences) {
          setPreferences(res.request.validationReport.preferences);
        }
        setPhase("validated");
        if (job.job?.status === "failed") setError(job.job.error ?? "Validation failed");
      } catch (err) {
        setError(err instanceof ApiError ? err.message : "Failed to load the validation report");
        setPhase("idle");
      }
    })();
  }, [job.done, job.job?.status, requestId, phase]);

  const validateChanges = async () => {
    setError(null);
    setReport(null);
    setPhase("creating");
    try {
      const created = await api.post<{ request: SetupRequestDto }>(`/api/instances/${instance.id}/setup/requests`, {
        kind: "configure",
        name: name || undefined,
        changes,
      });
      setRequestId(created.request.id);
      const started = await api.post<{ job: JobDto }>(`/api/setup/requests/${created.request.id}/validate`);
      setJobId(started.job.id);
      setPhase("validating");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to start validation");
      setPhase("idle");
    }
  };

  const apply = async () => {
    if (!requestId) return;
    setError(null);
    setPhase("applying");
    try {
      const started = await api.post<{ job: JobDto }>(`/api/setup/requests/${requestId}/apply`);
      setJobId(started.job.id);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to apply");
      setPhase("validated");
    }
  };

  useEffect(() => {
    if (phase === "applying" && job.done) {
      if (job.job?.status === "succeeded") setPhase("idle");
      else {
        setError(job.job?.error ?? "Apply failed");
        setPhase("validated");
      }
    }
  }, [phase, job.done, job.job?.status, job.job?.error]);

  const shownPreferences = preferences
    ? Object.entries(preferences).filter(([key]) => key.toLowerCase().includes(filter.toLowerCase()))
    : [];
  const changeFor = (key: string) => changes.find((c) => c.key === key);

  return (
    <div className="space-y-4">
      <Card
        title="Tournament configuration"
        actions={
          <Button variant="secondary" size="sm" onClick={() => void loadCurrent()} disabled={phase === "validating" || phase === "creating"}>
            Load current settings
          </Button>
        }
      >
        <div className="space-y-4">
          <ErrorBanner message={error} />
          <Field label="Tournament name" hint="Leave empty to keep the current name.">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={instance.name} />
          </Field>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="label-caps">Setting changes</span>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => setChanges((c) => [...c, { key: "", value: "" }])}
              >
                Add setting
              </Button>
            </div>
            {changes.map((change, idx) => (
              <div key={idx} className="flex gap-2">
                <Input
                  className="flex-1"
                  placeholder="preference key, e.g. tournament__competition"
                  value={change.key}
                  onChange={(e) =>
                    setChanges((c) => c.map((item, i) => (i === idx ? { ...item, key: e.target.value } : item)))
                  }
                />
                <Input
                  className="flex-1"
                  placeholder="value"
                  value={change.value}
                  onChange={(e) =>
                    setChanges((c) => c.map((item, i) => (i === idx ? { ...item, value: e.target.value } : item)))
                  }
                />
                <Button size="sm" variant="ghost" onClick={() => setChanges((c) => c.filter((_, i) => i !== idx))}>
                  Remove
                </Button>
              </div>
            ))}
            {changes.length === 0 && (
              <p className="text-xs text-haze">
                Load the current settings to browse known preferences, or add a key/value pair directly. Keys must exist on the
                instance — they are validated before anything is applied.
              </p>
            )}
          </div>

          <div className="flex gap-2">
            <Button onClick={() => void validateChanges()} disabled={phase === "validating" || phase === "creating"}>
              Validate changes
            </Button>
            <Button
              variant="primary"
              onClick={() => void apply()}
              disabled={phase !== "validated" || !report?.ok || job.job?.status === "running"}
            >
              Apply to tournament
            </Button>
          </div>

          {report && (
            <div className="rounded-md border border-line bg-ink-900/60 p-3 text-sm">
              <div className="mb-1 flex items-center gap-2">
                {report.ok ? (
                  <span className="inline-flex items-center gap-1.5 text-moss-500">
                    <CheckCircle2 className="h-4 w-4" /> Validation passed
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1.5 text-rose-500">
                    <XCircle className="h-4 w-4" /> Validation failed
                  </span>
                )}
              </div>
              {report.issues.map((issue, idx) => (
                <div key={idx} className={issue.severity === "error" ? "text-xs text-rose-500" : "text-xs text-keystone-300"}>
                  [{issue.severity}] {issue.field ? `${issue.field}: ` : ""}
                  {issue.message}
                </div>
              ))}
            </div>
          )}
        </div>
      </Card>

      {preferences && (
        <Card title={`Known preferences (${shownPreferences.length})`}>
          <div className="mb-3 flex items-center gap-2">
            <Search className="h-4 w-4 text-haze" />
            <Input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter preferences…"
              className="max-w-xs"
            />
          </div>
          <div className="mono max-h-96 space-y-1 overflow-y-auto pr-2 text-xs">
            {shownPreferences.map(([key, value]) => {
              const active = changeFor(key);
              return (
                <div key={key} className="flex items-center justify-between gap-3 rounded px-2 py-1 odd:bg-ink-900/40">
                  <span className="truncate text-haze">{key}</span>
                  <span className="flex items-center gap-2">
                    <span className="text-mist">{String(value)}</span>
                    {active && <Badge tone="warning">→ {active.value || "(empty)"}</Badge>}
                    <button
                      className="text-keystone-300 hover:text-keystone-500"
                      onClick={() =>
                        setChanges((c) =>
                          c.some((item) => item.key === key)
                            ? c.filter((item) => item.key !== key)
                            : [...c, { key, value: String(value) }],
                        )
                      }
                    >
                      {active ? "Revert" : "Edit"}
                    </button>
                  </span>
                </div>
              );
            })}
            {shownPreferences.length === 0 && <div className="text-haze">No preferences match the filter.</div>}
          </div>
        </Card>
      )}

      {jobId && (
        <JobProgress
          jobId={jobId}
          title={phase === "applying" ? "Applying configuration" : "Validating configuration"}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

function ImportPanel({ instance }: { instance: InstanceDto }) {
  const [uploads, setUploads] = useState<{ id: string; filename: string; kind: string; sizeBytes: number }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [requestId, setRequestId] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [phase, setPhase] = useState<"idle" | "validating" | "validated" | "applying">("idle");
  const [report, setReport] = useState<ValidationReport | null>(null);
  const job = useJob(jobId);

  const uploadFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setError(null);
    setBusy(true);
    try {
      for (const file of Array.from(files)) {
        const res = await api.upload<{ upload: { id: string; filename: string; kind: string; sizeBytes: number } }>(
          `/api/instances/${instance.id}/uploads`,
          file,
        );
        setUploads((prev) => [...prev.filter((u) => u.kind !== res.upload.kind), res.upload]);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Upload failed");
    } finally {
      setBusy(false);
    }
  };

  const validate = async () => {
    setError(null);
    setReport(null);
    try {
      const created = await api.post<{ request: SetupRequestDto }>(`/api/instances/${instance.id}/setup/requests`, {
        kind: "import",
        uploadIds: uploads.map((u) => u.id),
      });
      setRequestId(created.request.id);
      const started = await api.post<{ job: JobDto }>(`/api/setup/requests/${created.request.id}/validate`);
      setJobId(started.job.id);
      setPhase("validating");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not start validation");
    }
  };

  useEffect(() => {
    if (!job.done || !requestId || phase !== "validating") return;
    void (async () => {
      const res = await api.get<{ request: SetupRequestDto }>(`/api/setup/requests/${requestId}`);
      setReport(res.request.validationReport);
      setPhase("validated");
      if (job.job?.status === "failed") setError(job.job.error ?? "Validation failed");
    })();
  }, [job.done, requestId, phase]);

  const apply = async () => {
    if (!requestId) return;
    setError(null);
    setPhase("applying");
    try {
      const started = await api.post<{ job: JobDto }>(`/api/setup/requests/${requestId}/apply`);
      setJobId(started.job.id);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to apply");
      setPhase("validated");
    }
  };

  useEffect(() => {
    if (phase === "applying" && job.done) {
      setPhase(job.job?.status === "succeeded" ? "idle" : "validated");
      if (job.job?.status === "failed") setError(job.job.error ?? "Import failed");
    }
  }, [phase, job.done, job.job?.status, job.job?.error]);

  return (
    <div className="space-y-4">
      <Card title="Import tournament data (CSV)">
        <div className="space-y-4">
          <ErrorBanner message={error} />
          <p className="text-sm text-haze">
            Upload Tabbycat “anorak” CSV files, named after their content:{" "}
            <span className="mono text-xs">
              institutions.csv, teams.csv, speakers.csv, adjudicators.csv, venues.csv, rounds.csv, motions.csv, break_categories.csv
            </span>
            . Files are validated for required columns and cross-file references (institution codes, team names, round names) before
            the import is applied with Tabbycat's own importer. Existing data is preserved — the import skips duplicates, so it is
            safe to re-run.
          </p>
          <label className="flex cursor-pointer items-center justify-center gap-2 rounded-md border border-dashed border-line-strong bg-ink-900/40 px-4 py-6 text-sm text-haze hover:border-keystone-500/50 hover:text-mist">
            <Upload className="h-4 w-4" />
            {busy ? "Uploading…" : "Choose CSV files"}
            <input
              type="file"
              accept=".csv"
              multiple
              className="hidden"
              onChange={(e) => void uploadFiles(e.target.files)}
            />
          </label>
          {uploads.length > 0 && (
            <div className="space-y-1">
              {uploads.map((u) => (
                <div key={u.id} className="flex items-center justify-between rounded-md border border-line bg-ink-900/50 px-3 py-1.5 text-sm">
                  <span className="mono text-xs">{u.filename}</span>
                  <button
                    className="text-xs text-rose-500 hover:text-rose-400"
                    onClick={() => setUploads((prev) => prev.filter((item) => item.id !== u.id))}
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="flex gap-2">
            <Button onClick={() => void validate()} disabled={uploads.length === 0 || phase === "validating"}>
              Validate uploads
            </Button>
            <Button onClick={() => void apply()} disabled={phase !== "validated" || !report?.ok}>
              Apply import
            </Button>
          </div>
          {report && (
            <div className="rounded-md border border-line bg-ink-900/60 p-3 text-sm">
              <div className="mb-1 flex items-center gap-2">
                {report.ok ? (
                  <span className="inline-flex items-center gap-1.5 text-moss-500">
                    <CheckCircle2 className="h-4 w-4" /> Validation passed — {report.files.length} file(s),{" "}
                    {report.files.reduce((a, f) => a + f.rows, 0)} row(s)
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1.5 text-rose-500">
                    <XCircle className="h-4 w-4" /> Fix these errors before applying
                  </span>
                )}
              </div>
              <div className="max-h-56 space-y-0.5 overflow-y-auto">
                {report.issues.map((issue, idx) => (
                  <div key={idx} className={issue.severity === "error" ? "text-xs text-rose-500" : "text-xs text-keystone-300"}>
                    [{issue.severity}] {issue.file ? `${issue.file} ` : ""}
                    {issue.row ? `row ${issue.row}: ` : ""}
                    {issue.message}
                  </div>
                ))}
                {report.issues.length === 0 && <div className="text-xs text-moss-500">No issues found.</div>}
              </div>
            </div>
          )}
        </div>
      </Card>

      {jobId && (
        <JobProgress jobId={jobId} title={phase === "applying" ? "Importing data" : "Validating data"} />
      )}
    </div>
  );
}
