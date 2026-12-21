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

// Placement of the generated Santa hat on the signature L, in symbol units.
// The hat PNG is transparent and the L path stays the exact vector artwork, so
// the mark keeps its original geometry on both dark and light surfaces.
const SANTA_HAT = { x: -39.17, y: -104.01, width: 196.32, height: 186.94 };

function SignatureMark() {
  const christmas = useSeasonalTheme();
  const filterId = `lintel-hat-shadow-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <g>
      <path d={SYMBOL_PATH} />
      {christmas && (
        <>
          <defs>
            <filter id={filterId} x="-20%" y="-20%" width="140%" height="140%">
              <feDropShadow dx="0" dy="2.5" stdDeviation="3" floodColor="#000000" floodOpacity="0.35" />
            </filter>
          </defs>
          <image
            href="/logo/lintel-santa-hat.png"
            x={SANTA_HAT.x}
            y={SANTA_HAT.y}
            width={SANTA_HAT.width}
            height={SANTA_HAT.height}
            preserveAspectRatio="xMidYMid meet"
            filter={`url(#${filterId})`}
            data-seasonal-logo="santa-hat"
            aria-hidden="true"
          />
        </>
      )}
    </g>
  );
}

/** The signature L mark, on its own. */
export function LogoMark({ className = "h-6 w-auto" }: LogoProps) {
  return (
    <svg viewBox={`0 0 ${SYMBOL_W} ${SYMBOL_H}`} className={`${className} overflow-visible`} fill="currentColor" role="img" aria-label="Lintel">
      <SignatureMark />
    </svg>
  );
}

/** Header lockup: the signature L beside the lowercase word "intel". */
export function LogoHeader({ className = "text-xl" }: LogoProps) {
  return (
    <span className={`inline-flex items-center gap-2 leading-none text-mist ${className}`} role="img" aria-label="Lintel">
      <svg viewBox={`0 0 ${SYMBOL_W} ${SYMBOL_H}`} className="h-[1.35em] w-auto shrink-0 overflow-visible" fill="currentColor" aria-hidden="true">
        <SignatureMark />
      </svg>
      <span className="font-display text-[1em] font-semibold lowercase tracking-[-0.035em]">intel</span>
    </span>
  );
}

/** Horizontal lockup for navigation: signature L + intel. */
export function LogoHorizontal({ className = "h-6 w-auto" }: LogoProps) {
  const clipId = useId();
  // Callers commonly pass a text-* size class. Give the SVG an explicit 1em
  // height in that case so it keeps its aspect ratio instead of collapsing.
  const sizing = /\b(?:h|size)-/.test(className) ? "" : "h-[1em] w-auto ";
  return (
    <svg viewBox={`0 0 ${HORIZONTAL_W.toFixed(2)} ${WORDMARK_H}`} className={`${sizing}${className} overflow-visible`} fill="currentColor" role="img" aria-label="Lintel">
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
    <svg viewBox={`0 0 ${WORDMARK_W} ${PRIMARY_H.toFixed(0)}`} className={`${className} overflow-visible`} fill="currentColor" role="img" aria-label="Lintel">
      <g transform={`translate(${PRIMARY_SYMBOL_X} 0)`}><SignatureMark /></g>
      <g transform={`translate(0 ${SYMBOL_H + 29})`}><path d={WORDMARK_PATH} /></g>
    </svg>
  );
}
