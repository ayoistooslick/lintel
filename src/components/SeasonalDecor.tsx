import { createElement, type CSSProperties } from "react";
import { useSeasonalTheme } from "../lib/seasonal";

const flakes = Array.from({ length: 42 }, (_, index) => ({
  id: index,
  left: `${(index * 43 + 7) % 100}%`,
  delay: `-${(index * 17) % 31}s`,
  duration: `${18 + ((index * 11) % 19)}s`,
  size: `${5 + ((index * 7) % 9)}px`,
  drift: `${((index * 29) % 150) - 75}px`,
  rotation: `${180 + ((index * 37) % 360)}deg`,
  opacity: 0.2 + ((index * 13) % 5) * 0.09,
  glyph: index % 4 === 0 ? "✳" : index % 3 === 0 ? "❄" : "•",
}));

const bulbs = Array.from({ length: 13 }, (_, index) => ({
  id: index,
  x: 3 + index * 7.85,
  y: 13 + Math.sin((index / 12) * Math.PI * 2) * 7,
  color: ["#F4C76A", "#D85D55", "#9CCB87", "#E9E2D1"][index % 4],
  delay: `${(index % 5) * 0.42}s`,
}));

export function SeasonalDecor() {
  const active = useSeasonalTheme();
  if (!active) return null;

  return (
    <>
      <div className="lintel-seasonal-snow" aria-hidden="true">
        {flakes.map((flake) => (
          <span
            key={flake.id}
            className="lintel-snowflake"
            style={{
              left: flake.left,
              animationDelay: flake.delay,
              animationDuration: flake.duration,
              fontSize: flake.size,
              opacity: flake.opacity,
              "--snow-drift": flake.drift,
              "--snow-rotation": flake.rotation,
            } as CSSProperties}
          >
            {createElement("with-icon", {
              name: "snowflake",
              variant: "christmas",
              size: flake.size,
              color: "currentColor",
              "aria-hidden": true,
            })}
          </span>
        ))}
      </div>
      <div className="lintel-christmas-garland" aria-hidden="true">
        <svg viewBox="0 0 1000 38" preserveAspectRatio="none">
          <path d="M0 3 C120 36 190 36 270 8 S430 8 500 23 S690 38 760 9 S910 1 1000 17" />
          {bulbs.map((bulb) => (
            <circle
              key={bulb.id}
              cx={bulb.x * 10}
              cy={bulb.y}
              r="4.3"
              fill={bulb.color}
              style={{ animationDelay: bulb.delay }}
            />
          ))}
        </svg>
      </div>
    </>
  );
}
