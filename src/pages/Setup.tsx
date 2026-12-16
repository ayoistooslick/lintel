import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, useApi } from "../lib/api";
import { Badge, Card, EmptyState, ErrorBanner, Select, Spinner, StatusPill, timeAgo } from "../components/ui";
import { TournamentSetup } from "../components/TournamentSetup";
import { PageHelp } from "../components/Help";
import type { InstanceDto, SetupRequestDto } from "../shared/types";

const READY_STATUSES = ["running", "stopped", "error"];

/**
 * Dedicated Setup page. It renders the same canonical setup workspace that
 * Run tournament uses, so both entry points share one component and one source
 * of truth for participants, settings and imports.
 */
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

  useEffect(() => {
    if (instance && requested !== instance.id) {
      setParams({ instance: instance.id }, { replace: true });
    }
  }, [instance, requested, setParams]);

  return (
    <div data-tour="setup-page" className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight text-mist">Setup</h1>
          <p className="mt-1 text-sm text-haze">Add people and rooms, change settings, or import a file.</p>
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

      <PageHelp topic="setup" />

      {instances.loading && <Spinner label="Loading tournaments…" />}
      {instances.error && <ErrorBanner message={instances.error} />}

      {!instances.loading && list.length === 0 && (
        <EmptyState
          title="No tournament is ready yet"
          body="Create a tournament first. Setup opens when it finishes starting."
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
          <TournamentSetup instanceId={instance.id} instance={instance} />

          <Card title="Setup history" className="tight">
            {requests.loading && <Spinner label="Loading history…" />}
            <div className="space-y-2">
              {(requests.data?.requests ?? []).slice(0, 10).map((request) => (
                <RequestRow key={request.id} request={request} />
              ))}
              {requests.data && requests.data.requests.length === 0 && (
                <div className="text-sm text-haze">Nothing yet. Checks and imports appear here.</div>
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
            <div key={index} className={issue.severity === "error" ? "text-rose-500" : "text-amber-500"}>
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

// Keep api imported for older test mocks that expect this module to initialise it.
void api;
