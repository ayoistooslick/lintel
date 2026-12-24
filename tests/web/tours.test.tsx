import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { TourProvider, useTour } from "../../src/lib/tour";

const driverState = vi.hoisted(() => ({
  configs: [] as any[],
  drives: [] as number[],
  destroys: 0,
  last: null as any,
}));

vi.mock("driver.js", () => ({
  driver: (config: any) => {
    driverState.configs.push(config);
    driverState.last = config;
    const instance = {
      drive: (index = 0) => {
        driverState.drives.push(index);
        config.onHighlighted?.(undefined, config.steps[index], {
          index,
          config,
          state: {},
          driver: instance,
        });
      },
      destroy: () => {
        driverState.destroys += 1;
      },
    };
    return instance;
  },
}));

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const previousFetch = globalThis.fetch;
const patches: unknown[] = [];
let remoteOnboarding: { checklist: Record<string, boolean>; tourState: Record<string, any>; dismissedAt: number | null } = {
  checklist: {},
  tourState: {},
  dismissedAt: null,
};

beforeEach(() => {
  driverState.configs = [];
  driverState.drives = [];
  driverState.destroys = 0;
  driverState.last = null;
  patches.length = 0;
  remoteOnboarding = { checklist: {}, tourState: {}, dismissedAt: null };
  localStorage.clear();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/onboarding") && init?.method === "PATCH") {
      const body = init.body ? JSON.parse(String(init.body)) : {};
      patches.push(body);
      remoteOnboarding = {
        checklist: { ...remoteOnboarding.checklist, ...(body.checklist ?? {}) },
        tourState: { ...remoteOnboarding.tourState, ...(body.tourState ?? {}) },
        dismissedAt: body.dismissedAt !== undefined ? body.dismissedAt : remoteOnboarding.dismissedAt,
      };
      return json(remoteOnboarding);
    }
    if (url.includes("/api/onboarding")) return json(remoteOnboarding);
    if (url.includes("/api/instances")) return json({ instances: [] });
    return json({});
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = previousFetch;
  localStorage.clear();
});

function Location() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname + location.search}</output>;
}

function Controls() {
  const { start, resume, skip, state, activeTour, dismissedAt, dismissOnboarding, restoreOnboarding } = useTour();
  const tour = state["getting-started"];
  return (
    <div>
      <button type="button" onClick={() => start("getting-started")}>
        Start tour
      </button>
      {tour?.status === "paused" && (
        <button type="button" onClick={() => resume("getting-started")}>
          Resume tour
        </button>
      )}
      <button type="button" onClick={skip}>
        Skip tour now
      </button>
      <button type="button" onClick={dismissOnboarding}>
        Dismiss getting started
      </button>
      <button type="button" onClick={restoreOnboarding}>
        Restore getting started
      </button>
      <output data-testid="active-tour">{activeTour ?? "none"}</output>
      <output data-testid="tour-state">{tour?.status ?? "none"}</output>
      <output data-testid="tour-index">{tour?.index ?? -1}</output>
      <output data-testid="dismissed">{dismissedAt ?? "shown"}</output>
    </div>
  );
}

function Page({ route, targets }: { route: string; targets: string[] }) {
  return (
    <div>
      <h1>{route}</h1>
      {targets.map((target) => (
        <div key={target} data-tour={target}>
          {target}
        </div>
      ))}
    </div>
  );
}

function renderTours() {
  return render(
    <MemoryRouter initialEntries={["/dashboard"]}>
      <TourProvider>
        <Routes>
          <Route path="/" element={<Page route="Landing" targets={[]} />} />
          <Route path="/dashboard" element={<Page route="Home" targets={["home-welcome", "getting-started", "home-quick-actions"]} />} />
          <Route path="/hosting" element={<Page route="Hosting" targets={["new-tournament", "tournament-list"]} />} />
          <Route path="/setup" element={<Page route="Setup" targets={["setup-page", "setup-tabs"]} />} />
          <Route path="/maintenance" element={<Page route="Maintenance" targets={["maintenance-page", "maintenance-health"]} />} />
          <Route path="/help" element={<Page route="Help" targets={["help-search"]} />} />
        </Routes>
        <Location />
        <Controls />
      </TourProvider>
    </MemoryRouter>,
  );
}

