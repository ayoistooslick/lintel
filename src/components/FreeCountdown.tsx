import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowUpRight, Clock } from "lucide-react";

/**
 * Free-plan tournament countdown.
 *
 * The expiry timestamp is the server's authoritative value from the instance
 * record. The local tick only repaints the remaining time; refreshing the page
 * re-reads the same server timestamp, so the countdown never resets.
 */
export function FreeCountdown({
  instanceId,
  expiresAt,
}: {
  instanceId: string;
  expiresAt: number;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);

  const remaining = Math.max(0, Number(expiresAt) - nowMs);
  const expired = remaining <= 0;
  const totalMinutes = Math.floor(remaining / 60_000);
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  const percent = Math.max(0, Math.min(100, (remaining / (48 * 60 * 60 * 1000)) * 100));
  const urgent = remaining <= 60 * 60 * 1000;
  const approaching = remaining <= 12 * 60 * 60 * 1000;
  const tone = expired
    ? "border-rose-500/40 bg-rose-500/5"
    : urgent
      ? "border-rose-500/35 bg-rose-500/5"
      : approaching
        ? "border-amber-400/35 bg-amber-400/5"
        : "border-line bg-ink-900/70";
  const accent = expired || urgent ? "bg-rose-500" : approaching ? "bg-amber-400" : "bg-signal";
  const iconTone = expired || urgent ? "text-rose-500" : approaching ? "text-amber-500" : "text-accent";
  const expiryDate = new Date(Number(expiresAt));
  const formattedExpiry = expiryDate.toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });

  return (
    <section
      data-testid="free-countdown"
      aria-label="Free tournament countdown"
      className={`rounded-xl border px-4 py-3.5 ${tone}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-56">
          <div className="flex items-center gap-2 text-sm font-semibold text-mist">
            <Clock className={`h-4 w-4 shrink-0 ${iconTone}`} aria-hidden="true" />
            {expired ? "Free tournament expired" : "Free tournament expires soon"}
          </div>
          <div
            className="mt-2 flex flex-wrap items-baseline gap-x-4 gap-y-1"
            role="timer"
            aria-label={
              expired ? "Expired" : `${days} days, ${hours} hours and ${minutes} minutes remaining`
            }
          >
            <span className="flex items-baseline gap-1">
              <span className="text-2xl font-semibold tabular-nums text-mist">{days}</span>
              <span className="text-xs text-haze">days</span>
            </span>
            <span className="flex items-baseline gap-1">
              <span className="text-2xl font-semibold tabular-nums text-mist">{hours}</span>
              <span className="text-xs text-haze">hours</span>
            </span>
            <span className="flex items-baseline gap-1">
              <span className="text-2xl font-semibold tabular-nums text-mist">{minutes}</span>
              <span className="text-xs text-haze">minutes</span>
            </span>
            <span className="text-xs text-haze">remaining</span>
          </div>
          <div className="mt-2 h-1.5 w-full max-w-md overflow-hidden rounded-full bg-ink-800" aria-hidden="true">
            <div
              className={`h-full rounded-full transition-[width] duration-700 ease-out ${accent}`}
              style={{ width: `${percent}%` }}
            />
          </div>
          <p className="mt-2 text-xs text-haze">
            Expires on <time dateTime={expiryDate.toISOString()}>{formattedExpiry}</time> (your local time).
            {!expired && approaching && " Upgrade before it expires to keep this tournament and its data."}
          </p>
        </div>
        <Link
          to={`/billing?instance=${encodeURIComponent(instanceId)}`}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-primary bg-primary px-3.5 py-2 text-sm font-medium text-on-primary hover:bg-primary-hover"
        >
          Upgrade
          <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
        </Link>
      </div>
    </section>
  );
}
