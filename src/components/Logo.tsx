import { SYMBOL_H, SYMBOL_PATH, SYMBOL_W } from "./logoPaths";

type LogoProps = { className?: string };

/** Symbol only. Uses currentColor so it stays visible on any surface. */
export function LogoMark({ className = "h-6 w-auto" }: LogoProps) {
  return (
    <svg
      viewBox={`0 0 ${SYMBOL_W} ${SYMBOL_H}`}
      className={className}
      fill="currentColor"
      role="img"
      aria-label="Intel"
    >
      <path d={SYMBOL_PATH} />
    </svg>
  );
}

function MarkHidden({ className }: { className?: string }) {
  return (
    <svg viewBox={`0 0 ${SYMBOL_W} ${SYMBOL_H}`} className={className} fill="currentColor" aria-hidden="true">
      <path d={SYMBOL_PATH} />
    </svg>
  );
}

/** Horizontal lockup for navigation: the existing mark beside the intel wordmark. */
export function LogoHorizontal({ className = "text-xl" }: LogoProps) {
  return (
    <span
      className={`inline-flex items-center gap-2 leading-none text-mist ${className}`}
      role="img"
      aria-label="Intel"
    >
      <MarkHidden className="h-[1.35em] w-auto shrink-0" />
      <span className="font-display text-[1em] font-semibold lowercase tracking-[-0.035em]">intel</span>
    </span>
  );
}

/** Stacked lockup for brand introductions, keeping the supplied symbol mark. */
export function LogoPrimary({ className = "text-3xl" }: LogoProps) {
  return (
    <span
      className={`inline-flex flex-col items-center gap-2 leading-none ${className}`}
      role="img"
      aria-label="Intel"
    >
      <MarkHidden className="h-[1.9em] w-auto" />
      <span className="font-display text-[1em] font-semibold lowercase tracking-[-0.045em]">intel</span>
    </span>
  );
}