describe("Driver.js guided tours", () => {
  it("starts a real Driver.js tour and moves across pages while saving progress", async () => {
    renderTours();
    fireEvent.click(screen.getByRole("button", { name: "Start tour" }));

    await waitFor(() => expect(driverState.configs.length).toBe(1));
    expect(driverState.drives.at(-1)).toBe(0);
    expect(screen.getByTestId("location").textContent).toBe("/dashboard");
    expect(screen.getByTestId("active-tour").textContent).toBe("getting-started");
    expect(driverState.last.steps[0].element).toBe('[data-tour="home-welcome"]');
    expect(driverState.last.steps[0].popover.progressText).toBe("Step 1 of 7");

    // Next on the same page.
    driverState.last.steps[0].popover.onNextClick();
    await waitFor(() => {
      expect(localStorage.getItem("lintel-tour-state")).toContain('"index":1');
    });
    await waitFor(() => expect(driverState.drives.at(-1)).toBe(1));
    expect(screen.getByTestId("location").textContent).toBe("/dashboard");

    // Next crosses from Home to Tournaments. The provider navigates and starts
    // the driver again on the new page's real element.
    const secondConfig = driverState.last;
    secondConfig.steps[1].popover.onNextClick();
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/hosting"));
    await waitFor(() => expect(driverState.configs.length).toBeGreaterThanOrEqual(2));
    expect(driverState.drives.at(-1)).toBe(2);
    expect(driverState.last.steps[2].element).toBe('[data-tour="new-tournament"]');

    // Progress was also sent to the account.
    await waitFor(() => expect(patches.length).toBeGreaterThan(0));
    expect(JSON.stringify(patches)).toContain('"getting-started"');
    expect(JSON.stringify(patches)).toContain('"index":2');
  });

  it("shows a Skip tour control inside the Driver.js popover", async () => {
    renderTours();
    fireEvent.click(screen.getByRole("button", { name: "Start tour" }));
    await waitFor(() => expect(driverState.configs.length).toBe(1));

    const appended: HTMLButtonElement[] = [];
    driverState.last.onPopoverRender({
      footerButtons: {
        prepend: (node: HTMLButtonElement) => appended.push(node),
        appendChild: () => undefined,
      },
    });
    expect(appended).toHaveLength(1);
    expect(appended[0]!.textContent).toBe("Skip tour");
    expect(appended[0]!.getAttribute("data-tour-skip")).toBe("true");

    fireEvent.click(appended[0]!);
    await waitFor(() => expect(screen.getByTestId("tour-state").textContent).toBe("skipped"));
    expect(screen.getByTestId("active-tour").textContent).toBe("none");
    expect(JSON.parse(localStorage.getItem("lintel-tour-state")!)["getting-started"].status).toBe("skipped");
    await waitFor(() => expect(JSON.stringify(patches)).toContain('"status":"skipped"'));
  });

  it("pauses when the person closes the tour and resumes from the saved step", async () => {
    renderTours();
    fireEvent.click(screen.getByRole("button", { name: "Start tour" }));
    await waitFor(() => expect(driverState.configs.length).toBe(1));

    driverState.last.steps[0].popover.onNextClick();
    await waitFor(() => expect(driverState.drives.at(-1)).toBe(1));

    // This is what Driver.js calls when the close button, Escape or overlay closes it.
    driverState.last.onDestroyed(undefined, {}, { reason: "close" });
    await waitFor(() => expect(screen.getByTestId("tour-state").textContent).toBe("paused"));
    expect(screen.getByTestId("tour-index").textContent).toBe("1");
    expect(screen.getByRole("button", { name: "Resume tour" })).toBeInTheDocument();

    const configsBefore = driverState.configs.length;
    fireEvent.click(screen.getByRole("button", { name: "Resume tour" }));
    await waitFor(() => expect(driverState.configs.length).toBe(configsBefore + 1));
    await waitFor(() => expect(driverState.drives.at(-1)).toBe(1));
    expect(screen.getByTestId("tour-state").textContent).toBe("running");
  });

  it("dismisses the whole getting-started experience across sessions and devices, then restores it", async () => {
    const first = renderTours();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss getting started" }));
    await waitFor(() => expect(screen.getByTestId("dismissed").textContent).not.toBe("shown"));
    expect(JSON.stringify(patches)).toContain('"dismissedAt"');
    await waitFor(() => expect(remoteOnboarding.dismissedAt).toBeGreaterThan(0));
    expect(localStorage.getItem("lintel-onboarding-dismissed")).toBe(String(remoteOnboarding.dismissedAt));

    // A fresh browser/session reads the account progress and stays dismissed.
    first.unmount();
    localStorage.clear();
    renderTours();
    await waitFor(() => expect(screen.getByTestId("dismissed").textContent).toBe(String(remoteOnboarding.dismissedAt)));

    fireEvent.click(screen.getByRole("button", { name: "Restore getting started" }));
    await waitFor(() => expect(screen.getByTestId("dismissed").textContent).toBe("shown"));
    expect(remoteOnboarding.dismissedAt).toBeNull();

    // Starting a skipped tour again restarts from the first step.
    fireEvent.click(screen.getByRole("button", { name: "Start tour" }));
    await waitFor(() => expect(screen.getByTestId("active-tour").textContent).toBe("getting-started"));
    driverState.last.onPopoverRender({
      footerButtons: {
        prepend: (node: HTMLButtonElement) => fireEvent.click(node),
        appendChild: () => undefined,
      },
    });
    await waitFor(() => expect(screen.getByTestId("tour-state").textContent).toBe("skipped"));
    fireEvent.click(screen.getByRole("button", { name: "Start tour" }));
    await waitFor(() => expect(screen.getByTestId("tour-state").textContent).toBe("running"));
    expect(screen.getByTestId("tour-index").textContent).toBe("0");
  });

  it("restarts from the first step and completes after the final step", async () => {
    renderTours();
    fireEvent.click(screen.getByRole("button", { name: "Start tour" }));
    await waitFor(() => expect(driverState.configs.length).toBe(1));

    // Jump through every step. Each Next either stays on the page or navigates.
    for (let step = 0; step < 7; step++) {
      await waitFor(() => expect(driverState.last?.steps?.[step]).toBeTruthy());
      const config = driverState.last;
      await waitFor(() => expect(driverState.drives.at(-1)).toBe(step));
      config.steps[step].popover.onNextClick();
    }

    await waitFor(() => expect(screen.getByTestId("tour-state").textContent).toBe("completed"));
    expect(screen.getByTestId("active-tour").textContent).toBe("none");
    expect(screen.getByTestId("location").textContent).toBe("/help");
  });
});
