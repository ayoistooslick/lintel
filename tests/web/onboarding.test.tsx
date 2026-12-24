import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { TourProvider, useTour } from "../../src/lib/tour";
import { AuthProvider } from "../../src/lib/auth";
import { OnboardingPage } from "../../src/pages/Onboarding";
import { App } from "../../src/App";

const driverState = vi.hoisted(() => ({
  configs: [] as any[],
  drives: [] as number[],
}));

vi.mock("driver.js", () => ({
  driver: (config: any) => {
    driverState.configs.push(config);
    return {
      drive: (index = 0) => driverState.drives.push(index),
      destroy: () => undefined,
    };
  },
}));

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const user = {
  id: "usr_onboard",
  email: "new@example.test",
  name: "New Organiser",
  role: "user",
  createdAt: 1,
  emailVerified: true,
};

let remoteOnboarding: {
  checklist: Record<string, boolean>;
  tourState: Record<string, any>;
  dismissedAt: number | null;
} = { checklist: {}, tourState: {}, dismissedAt: null };

const originalFetch = globalThis.fetch;

function stubApi(opts: { signedIn?: boolean; dismissedAt?: number | null } = {}) {
  remoteOnboarding = { checklist: {}, tourState: {}, dismissedAt: opts.dismissedAt ?? null };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/auth/me")) {
      if (opts.signedIn === false) return json({ error: { code: "unauthorized" } }, 401);
      return json({ user });
    }
    if (url.includes("/api/onboarding") && init?.method === "PATCH") {
      const body = init.body ? JSON.parse(String(init.body)) : {};
      remoteOnboarding = {
        checklist: { ...remoteOnboarding.checklist, ...(body.checklist ?? {}) },
        tourState: { ...remoteOnboarding.tourState, ...(body.tourState ?? {}) },
        dismissedAt: body.dismissedAt !== undefined ? body.dismissedAt : remoteOnboarding.dismissedAt,
      };
      return json(remoteOnboarding);
    }
    if (url.includes("/api/onboarding")) return json(remoteOnboarding);
    if (url.includes("/api/instances")) return json({ instances: [] });
    if (url.includes("/api/activity")) return json({ jobs: [], setupRequests: [], maintenanceTasks: [], upcomingMaintenance: [] });
    if (url.includes("/api/hosting/status")) return json({ hostingAvailable: true });
    if (url.includes("/api/billing/access")) {
      return json({
        status: "free",
        active: false,
        graceUntil: null,
        currentPeriodEnd: null,
        cancelAtPeriodEnd: false,
        plan: { currency: "NGN", amountMinor: 0, interval: "monthly", label: "Free", available: true, error: null },
      });
    }
    return json({});
  }) as typeof fetch;
}

beforeEach(() => {
  driverState.configs = [];
  driverState.drives = [];
  localStorage.clear();
  sessionStorage.clear();
  stubApi();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  localStorage.clear();
  sessionStorage.clear();
});

function TourProbe() {
  const location = useLocation();
  const { activeTour, state, dismissedAt } = useTour();
  const navigate = useNavigate();
  return (
    <div>
      <output data-testid="location">{location.pathname + location.search}</output>
      <output data-testid="active-tour">{activeTour ?? "none"}</output>
      <output data-testid="tour-state">{state["getting-started"]?.status ?? "none"}</output>
      <output data-testid="tour-index">{state["getting-started"]?.index ?? -1}</output>
      <output data-testid="dismissed">{dismissedAt ?? "shown"}</output>
      <button type="button" onClick={() => navigate(-1)}>
        Browser back
      </button>
      <button type="button" onClick={() => navigate(1)}>
        Browser forward
      </button>
    </div>
  );
}

function DashboardProbe() {
  return (
    <div>
      <h1>Dashboard</h1>
      <div data-tour="home-welcome">Welcome card</div>
      <div data-tour="getting-started">Checklist</div>
    </div>
  );
}

