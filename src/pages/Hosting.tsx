import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { ExternalLink, Plus } from "../components/icons";
import { api, useApi } from "../lib/api";
import { Button, Card, EmptyState, ErrorBanner, Field, Input, Select, Spinner, StatusPill, timeAgo } from "../components/ui";
import { JobProgress } from "../components/JobProgress";
import { toast, reportActionError } from "../components/Toast";
import { useSubscriptionGate } from "../components/SubscriptionGate";
import { HelpTip, PageHelp } from "../components/Help";
import type { InstanceDto, JobDto } from "../shared/types";

export function HostingPage() {
  const { data, loading, error, refresh } = useApi<{ instances: InstanceDto[] }>("/api/instances", { pollMs: 4000 });
  const versions = useApi<{ versions: string[]; default: string }>("/api/versions");
  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [rounds, setRounds] = useState(5);
  const [version, setVersion] = useState("");
  const [busy, setBusy] = useState(false);
  const [deployJob, setDeployJob] = useState<JobDto | null>(null);
  const { gate, active, loading: accessLoading } = useSubscriptionGate();

  const instances = data?.instances ?? [];
  const deploying = instances.filter((i) => i.status === "deploying" || i.status === "deleting");

  const createTournament = async () => {
    setBusy(true);
    try {
      const res = await api.post<{ instance: InstanceDto; job: JobDto }>("/api/instances", {
        name,
        slug: slug || undefined,
        rounds,
        version: version || undefined,
      });
      setDeployJob(res.job);
      setShowCreate(false);
      setName("");
      setSlug("");
      refresh();
      toast.success("Tournament created. Your Tabbycat site is being prepared.");
    } catch (err) {
      reportActionError(
        err,
        "The tournament could not be created. Check your connection and try again.",
        () => void createTournament(),
      );
    } finally {
      setBusy(false);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    // Check access before the request. The form and everything typed in it stay
    // exactly where they are, so dismissing the explanation loses nothing.
    await gate("tournament.create", createTournament);
  };

  const createTitle = (
    <span className="inline-flex items-center gap-1.5">
      Create a tournament
      <HelpTip title="Free plan limits" search="free plan">
        Free allows one living tournament at a time. It is deleted automatically 48 hours after creation, including
        its data. Weekly and Monthly have no such limit.
      </HelpTip>
    </span>
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight">Your tournaments</h1>
          <p className="mt-1 text-sm text-haze">Each one is a real Tabbycat site with its own address and data.</p>
        </div>
        <Button data-tour="new-tournament" onClick={() => setShowCreate((v) => !v)}>
          <Plus className="h-4 w-4" />
          New tournament
        </Button>
      </div>

      <PageHelp topic="hosting" />

      {showCreate && (
        <Card title={createTitle}>
          {!active && !accessLoading && (
            <div className="mb-3 text-xs leading-relaxed text-haze">
              Free plan: one living tournament at a time. It is deleted 48 hours after creation. Weekly and Monthly
              plans remove this limit.
            </div>
          )}
          <form onSubmit={submit} className="grid gap-4 sm:grid-cols-2">
            <Field label="Tournament name" hint="Up to 25 characters.">
              <Input value={name} onChange={(e) => setName(e.target.value)} required placeholder="Northern Open 2026" maxLength={25} />
            </Field>
            <Field label="Web address" hint="Leave blank to make one from the name.">
              <Input
                value={slug}
                onChange={(e) => setSlug(e.target.value.toLowerCase())}
                placeholder={name ? name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) : "northern-open-2026"}
                pattern="[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?"
              />
            </Field>
            <Field label="Preliminary rounds" hint="You can change this later.">
              <Input type="number" min={1} max={30} value={rounds} onChange={(e) => setRounds(Number(e.target.value))} />
            </Field>
            <Field label="Tabbycat version" hint="Usually leave this alone.">
              <Select value={version} onChange={(e) => setVersion(e.target.value)} disabled={versions.loading}>
                <option value="">{versions.data?.default ?? "latest available"}</option>
                {(versions.data?.versions ?? []).map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </Select>
            </Field>
            <div className="sm:col-span-2 flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => setShowCreate(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={busy}>
                {busy ? "Creating…" : "Create tournament"}
              </Button>
            </div>
          </form>
        </Card>
      )}

      {deployJob && (
        <JobProgress
          jobId={deployJob.id}
          title="Creating your tournament"
          onDone={() => {
            refresh();
          }}
        />
      )}

      {loading && <Spinner label="Loading instances…" />}
      {error && <ErrorBanner message={error} />}

      {!loading && instances.length === 0 && !deployJob && (
        <EmptyState
          title="No tournaments yet"
          body="The first one takes a few minutes while Tabbycat is prepared."
          action={
            <Button onClick={() => setShowCreate(true)}>
              <Plus className="h-4 w-4" />
              Create your first tournament
            </Button>
          }
        />
      )}

      <div data-tour="tournament-list" className="grid gap-3">
        {instances.map((instance) => (
          <div key={instance.id} className="panel flex min-w-0 flex-wrap items-center justify-between gap-3 p-4">
            <div className="min-w-0 flex-1 basis-56">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Link to={`/hosting/${instance.id}`} className="min-w-0 truncate text-sm font-semibold hover:text-accent-hover">
                  {instance.name}
                </Link>
                <StatusPill status={instance.status} />
                {instance.status === "running" && instance.healthStatus !== "healthy" && (
                  <StatusPill status={instance.healthStatus} label={instance.healthStatus} />
                )}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-haze">
                <span className="mono">{instance.domainUrl ?? instance.urlPath}</span>
                <span>{instance.tabbycatVersion}</span>
                <span>{instance.rounds} rounds</span>
                <span>created {timeAgo(instance.createdAt)}</span>
              </div>
              {instance.lastError && <div className="mt-1 break-words text-xs text-rose-500">{instance.lastError}</div>}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {instance.status === "running" && (
                <a href={`${instance.url.replace(/\/$/, "")}/accounts/login/`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 rounded-md border border-line-strong bg-ink-750 px-2.5 py-1.5 text-xs text-mist hover:bg-ink-700">
                  <ExternalLink className="h-3.5 w-3.5" />
                  Open Tabbycat
                </a>
              )}
              <Link
                to={`/hosting/${instance.id}`}
                className="rounded-md border border-line-strong bg-ink-750 px-2.5 py-1.5 text-xs text-mist hover:bg-ink-700"
              >
                Manage
              </Link>
            </div>
          </div>
        ))}
      </div>

      {deploying.length > 0 && (
        <p className="text-xs text-haze">
          Creation and deletion continue in the background. This page updates itself.
        </p>
      )}
    </div>
  );
}
