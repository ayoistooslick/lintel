import { useId } from "react";
import { SYMBOL_H, SYMBOL_PATH, SYMBOL_W, WORDMARK_H, WORDMARK_PATH, WORDMARK_W } from "./logoPaths";

const H_GAP = 26;
const SYMBOL_SCALE = WORDMARK_H / SYMBOL_H;
// The symbol is the L. The header wordmark starts after the traced wordmark's
// own leading L, so the lockup visibly reads L + intel = Lintel.
const WORDMARK_START_X = 60;
const INTEL_W = WORDMARK_W - WORDMARK_START_X;
const HORIZONTAL_W = SYMBOL_W * SYMBOL_SCALE + H_GAP + INTEL_W;
const PRIMARY_H = SYMBOL_H + 29 + WORDMARK_H;
const PRIMARY_SYMBOL_X = 143;

type LogoProps = { className?: string };

/** Symbol only. Uses currentColor so it stays visible on any surface. */
export function LogoMark({ className = "h-6 w-auto" }: LogoProps) {
  return (
    <svg
      viewBox={`0 0 ${SYMBOL_W} ${SYMBOL_H}`}
      className={className}
      fill="currentColor"
      role="img"
      aria-label="Lintel"
    >
      <path d={SYMBOL_PATH} />
    </svg>
  );
}

/** Header-only treatment: the existing L mark beside the lowercase word "intel", reading Lintel. */
export function LogoHeader({ className = "text-xl" }: LogoProps) {
  return (
    <span
      className={`inline-flex items-center gap-2 leading-none text-mist ${className}`}
      role="img"
      aria-label="Lintel"
    >
      <svg
        viewBox={`0 0 ${SYMBOL_W} ${SYMBOL_H}`}
        className="h-[1.35em] w-auto shrink-0"
        fill="currentColor"
        aria-hidden="true"
      >
        <path d={SYMBOL_PATH} />
      </svg>
      <span className="font-display text-[1em] font-semibold lowercase tracking-[-0.035em]">intel</span>
    </span>
  );
}

/** Horizontal lockup for navigation: symbol beside the lintel wordmark. */
export function LogoHorizontal({ className = "h-6 w-auto" }: LogoProps) {
  const clipId = useId();
  return (
    <svg
      viewBox={`0 0 ${HORIZONTAL_W.toFixed(2)} ${WORDMARK_H}`}
      className={className}
      fill="currentColor"
      role="img"
      aria-label="Lintel"
    >
      <g transform={`scale(${SYMBOL_SCALE.toFixed(4)})`}>
        <path d={SYMBOL_PATH} />
      </g>
      <defs>
        <clipPath id={clipId} clipPathUnits="userSpaceOnUse">
          <rect x={SYMBOL_W * SYMBOL_SCALE + H_GAP} y="0" width={INTEL_W} height={WORDMARK_H} />
        </clipPath>
      </defs>
      <g
        clipPath={`url(#${clipId})`}
        transform={`translate(${(SYMBOL_W * SYMBOL_SCALE + H_GAP - WORDMARK_START_X).toFixed(2)} 0)`}
      >
        <path d={WORDMARK_PATH} />
      </g>
    </svg>
  );
}

/** Stacked lockup for brand introductions, in the original composition. */
export function LogoPrimary({ className = "w-full max-w-[280px]" }: LogoProps) {
  return (
    <svg
      viewBox={`0 0 ${WORDMARK_W} ${PRIMARY_H.toFixed(0)}`}
      className={className}
      fill="currentColor"
      role="img"
      aria-label="Lintel"
    >
      <g transform={`translate(${PRIMARY_SYMBOL_X} 0)`}>
        <path d={SYMBOL_PATH} />
      </g>
      <g transform={`translate(0 ${SYMBOL_H + 29})`}>
        <path d={WORDMARK_PATH} />
      </g>
    </svg>
  );
}