function renderOnboarding(initial = "/onboarding") {
  return render(
    <MemoryRouter initialEntries={[initial]}>
      <AuthProvider>
        <TourProvider>
          <Routes>
            <Route path="/onboarding" element={<OnboardingPage />} />
            <Route path="/dashboard" element={<DashboardProbe />} />
            <Route path="/" element={<h1>Landing</h1>} />
            <Route path="/auth" element={<h1>Sign in route</h1>} />
          </Routes>
          <TourProbe />
        </TourProvider>
      </AuthProvider>
    </MemoryRouter>,
  );
}

describe("onboarding flow and routes", () => {
  it("keeps landing, auth, onboarding and dashboard on distinct routes", async () => {
    stubApi({ signedIn: false });
    const landing = render(
      <MemoryRouter initialEntries={["/"]}>
        <AuthProvider>
          <App />
        </AuthProvider>
      </MemoryRouter>,
    );
    expect(
      await screen.findByRole("heading", { name: /i built lintel to make running debate tournaments easier/i }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /let's set up your tournament/i })).toBeNull();
    landing.unmount();

    stubApi();
    render(
      <MemoryRouter initialEntries={["/onboarding"]}>
        <AuthProvider>
          <App />
        </AuthProvider>
      </MemoryRouter>,
    );
    expect(
      await screen.findByRole("heading", { name: /let's set up your tournament/i }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /i built lintel/i })).toBeNull();
    expect(screen.getByRole("button", { name: "Start Tour" })).toBeInTheDocument();
  });

  it("starts the real tour on Start Tour instead of returning to the landing page", async () => {
    renderOnboarding();
    await waitFor(() => expect(screen.getByRole("button", { name: "Start Tour" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Start Tour" }));

    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/dashboard"));
    await waitFor(() => expect(driverState.configs.length).toBe(1));
    expect(driverState.drives.at(-1)).toBe(0);
    expect(screen.getByTestId("active-tour").textContent).toBe("getting-started");
    expect(screen.getByTestId("tour-state").textContent).toBe("running");
    expect(screen.getByTestId("location").textContent).not.toBe("/");
  });

  it("pauses on browser back and keeps working with forward and resume", async () => {
    renderOnboarding();
    await waitFor(() => expect(screen.getByRole("button", { name: "Start Tour" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Start Tour" }));
    await waitFor(() => expect(driverState.configs.length).toBe(1));

    fireEvent.click(screen.getByRole("button", { name: "Browser back" }));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/onboarding"));
    await waitFor(() => expect(screen.getByTestId("tour-state").textContent).toBe("paused"));
    expect(screen.getByTestId("active-tour").textContent).toBe("none");
    expect(screen.getByRole("button", { name: "Continue the tour" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Browser forward" }));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/dashboard"));
    // Returning to the page does not restart or force a redirect.
    expect(screen.getByTestId("tour-state").textContent).toBe("paused");

    fireEvent.click(screen.getByRole("button", { name: "Browser back" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Continue the tour" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Continue the tour" }));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/dashboard"));
    await waitFor(() => expect(driverState.configs.length).toBe(2));
    expect(screen.getByTestId("tour-state").textContent).toBe("running");
  });

  it("restores a running tour at the same step after a refresh", async () => {
    const first = renderOnboarding();
    await waitFor(() => expect(screen.getByRole("button", { name: "Start Tour" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Start Tour" }));
    await waitFor(() => expect(driverState.configs.length).toBe(1));
    driverState.configs.at(-1).steps[0].popover.onNextClick();
    await waitFor(() => expect(screen.getByTestId("tour-index").textContent).toBe("1"));
    await waitFor(() => expect(driverState.drives.at(-1)).toBe(1));

    // Simulate a refresh: a new provider mounts with only persisted localStorage.
    first.unmount();
    renderOnboarding("/dashboard");
    await waitFor(() => expect(screen.getByTestId("active-tour").textContent).toBe("getting-started"));
    await waitFor(() => expect(driverState.drives.at(-1)).toBe(1));
    expect(screen.getByTestId("tour-index").textContent).toBe("1");
    expect(screen.getByTestId("location").textContent).toBe("/dashboard");
  });

  it("does not show onboarding again to a returning user", async () => {
    stubApi({ dismissedAt: Date.now() - 1000 });
    renderOnboarding();
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/dashboard"));
    expect(screen.queryByRole("button", { name: "Start Tour" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Dashboard" })).toBeInTheDocument();
  });
});
