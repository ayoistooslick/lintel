import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { CheckCircle2, FileUp, Settings2, Upload, XCircle } from "lucide-react";
import { api, ApiError, useApi, useJob } from "../lib/api";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorBanner,
  Select,
  Spinner,
  StatusPill,
  timeAgo,
} from "../components/ui";
import { JobProgress } from "../components/JobProgress";
import { TournamentSettings } from "../components/TournamentSettings";
import type { InstanceDto, JobDto, SetupRequestDto, ValidationReport } from "../shared/types";

const READY_STATUSES = ["running", "stopped", "error"];

export function SetupPage() {
  const [params, setParams] = useSearchParams();
  const instances = useApi<{ instances: InstanceDto[] }>("/api/instances", { pollMs: 8000 });
  const list = useMemo(
    () => (instances.data?.instances ?? []).filter((i) => READY_STATUSES.includes(i.status)),
    [instances.data],
  );
  const requested = params.get("instance");
  const selectedId = requested && list.some((i) => i.id === requested) ? requested : (list[0]?.id ?? null);
  const instance = list.find((i) => i.id === selectedId) ?? null;

  const requests = useApi<{ requests: SetupRequestDto[] }>(
    selectedId ? `/api/instances/${selectedId}/setup/requests` : null,
    { pollMs: 8000 },
  );

  const [tab, setTab] = useState<"settings" | "import">("settings");

  // Keep the selected tournament in the URL so a link can point at it.
  useEffect(() => {
    if (instance && requested !== instance.id) {
      setParams({ instance: instance.id }, { replace: true });
    }
  }, [instance, requested, setParams]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight text-mist">Setup</h1>
          <p className="mt-1 text-sm text-haze">
            Change how your tournament works, or add teams, speakers and motions from a CSV file. You can also do all
            of this inside Tabbycat.
          </p>
        </div>
        {list.length > 0 && (
          <div className="w-full sm:w-64">
            <label className="label-caps mb-1 block" htmlFor="setup-instance">
              Tournament
            </label>
            <Select
              id="setup-instance"
              value={selectedId ?? ""}
              onChange={(event) => setParams({ instance: event.target.value })}
            >
              {list.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} ({item.status})
                </option>
              ))}
            </Select>
          </div>
        )}
      </div>

      {instances.loading && <Spinner label="Loading tournaments…" />}
      {instances.error && <ErrorBanner message={instances.error} />}

      {!instances.loading && list.length === 0 && (
        <EmptyState
          title="No tournament is ready for setup yet"
          body="Create a tournament first. When it finishes starting, you can change its settings and add data from here."
          action={
            <Link
              to="/hosting"
              className="inline-flex items-center rounded-md border border-primary bg-primary px-3.5 py-2 text-sm font-medium text-on-primary hover:bg-primary-hover"
            >
              Go to your tournaments
            </Link>
          }
        />
      )}

      {instance && (
        <>
          <div className="flex gap-1 rounded-lg border border-line bg-ink-900/60 p-1">
            {(
              [
                { id: "settings", label: "Settings", icon: Settings2 },
                { id: "import", label: "Add data from a file", icon: FileUp },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                aria-pressed={tab === item.id}
                className={`flex min-w-0 flex-1 items-center justify-center gap-2 rounded-md px-3 py-2 text-sm transition-colors ${
                  tab === item.id ? "bg-signal/15 text-mist" : "text-haze hover:text-mist"
                }`}
              >
                <item.icon className="h-4 w-4 shrink-0" />
                <span className="truncate">{item.label}</span>
              </button>
            ))}
          </div>

          {/*
            Both panels stay mounted and are only hidden, so switching tabs
            never silently discards changes the user has already typed.
          */}
          <div className={tab === "settings" ? undefined : "hidden"} aria-hidden={tab !== "settings"}>
            <TournamentSettings instance={instance} />
          </div>
          <div className={tab === "import" ? undefined : "hidden"} aria-hidden={tab !== "import"}>
            <ImportPanel instance={instance} />
          </div>

          <Card title="Setup history" className="tight">
            {requests.loading && <Spinner label="Loading history…" />}
            <div className="space-y-2">
              {(requests.data?.requests ?? []).slice(0, 10).map((request) => (
                <RequestRow key={request.id} request={request} />
              ))}
              {requests.data && requests.data.requests.length === 0 && (
                <div className="text-sm text-haze">
                  Nothing yet. Changes you check or imports you run will be listed here.
                </div>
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
  const errors = (report?.issues ?? []).filter((issue) => issue.severity === "error");
  const warnings = (report?.issues ?? []).filter((issue) => issue.severity === "warning");
  const label = request.kind === "configure" ? "Settings change" : "Data import";

  return (
    <div className="rounded-md border border-line bg-ink-900/50 px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-mist">{label}</span>
          <StatusPill status={request.status} />
          {errors.length > 0 && <Badge tone="danger">{errors.length} problem(s)</Badge>}
          {errors.length === 0 && warnings.length > 0 && <Badge tone="warning">{warnings.length} note(s)</Badge>}
          <span className="text-xs text-faint">{timeAgo(request.createdAt)}</span>
        </div>
        {(report || request.error) && (
          <button
            type="button"
            className="text-xs text-accent hover:text-accent-hover"
            onClick={() => setOpen((value) => !value)}
            aria-expanded={open}
          >
            {open ? "Hide details" : "Show details"}
          </button>
        )}
      </div>
      {request.error && <div className="mt-1 text-xs text-rose-500">{request.error}</div>}
      {open && report && (
        <div className="mt-2 space-y-1 border-t border-line pt-2 text-xs">
          {report.files.length > 0 && (
            <div className="text-haze">
              Files: {report.files.map((file) => `${file.filename} (${file.rows} rows)`).join(", ")}
            </div>
          )}
          {report.issues.map((issue, index) => (
            <div
              key={index}
              className={issue.severity === "error" ? "text-rose-500" : "text-amber-500"}
            >
              {issue.file ? `${issue.file} ` : ""}
              {issue.field ? `${issue.field}: ` : ""}
              {issue.row ? `row ${issue.row}: ` : ""}
              {issue.message}
            </div>
          ))}
          {report.issues.length === 0 && <div className="text-moss-500">No problems found.</div>}
          {report.importRun?.files && report.importRun.files.length > 0 && (
            <div className="border-t border-line pt-1 text-haze">
              Tabbycat created:{" "}
              {report.importRun.files
                .map((file) => `${file.kind} ${file.created}${file.skipped ? ` (${file.skipped} already present)` : ""}`)
                .join(", ")}
            </div>
          )}
          {report.importRun && !report.importRun.authoritative && report.importRun.note && (
            <div className="text-amber-500">{report.importRun.note}</div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// CSV import
// ---------------------------------------------------------------------------

interface UploadInfo {
  id: string;
  filename: string;
  kind: string;
  sizeBytes: number;
}

function ImportPanel({ instance }: { instance: InstanceDto }) {
  const [uploads, setUploads] = useState<UploadInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [requestId, setRequestId] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [phase, setPhase] = useState<"idle" | "validating" | "validated" | "applying">("idle");
  const [report, setReport] = useState<ValidationReport | null>(null);
  const job = useJob(jobId);
  const catalogue = useApi<{ items: string[]; notes: Record<string, string> }>("/api/setup/items");

  const uploadFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    const rejected: string[] = [];
    try {
      for (const file of Array.from(files)) {
        try {
          const res = await api.upload<{ upload: UploadInfo }>(
            `/api/instances/${instance.id}/uploads`,
            file,
          );
          setUploads((previous) => [
            ...previous.filter((item) => item.kind !== res.upload.kind),
            res.upload,
          ]);
        } catch (err) {
          rejected.push(`${file.name}: ${err instanceof ApiError ? err.message : "upload failed"}`);
        }
      }
      if (rejected.length > 0) setError(rejected.join(" "));
    } finally {
      setBusy(false);
    }
  };

  const removeUpload = async (upload: UploadInfo) => {
    setError(null);
    setUploads((previous) => previous.filter((item) => item.id !== upload.id));
    try {
      await api.del(`/api/uploads/${upload.id}`);
    } catch (err) {
      setError(
        `Could not delete ${upload.filename}: ${err instanceof ApiError ? err.message : "unknown error"}`,
      );
    }
  };

  const validate = async () => {
    setError(null);
    setNotice(null);
    setReport(null);
    try {
      const created = await api.post<{ request: SetupRequestDto }>(
        `/api/instances/${instance.id}/setup/requests`,
        { kind: "import", uploadIds: uploads.map((upload) => upload.id) },
      );
      setRequestId(created.request.id);
      const started = await api.post<{ job: JobDto }>(`/api/setup/requests/${created.request.id}/validate`);
      setJobId(started.job.id);
      setPhase("validating");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not start the check.");
    }
  };

  useEffect(() => {
    if (!job.done || !requestId || phase !== "validating") return;
    void (async () => {
      try {
        const res = await api.get<{ request: SetupRequestDto }>(`/api/setup/requests/${requestId}`);
        setReport(res.request.validationReport);
        setPhase("validated");
      } catch (err) {
        setError(err instanceof ApiError ? err.message : "Could not load the check results.");
        setPhase("idle");
      }
    })();
  }, [job.done, requestId, phase]);

  const apply = async () => {
    if (!requestId) return;
    setError(null);
    try {
      const started = await api.post<{ job: JobDto }>(`/api/setup/requests/${requestId}/apply`);
      setJobId(started.job.id);
      setPhase("applying");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not start the import.");
      setPhase("validated");
    }
  };

  useEffect(() => {
    if (phase !== "applying" || !job.done) return;
    if (job.job?.status === "succeeded") {
      setNotice("Imported. Your tournament now has this data.");
      setPhase("idle");
      setUploads([]);
      setReport(null);
      setRequestId(null);
    } else {
      setError(job.job?.error ?? "The import did not finish. Your existing data is unchanged.");
      setPhase("validated");
    }
  }, [phase, job.done, job.job?.status, job.job?.error]);

  return (
    <div className="space-y-4">
      <Card title="Add data from a CSV file">
        <div className="space-y-4">
          <ErrorBanner message={error} />
          {notice && <div className="break-words rounded-md border border-moss-600/40 bg-moss-600/10 px-3 py-2 text-sm text-moss-500">{notice}</div>}

          <p className="text-sm leading-relaxed text-haze">
            Add your tournament's information one file at a time. A file needs a first row of column headings; Lintel
            recognises institutions, teams, speakers, adjudicators, venues, rounds and motions from those headings, and
            you can also name the file after its data (for example <span className="mono text-xs">teams.csv</span>).
          </p>
          <p className="text-xs leading-relaxed text-haze">
            Nothing is written until you have checked the file and pressed import. If a row is wrong, Lintel shows the
            row number and nothing at all is imported. You do not have to use files: Tabbycat lets you add people by
            hand too, and an empty tournament is normal until you do.
          </p>
          <details className="rounded-md border border-line bg-ink-900/40 px-3 py-2 text-xs text-haze">
            <summary className="cursor-pointer text-mist">Files Tabbycat accepts</summary>
            <p className="mt-2">
              One file per data type, named after it:{" "}
              <span className="mono">
                {(catalogue.data?.items ?? []).map((item) => `${item}.csv`).join(", ")}
              </span>
              . Tabbycat imports them in dependency order, so institutions before teams, rounds before motions.
            </p>
            {Object.entries(catalogue.data?.notes ?? {}).map(([key, note]) => (
              <p key={key} className="mt-1">
                <strong className="text-mist">{key.replace(/_/g, " ")}:</strong> {note}
              </p>
            ))}
          </details>

          <label
            className={`flex cursor-pointer items-center justify-center gap-2 rounded-md border border-dashed border-line-strong bg-ink-900/40 px-4 py-6 text-sm hover:border-accent/50 hover:text-mist ${
              busy ? "text-haze" : "text-haze"
            }`}
          >
            <Upload className="h-4 w-4 shrink-0" />
            {busy ? "Uploading…" : "Choose CSV files"}
            <input
              type="file"
              accept=".csv,text/csv"
              multiple
              className="hidden"
              disabled={busy || phase !== "idle"}
              onChange={(event) => {
                void uploadFiles(event.target.files);
                event.target.value = "";
              }}
            />
          </label>

          {uploads.length > 0 && (
            <div className="space-y-1">
              {uploads.map((upload) => (
                <div
                  key={upload.id}
                  className="flex min-w-0 items-center justify-between gap-2 rounded-md border border-line bg-ink-900/50 px-3 py-1.5 text-sm"
                >
                  <span className="min-w-0 truncate text-xs">
                    <span className="mono">{upload.filename}</span>
                    <span className="text-haze"> · {upload.kind.replace(/_/g, " ")}</span>
                  </span>
                  <button
                    type="button"
                    className="shrink-0 text-xs text-rose-500 hover:text-rose-400"
                    onClick={() => void removeUpload(upload)}
                    disabled={phase !== "idle"}
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="flex flex-wrap gap-2">
            <Button onClick={() => void validate()} disabled={uploads.length === 0 || phase !== "idle"}>
              {phase === "validating" ? "Checking…" : "Check the file"}
            </Button>
            <Button
              variant="primary"
              onClick={() => void apply()}
              disabled={phase !== "validated" || !report?.ok}
            >
              {phase === "applying" ? "Importing…" : "Add to the tournament"}
            </Button>
          </div>

          {report && (
            <div className="rounded-md border border-line bg-ink-900/60 p-3 text-sm">
              <div className="mb-1 flex items-center gap-2">
                {report.ok ? (
                  <span className="inline-flex items-center gap-1.5 text-moss-500">
                    <CheckCircle2 className="h-4 w-4" />
                    Ready to import: {report.files.length} file(s),{" "}
                    {report.files.reduce((total, file) => total + file.rows, 0)} row(s)
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1.5 text-rose-500">
                    <XCircle className="h-4 w-4" />
                    Fix the problems below, then check again
                  </span>
                )}
              </div>
              <div className="max-h-56 space-y-0.5 overflow-y-auto">
                {report.issues.map((issue, index) => (
                  <div
                    key={index}
                    className={issue.severity === "error" ? "text-xs text-rose-500" : "text-xs text-amber-500"}
                  >
                    {issue.file ? `${issue.file} ` : ""}
                    {issue.row ? `row ${issue.row}: ` : ""}
                    {issue.message}
                  </div>
                ))}
                {report.issues.length === 0 && (
                  <div className="text-xs text-moss-500">No problems found.</div>
                )}
              </div>
              {report.importRun && (
                <div className="mt-2 border-t border-line pt-2 text-xs text-haze">
                  {report.importRun.authoritative ? (
                    report.importRun.tabbycatOk ? (
                      <span className="text-moss-500">
                        Tabbycat checked these files against its own models and accepted them. Nothing is saved until
                        you press “Add to the tournament”.
                      </span>
                    ) : (
                      <span className="text-rose-500">Tabbycat rejected these files.</span>
                    )
                  ) : (
                    <span className="text-amber-500">{report.importRun.note}</span>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </Card>

      {jobId && phase !== "idle" && (
        <JobProgress jobId={jobId} title={phase === "applying" ? "Importing data" : "Checking the files"} />
      )}
    </div>
  );
}
