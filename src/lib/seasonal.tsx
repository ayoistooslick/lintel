import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

const SeasonalThemeContext = createContext(false);

// The seasonal layer follows the Lagos calendar and ends before 20 January 2027.
export function isChristmasSeason(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Lagos",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const today = `${values.year}-${values.month}-${values.day}`;
  return today >= "2026-12-21" && today < "2027-01-20";
}

export function SeasonalThemeProvider({ children }: { children: ReactNode }) {
  const [active, setActive] = useState(isChristmasSeason);

  useEffect(() => {
    const interval = window.setInterval(() => setActive(isChristmasSeason()), 60_000);
    return () => window.clearInterval(interval);
  }, []);

  return <SeasonalThemeContext.Provider value={active}>{children}</SeasonalThemeContext.Provider>;
}

export function useSeasonalTheme() {
  return useContext(SeasonalThemeContext);
}
