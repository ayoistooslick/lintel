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
          <path d="M 17 66 C 36 22 91 -1 151 13 C 133 31 128 49 137 68 C 101 53 56 55 17 76 Z" fill="#C9363D" />
          <path d="M 34 52 C 57 26 96 13 132 18 C 115 31 107 44 108 58 C 83 48 56 49 34 59 Z" fill="#E65A5E" opacity=".72" />
          <path d="M 12 65 C 53 44 104 45 151 63 L 144 89 C 102 70 57 72 19 90 Z" fill="#FFF8EB" />
          <path d="M 20 66 C 59 49 106 51 144 66" stroke="#E8DED0" strokeWidth="4" strokeLinecap="round" />
          <path d="M 27 76 C 62 62 105 63 137 76" stroke="#FFFFFF" strokeOpacity=".65" strokeWidth="3" strokeLinecap="round" />
          <circle cx="158" cy="14" r="13" fill="#FFF8EB" />
          <circle cx="158" cy="14" r="7" fill="#FFFFFF" />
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
