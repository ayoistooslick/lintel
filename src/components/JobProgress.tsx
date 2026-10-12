import { useEffect, useRef } from "react";
import { CheckCircle2, CircleDashed, XCircle } from "lucide-react";
import { useJob } from "../lib/api";
import { StatusPill } from "./ui";
import type { JobDto } from "../shared/types";

export function JobProgress({
  jobId,
  title,
  onDone,
}: {
  jobId: string | null;
  title?: string;
  onDone?: (job: JobDto) => void;
}) {
  const { job, events, error } = useJob(jobId);
  const doneRef = useRef<string | null>(null);
  const logRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (job && ["succeeded", "failed", "canceled"].includes(job.status) && doneRef.current !== job.id) {
      doneRef.current = job.id;
      onDone?.(job);
    }
  }, [job, onDone]);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [events.length]);

  if (!jobId) return null;

  return (
    <div className="panel p-4">
      <div className="mb-3 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-sm font-medium">
          {job?.status === "running" || job?.status === "queued" ? (
            <CircleDashed className="h-4 w-4 animate-spin text-keystone-500" />
          ) : job?.status === "succeeded" ? (
            <CheckCircle2 className="h-4 w-4 text-moss-500" />
          ) : job?.status === "failed" ? (
            <XCircle className="h-4 w-4 text-rose-500" />
          ) : (
            <CircleDashed className="h-4 w-4 text-haze" />
          )}
          <span>{title ?? job?.type ?? "Operation"}</span>
        </div>
        {job && <StatusPill status={job.status} />}
      </div>
      <div
        ref={logRef}
        className="mono max-h-72 overflow-y-auto rounded-md border border-line bg-ink-950/80 p-3 text-xs leading-relaxed"
      >
        {events.length === 0 && <div className="text-haze">Waiting for output…</div>}
        {events.map((event) => (
          <div
            key={event.id}
            className={
              event.level === "error"
                ? "text-rose-500"
                : event.level === "warning"
                  ? "text-keystone-300"
                  : event.level === "debug"
                    ? "text-faint"
                    : "text-haze"
            }
          >
            <span className="text-ink-500">{new Date(event.ts).toLocaleTimeString()} </span>
            {event.message}
          </div>
        ))}
        {job?.error && <div className="mt-1 text-rose-500">{job.error}</div>}
        {error && <div className="mt-1 text-rose-500">{error}</div>}
      </div>
    </div>
  );
}
