import { useEffect, useState } from "react";
import { CheckCircle2, Upload, XCircle } from "lucide-react";
import { api, ApiError, useApi, useJob } from "../lib/api";
import { Button, Card } from "./ui";
import { JobProgress } from "./JobProgress";
import { toast, reportActionError } from "./Toast";
import { useSubscriptionGate } from "./SubscriptionGate";
import type { InstanceDto, JobDto, SetupRequestDto, ValidationReport } from "../shared/types";

interface UploadInfo {
  id: string;
  filename: string;
  kind: string;
  sizeBytes: number;
}

/** Add Tabbycat records from CSV files. Shared by Setup and Run tournament. */
export function ImportPanel({ instance }: { instance: InstanceDto }) {
  const [uploads, setUploads] = useState<UploadInfo[]>([]);
  const [busy, setBusy] = useState(false);
  const [requestId, setRequestId] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [phase, setPhase] = useState<"idle" | "validating" | "validated" | "applying">("idle");
  const [report, setReport] = useState<ValidationReport | null>(null);
  const { gate } = useSubscriptionGate();
  const job = useJob(jobId);
  const catalogue = useApi<{ items: string[]; notes: Record<string, string> }>("/api/setup/items");

  const uploadFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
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
      if (rejected.length > 0) toast.error(rejected.join(" "));
    } finally {
      setBusy(false);
    }
  };

  const removeUpload = async (upload: UploadInfo) => {
    setUploads((previous) => previous.filter((item) => item.id !== upload.id));
    try {
      await api.del(`/api/uploads/${upload.id}`);
    } catch (err) {
      toast.error(
        `Could not delete ${upload.filename}: ${err instanceof ApiError ? err.message : "unknown error"}`,
      );
    }
  };

  const validate = async () => {
    await gate("tournament.setup", async () => {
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
        reportActionError(err, "Could not start the check.");
      }
    });
  };

  useEffect(() => {
    if (!job.done || !requestId || phase !== "validating") return;
    void (async () => {
      try {
        const res = await api.get<{ request: SetupRequestDto }>(`/api/setup/requests/${requestId}`);
        setReport(res.request.validationReport);
        setPhase("validated");
      } catch (err) {
        reportActionError(err, "Could not load the check results.");
        setPhase("idle");
      }
    })();
  }, [job.done, requestId, phase]);

  const apply = async () => {
    if (!requestId) return;
    await gate("tournament.setup", async () => {
      try {
        const started = await api.post<{ job: JobDto }>(`/api/setup/requests/${requestId}/apply`);
        setJobId(started.job.id);
        setPhase("applying");
      } catch (err) {
        reportActionError(err, "Could not start the import.");
        setPhase("validated");
      }
    });
  };

  useEffect(() => {
    if (phase !== "applying" || !job.done) return;
    if (job.job?.status === "succeeded") {
      toast.success("Imported. Your tournament now has this data.");
      setPhase("idle");
      setUploads([]);
      setReport(null);
      setRequestId(null);
    } else {
      toast.error(job.job?.error ?? "The import did not finish. Your existing data is unchanged.");
      setPhase("validated");
    }
  }, [phase, job.done, job.job?.status, job.job?.error]);

  return (
    <div className="space-y-4">
      <Card title="Add data from a CSV file">
        <div className="space-y-4">
          <p className="text-sm text-haze">
            One CSV per data type. Lintel reads the column headings to tell what the file holds.
          </p>
          <p className="text-xs text-haze">
            Nothing is saved until you check the file and press import. A bad row stops the whole import and shows its row
            number. You can also add people by hand in Tabbycat.
          </p>
          <details className="rounded-md border border-line bg-ink-900/40 px-3 py-2 text-xs text-haze">
            <summary className="cursor-pointer text-mist">Files Tabbycat accepts</summary>
            <p className="mt-2">
              One file per data type, named after it:{" "}
              <span className="mono">
                {(catalogue.data?.items ?? []).map((item) => `${item}.csv`).join(", ")}
              </span>
              . Order matters: institutions before teams, rounds before motions.
            </p>
            {Object.entries(catalogue.data?.notes ?? {}).map(([key, note]) => (
              <p key={key} className="mt-1">
                <strong className="text-mist">{key.replace(/_/g, " ")}:</strong> {note}
              </p>
            ))}
          </details>

          <label
            className={`flex cursor-pointer items-center justify-center gap-2 rounded-md border border-dashed border-line-strong bg-ink-900/40 px-4 py-6 text-sm text-haze hover:border-accent/50 hover:text-mist ${
              busy ? "opacity-70" : ""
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
