import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { LogoHeader, LogoHorizontal } from "../../src/components/Logo";
import { Bell } from "../../src/components/icons";
import { SeasonalDecor } from "../../src/components/SeasonalDecor";
import { SeasonalThemeProvider, isChristmasSeason } from "../../src/lib/seasonal";

function setNow(iso: string) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(iso));
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Christmas season schedule", () => {
  it("starts on 21 December and ends before 20 January in Lagos", () => {
    expect(isChristmasSeason(new Date("2026-12-20T23:59:59+01:00"))).toBe(false);
    expect(isChristmasSeason(new Date("2026-12-21T00:00:00+01:00"))).toBe(true);
    expect(isChristmasSeason(new Date("2027-01-19T23:59:59+01:00"))).toBe(true);
    expect(isChristmasSeason(new Date("2027-01-20T00:00:00+01:00"))).toBe(false);
  });
});

describe("seasonal logo", () => {
  it("adds the Santa hat to the exact signature L during the season", () => {
    setNow("2026-12-21T12:00:00+01:00");
    render(
      <SeasonalThemeProvider>
        <LogoHeader />
        <LogoHorizontal />
      </SeasonalThemeProvider>,
    );
    const hats = document.querySelectorAll('[data-seasonal-logo="santa-hat"]');
    expect(hats).toHaveLength(2);
    expect(hats[0]?.getAttribute("href")).toBe("/logo/lintel-santa-hat.png");
    // The normal vector L path is still drawn alongside the hat.
    expect(document.querySelectorAll("path").length).toBeGreaterThanOrEqual(3);
  });

  it("returns the normal logo outside the season", () => {
    setNow("2027-01-20T12:00:00+01:00");
    render(
      <SeasonalThemeProvider>
        <LogoHeader />
      </SeasonalThemeProvider>,
    );
    expect(document.querySelector('[data-seasonal-logo="santa-hat"]')).toBeNull();
  });
});

describe("seasonal icon pack", () => {
  it("replaces interface icons with bundled Christmas icons during the season", () => {
    setNow("2026-12-21T12:00:00+01:00");
    render(
      <SeasonalThemeProvider>
        <Bell className="h-4 w-4" aria-hidden="true" />
      </SeasonalThemeProvider>,
    );
    const icon = document.querySelector('[data-seasonal-icon="Bell"]');
    expect(icon).not.toBeNull();
    expect(icon?.classList.contains("lintel-christmas-icon")).toBe(true);
    expect(icon?.classList.contains("h-4")).toBe(true);
    expect(icon?.querySelector("path")).not.toBeNull();
  });

  it("returns normal Lucide icons outside the season", () => {
    setNow("2027-01-20T12:00:00+01:00");
    render(
      <SeasonalThemeProvider>
        <Bell className="h-4 w-4" aria-hidden="true" />
      </SeasonalThemeProvider>,
    );
    expect(document.querySelector('[data-seasonal-icon="Bell"]')).toBeNull();
    const svg = document.querySelector("svg.lucide-bell");
    expect(svg).not.toBeNull();
  });

  it("ships the icon pack locally with no CDN script or external icon requests", () => {
    const html = readFileSync("index.html", "utf8");
    expect(html).not.toContain("withicons");
    expect(html).not.toContain("with-icon");
    const nodesFile = readFileSync("src/components/icons/christmas/iconNodes.ts", "utf8");
    const nodes = nodesFile.split("\n").filter((line) => !line.startsWith("//")).join("\n");
    expect(nodes).toContain('"Bell"');
    expect(nodes).toContain('"Home"');
    expect(nodes).toContain('"Settings"');
    expect(nodes).not.toContain("http://");
    expect(nodes).not.toContain("https://");
  });

  it("renders local snowflakes and the tree without custom CDN elements", () => {
    setNow("2026-12-21T12:00:00+01:00");
    render(
      <SeasonalThemeProvider>
        <SeasonalDecor />
      </SeasonalThemeProvider>,
    );
    expect(document.querySelectorAll(".lintel-snowflake-glyph").length).toBeGreaterThan(0);
    expect(document.querySelector("with-icon")).toBeNull();
    expect(document.querySelector(".lintel-christmas-garland")).not.toBeNull();
  });

  it("keeps reduced-motion safeguards for the seasonal layer", () => {
    const css = readFileSync("src/index.css", "utf8");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain(".lintel-seasonal-snow { display: none !important; }");
    expect(css).toContain(".lintel-christmas-icon");
  });
});
