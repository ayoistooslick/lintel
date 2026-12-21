import { useId } from "react";
import { useSeasonalTheme } from "../lib/seasonal";
import { SYMBOL_H, SYMBOL_PATH, SYMBOL_W, WORDMARK_H, WORDMARK_PATH, WORDMARK_W } from "./logoPaths";

const H_GAP = 26;
const SYMBOL_SCALE = WORDMARK_H / SYMBOL_H;
const WORDMARK_START_X = 60;
const INTEL_W = WORDMARK_W - WORDMARK_START_X;
const HORIZONTAL_W = SYMBOL_W * SYMBOL_SCALE + H_GAP + INTEL_W;
const PRIMARY_H = SYMBOL_H + 29 + WORDMARK_H;
const PRIMARY_SYMBOL_X = 143;

type LogoProps = { className?: string };

function SignatureMark() {
  const christmas = useSeasonalTheme();
  return (
    <g>
      <path d={SYMBOL_PATH} />
      {christmas && (
        <g aria-hidden="true">
          <path d="M 13 49 C 28 12 62 -5 98 8 C 87 22 80 37 80 51 Z" fill="#C83D3D" />
          <path d="M 8 48 C 31 35 60 34 86 44 L 83 60 C 58 51 32 53 12 65 Z" fill="#FFF8EB" />
          <path d="M 12 48 C 34 39 60 39 84 47" stroke="#E9E1D4" strokeWidth="3" strokeLinecap="round" />
          <circle cx="101" cy="9" r="9" fill="#FFF8EB" />
          <circle cx="101" cy="9" r="4" fill="#FFFFFF" />
        </g>
      )}
    </g>
  );
}

/** The signature L mark, on its own. */
export function LogoMark({ className = "h-6 w-auto" }: LogoProps) {
  return (
    <svg viewBox={`0 0 ${SYMBOL_W} ${SYMBOL_H}`} className={className} fill="currentColor" role="img" aria-label="Lintel">
      <SignatureMark />
    </svg>
  );
}

/** Header lockup: the signature L beside the lowercase word "intel". */
export function LogoHeader({ className = "text-xl" }: LogoProps) {
  return (
    <span className={`inline-flex items-center gap-2 leading-none text-mist ${className}`} role="img" aria-label="Lintel">
      <svg viewBox={`0 0 ${SYMBOL_W} ${SYMBOL_H}`} className="h-[1.35em] w-auto shrink-0" fill="currentColor" aria-hidden="true">
        <SignatureMark />
      </svg>
      <span className="font-display text-[1em] font-semibold lowercase tracking-[-0.035em]">intel</span>
    </span>
  );
}

/** Horizontal lockup for navigation: signature L + intel. */
export function LogoHorizontal({ className = "h-6 w-auto" }: LogoProps) {
  const clipId = useId();
  return (
    <svg viewBox={`0 0 ${HORIZONTAL_W.toFixed(2)} ${WORDMARK_H}`} className={className} fill="currentColor" role="img" aria-label="Lintel">
      <g transform={`scale(${SYMBOL_SCALE.toFixed(4)})`}><SignatureMark /></g>
      <defs>
        <clipPath id={clipId} clipPathUnits="userSpaceOnUse">
          <rect x={WORDMARK_START_X} y="0" width={INTEL_W} height={WORDMARK_H} />
        </clipPath>
      </defs>
      <g clipPath={`url(#${clipId})`} transform={`translate(${(SYMBOL_W * SYMBOL_SCALE + H_GAP - WORDMARK_START_X).toFixed(2)} 0)`}>
        <path d={WORDMARK_PATH} />
      </g>
    </svg>
  );
}

/** Stacked lockup for brand introductions. */
export function LogoPrimary({ className = "w-full max-w-[280px]" }: LogoProps) {
  return (
    <svg viewBox={`0 0 ${WORDMARK_W} ${PRIMARY_H.toFixed(0)}`} className={className} fill="currentColor" role="img" aria-label="Lintel">
      <g transform={`translate(${PRIMARY_SYMBOL_X} 0)`}><SignatureMark /></g>
      <g transform={`translate(0 ${SYMBOL_H + 29})`}><path d={WORDMARK_PATH} /></g>
    </svg>
  );
}
