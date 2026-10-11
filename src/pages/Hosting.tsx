import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { ExternalLink, Plus } from "lucide-react";
import { api, ApiError, useApi } from "../lib/api";
import { Button, Card, EmptyState, ErrorBanner, Field, Input, Select, Spinner, StatusPill, timeAgo } from "../components/ui";
import { JobProgress } from "../components/JobProgress";
import type { InstanceDto, JobDto } from "../shared/types";

export function HostingPage() {
  const { data, loading, error, refresh } = useApi<{ instances: InstanceDto[] }>("/api/instances", { pollMs: 4000 });
  const versions = useApi<{ versions: string[]; default: string }>("/api/versions");
  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [rounds, setRounds] = useState(5);
  const [version, setVersion] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [deployJob, setDeployJob] = useState<JobDto | null>(null);

  const instances = data?.instances ?? [];
  const deploying = instances.filter((i) => i.status === "deploying" || i.status === "deleting");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setFormError(null);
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
    } catch (err) {
      setFormError(err instanceof ApiError ? err.message : "Could not create the instance");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Hosting</h1>
          <p className="mt-1 text-sm text-haze">Managed Tabbycat instances - one isolated process, database and storage per tournament.</p>
        </div>
        <Button onClick={() => setShowCreate((v) => !v)}>
          <Plus className="h-4 w-4" />
          New instance
        </Button>
      </div>

      {showCreate && (
        <Card title="Create a Tabbycat instance">
          <form onSubmit={submit} className="grid gap-4 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <ErrorBanner message={formError} />
            </div>
            <Field label="Tournament name" hint="Shown inside Tabbycat, e.g. “Open Championship 2026”.">
              <Input value={name} onChange={(e) => setName(e.target.value)} required placeholder="Northern Open 2026" />
            </Field>
            <Field label="Identifier" hint="Lowercase letters, numbers and hyphens. The tournament is served at /t/<identifier>/.">
              <Input
                value={slug}
                onChange={(e) => setSlug(e.target.value.toLowerCase())}
                placeholder={name ? name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) : "northern-open-2026"}
                pattern="[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?"
              />
            </Field>
            <Field label="Preliminary rounds" hint="Created automatically; adjustable inside Tabbycat.">
              <Input type="number" min={1} max={30} value={rounds} onChange={(e) => setRounds(Number(e.target.value))} />
            </Field>
            <Field label="Tabbycat version">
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
                {busy ? "Creating…" : "Deploy instance"}
              </Button>
            </div>
          </form>
        </Card>
      )}

      {deployJob && (
        <JobProgress
          jobId={deployJob.id}
          title="Deployment"
          onDone={() => {
            refresh();
          }}
        />
      )}

      {loading && <Spinner label="Loading instances…" />}
      {error && <ErrorBanner message={error} />}

      {!loading && instances.length === 0 && !deployJob && (
        <EmptyState
          title="No hosted tournaments yet"
          body="Deploy an official Tabbycat release as an isolated instance. The first deployment also prepares the Tabbycat build cache and takes a few extra minutes."
          action={
            <Button onClick={() => setShowCreate(true)}>
              <Plus className="h-4 w-4" />
              Create your first instance
            </Button>
          }
        />
      )}

      <div className="grid gap-3">
        {instances.map((instance) => (
          <div key={instance.id} className="panel flex flex-wrap items-center justify-between gap-3 p-4">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <Link to={`/hosting/${instance.id}`} className="text-sm font-semibold hover:text-keystone-300">
                  {instance.name}
                </Link>
                <StatusPill status={instance.status} />
                {instance.status === "running" && instance.healthStatus !== "healthy" && (
                  <StatusPill status={instance.healthStatus} label={instance.healthStatus} />
                )}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-haze">
                <span className="mono">/t/{instance.slug}/</span>
                <span>{instance.tabbycatVersion}</span>
                <span>{instance.rounds} rounds</span>
                <span>created {timeAgo(instance.createdAt)}</span>
              </div>
              {instance.lastError && <div className="mt-1 text-xs text-rose-500">{instance.lastError}</div>}
            </div>
            <div className="flex items-center gap-2">
              {instance.status === "running" && (
                <a href={instance.urlPath} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 rounded-md border border-line-strong bg-ink-750 px-2.5 py-1.5 text-xs text-mist hover:bg-ink-700">
                  <ExternalLink className="h-3.5 w-3.5" />
                  Open tournament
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
        <p className="text-xs text-haze">Instances marked “deploying” or “deleting” finish in the background - this page refreshes automatically.</p>
      )}
    </div>
  );
}
