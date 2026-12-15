import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { HelpPage } from "../../src/pages/Help";
import { HelpTip, PageHelp } from "../../src/components/Help";
import { TourProvider } from "../../src/lib/tour";

const previousFetch = globalThis.fetch;

function json(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  localStorage.clear();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/onboarding")) return json({ checklist: {}, tourState: {} });
    if (url.includes("/api/instances")) return json({ instances: [] });
    return json({});
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = previousFetch;
  localStorage.clear();
});

describe("contextual help", () => {
  it("opens a help tip, links to searchable help, and closes on Escape", () => {
    render(
      <MemoryRouter>
        <HelpTip title="Free plan limits" search="free plan">
          Free gives one living tournament for 48 hours.
        </HelpTip>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Help: Free plan limits" }));
    expect(screen.getByText("Free gives one living tournament for 48 hours.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Read more in Help" })).toHaveAttribute("href", "/help?q=free%20plan");

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByText("Free gives one living tournament for 48 hours.")).toBeNull();
  });

  it("shows page-specific help tips on demand", async () => {
    render(
      <MemoryRouter initialEntries={["/"]}>
        <TourProvider>
          <PageHelp topic="hosting" />
        </TourProvider>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: /How tournaments work/ }));
    expect(screen.getByText(/The Free plan allows one living tournament at a time/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Help" })).toHaveAttribute("href", "/help?q=create");
    expect(screen.getByRole("button", { name: /Take the tour/ })).toBeInTheDocument();
    await waitFor(() => expect(globalThis.fetch).toBeDefined());
  });

  it("prefills the search from the link and filters task guides", () => {
    render(
      <MemoryRouter initialEntries={["/help?q=free"]}>
        <TourProvider>
          <Routes>
            <Route path="/help" element={<HelpPage />} />
          </Routes>
        </TourProvider>
      </MemoryRouter>,
    );
    const search = screen.getByLabelText("Search help") as HTMLInputElement;
    expect(search.value).toBe("free");
    expect(screen.getByText("What the Free plan includes")).toBeInTheDocument();
    expect(screen.queryByText("Create draws and rounds")).toBeNull();

    fireEvent.change(search, { target: { value: "credentials" } });
    expect(screen.getByText("Use Tabbycat through Lintel")).toBeInTheDocument();
    expect(screen.queryByText("What the Free plan includes")).toBeNull();

    fireEvent.change(search, { target: { value: "nothing matches this" } });
    expect(screen.getByText(/No guides match/)).toBeInTheDocument();
  });

  it("offers Restart for a skipped tour and lets a dismissed experience be restored", async () => {
    localStorage.setItem(
      "lintel-tour-state",
      JSON.stringify({
        "getting-started": { status: "skipped", index: 2, ctx: {}, updatedAt: 10 },
      }),
    );
    localStorage.setItem("lintel-onboarding-dismissed", String(Date.now()));
    render(
      <MemoryRouter initialEntries={["/help"]}>
        <TourProvider>
          <Routes>
            <Route path="/help" element={<HelpPage />} />
          </Routes>
        </TourProvider>
      </MemoryRouter>,
    );
    expect(screen.getByRole("button", { name: /Restart tour/ })).toBeInTheDocument();
    expect(screen.getByText(/Getting started is hidden on Home/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show getting started again" }));
    await waitFor(() => expect(screen.queryByText(/Getting started is hidden on Home/)).toBeNull());
  });

  it("lists both guided tours and explains how to resume or skip", () => {
    render(
      <MemoryRouter initialEntries={["/help"]}>
        <TourProvider>
          <Routes>
            <Route path="/help" element={<HelpPage />} />
          </Routes>
        </TourProvider>
      </MemoryRouter>,
    );
    expect(screen.getByRole("heading", { name: "Guided tours" })).toBeInTheDocument();
    expect(screen.getByText("Getting started")).toBeInTheDocument();
    expect(screen.getByText("Tournament day walkthrough")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /Start tour/ }).length).toBe(2);
    // No tournament exists yet, so the tournament walkthrough explains why it
    // is unavailable instead of starting a broken tour.
    expect(screen.getByText(/Create a tournament first to use this tour/)).toBeInTheDocument();
  });
});
