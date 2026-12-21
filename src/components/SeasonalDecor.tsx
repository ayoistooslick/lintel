import { useState } from "react";
import { Snowflake } from "lucide-react";
import { useSeasonalTheme } from "../lib/seasonal";

const flakes = Array.from({ length: 20 }, (_, index) => ({
  id: index,
  left: `${(index * 37 + 9) % 100}%`,
  delay: `${-((index * 13) % 17)}s`,
  duration: `${12 + ((index * 7) % 12)}s`,
  size: `${3 + (index % 4)}px`,
  opacity: 0.28 + ((index % 5) * 0.1),
}));

export function SeasonalDecor() {
  const active = useSeasonalTheme();
  const [snowEnabled, setSnowEnabled] = useState(true);
  if (!active) return null;

  return (
    <>
      {snowEnabled && (
        <div className="lintel-seasonal-snow" aria-hidden="true">
          {flakes.map((flake) => (
            <span key={flake.id} className="lintel-snowflake" style={{
              left: flake.left,
              animationDelay: flake.delay,
              animationDuration: flake.duration,
              width: flake.size,
              height: flake.size,
              opacity: flake.opacity,
            }} />
          ))}
        </div>
      )}
      <button
        type="button"
        className="lintel-seasonal-control"
        aria-label={snowEnabled ? "Turn snowfall off" : "Turn snowfall on"}
        aria-pressed={snowEnabled}
        onClick={() => setSnowEnabled((enabled) => !enabled)}
      >
        <Snowflake size={14} aria-hidden="true" />
        <span>snow {snowEnabled ? "on" : "off"}</span>
      </button>
    </>
  );
}
