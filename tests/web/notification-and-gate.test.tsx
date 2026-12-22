import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter } from "react-router-dom";
import { AuthProvider } from "../../src/lib/auth";
import { SubscriptionProvider } from "../../src/lib/subscription";
import { SubscriptionGateProvider, useSubscriptionGate } from "../../src/components/SubscriptionGate";
import { Toaster, toast, dismiss, promise as promiseToast } from "../../src/components/Toast";

/**
 * These tests exercise the real providers, the real Sonner queue and the real
 * paywall. Only the network is stubbed.
 */

type Access = {
  status: string;
  active: boolean;
  graceUntil: number | null;
  currentPeriodEnd: number | null;
  cancelAtPeriodEnd: boolean;
  plan: {
    currency: string;
    amountMinor: number;
    interval: string;
    label: string;
    available: boolean;
    error: string | null;
  };
};

function access(overrides: Partial<Access> = {}): Access {
  return {
    status: "unpaid",
    active: false,
    graceUntil: null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    plan: {
      currency: "NGN",
      amountMinor: 1500000,
      interval: "monthly",
      label: "₦15,000",
      available: true,
      error: null,
    },
    ...overrides,
  };
}

let currentAccess = access();

function stubApi() {
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/auth/me")) {
      return new Response(
        JSON.stringify({
          user: { id: "u1", email: "owner@example.test", name: "Owner", role: "user", createdAt: 1 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.includes("/api/billing/access")) {
      return new Response(JSON.stringify(currentAccess), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return () => {
    globalThis.fetch = previous;
  };
}

function Harness() {
  const { gate } = useSubscriptionGate();
  const [name, setName] = useState("Northern Open");
  const [runs, setRuns] = useState(0);
  const [freeRuns, setFreeRuns] = useState(0);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void gate("maintenance.backup", async () => {
          setRuns((value) => value + 1);
        });
      }}
    >
      <label htmlFor="name">Tournament name</label>
      <input id="name" aria-label="Tournament name" value={name} onChange={(event) => setName(event.target.value)} />
      <button type="submit">Create backup</button>
      <button
        type="button"
        onClick={() => {
          void gate("tournament.create", async () => {
            setFreeRuns((value) => value + 1);
          });
        }}
      >
        Run tournament tool
      </button>
      <output data-testid="runs">{runs}</output>
      <output data-testid="free-runs">{freeRuns}</output>
    </form>
  );
}

function renderApp() {
  return render(
    <MemoryRouter initialEntries={["/hosting"]}>
      <AuthProvider>
        <SubscriptionProvider>
          <SubscriptionGateProvider>
            <Harness />
            <Toaster />
          </SubscriptionGateProvider>
        </SubscriptionProvider>
      </AuthProvider>
    </MemoryRouter>,
  );
}

async function waitForAccess() {
  await waitFor(() => expect(screen.getByTestId("runs")).toBeInTheDocument());
  // The gate reads a loaded state before deciding; one tick is enough.
  await act(async () => {
    await Promise.resolve();
  });
}

describe("subscription gate", () => {
  let restore: (() => void) | undefined;

  beforeEach(() => {
    currentAccess = access();
    restore = stubApi();
  });

  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  it("explains the restriction and keeps the typed form" , async () => {
    renderApp();
    await waitForAccess();
    const input = screen.getByLabelText("Tournament name") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Regent Open" } });
    fireEvent.click(screen.getByRole("button", { name: "Create backup" }));

    const sheet = await screen.findByTestId("subscription-paywall");
    expect(sheet).toHaveTextContent("Lintel Pro");
    expect(sheet).toHaveTextContent("You tried to create a backup.");
    expect(sheet).toHaveTextContent("₦15,000");
    expect(sheet).toHaveTextContent(/active subscription/i);
    expect(screen.getByTestId("runs").textContent).toBe("0");
    expect(input.value).toBe("Regent Open");

    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    await waitFor(() => expect(screen.queryByTestId("subscription-paywall")).toBeNull());
    expect(input.value).toBe("Regent Open");
    expect(screen.getByTestId("runs").textContent).toBe("0");
  });

  it("allows every tournament tool on the Free plan without a paywall", async () => {
    renderApp();
    await waitForAccess();
    fireEvent.click(screen.getByRole("button", { name: "Run tournament tool" }));
    await waitFor(() => expect(screen.getByTestId("free-runs").textContent).toBe("1"));
    expect(screen.queryByTestId("subscription-paywall")).toBeNull();
  });

  it("reopens when the same locked action is clicked again", async () => {
    renderApp();
    await waitForAccess();
    fireEvent.click(screen.getByRole("button", { name: "Create backup" }));
    await screen.findByTestId("subscription-paywall");
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    await waitFor(() => expect(screen.queryByTestId("subscription-paywall")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "Create backup" }));
    expect(await screen.findByTestId("subscription-paywall")).toBeInTheDocument();
    expect(screen.getByTestId("runs").textContent).toBe("0");
  });

  it("runs the action for an active subscriber without a paywall", async () => {
    currentAccess = access({ status: "active", active: true });
    renderApp();
    await waitForAccess();
    fireEvent.click(screen.getByRole("button", { name: "Create backup" }));
    await waitFor(() => expect(screen.getByTestId("runs").textContent).toBe("1"));
    expect(screen.queryByTestId("subscription-paywall")).toBeNull();
  });

  it("keeps running for a past due account inside the grace period", async () => {
    currentAccess = access({ status: "past_due", active: true, graceUntil: Date.now() + 86_400_000 });
    renderApp();
    await waitForAccess();
    fireEvent.click(screen.getByRole("button", { name: "Create backup" }));
    await waitFor(() => expect(screen.getByTestId("runs").textContent).toBe("1"));
    expect(screen.queryByTestId("subscription-paywall")).toBeNull();
  });

  it("stops an expired account and says what is still available", async () => {
    currentAccess = access({ status: "expired", active: false });
    renderApp();
    await waitForAccess();
    fireEvent.click(screen.getByRole("button", { name: "Create backup" }));
    const sheet = await screen.findByTestId("subscription-paywall");
    expect(sheet).toHaveTextContent("Your subscription has ended.");
    expect(sheet).toHaveTextContent(/public tournament pages stay available/i);
    expect(screen.getByTestId("runs").textContent).toBe("0");
  });

  it("explains a pending payment and offers a status check", async () => {
    currentAccess = access({ status: "pending", active: false });
    renderApp();
    await waitForAccess();
    fireEvent.click(screen.getByRole("button", { name: "Create backup" }));
    const sheet = await screen.findByTestId("subscription-paywall");
    expect(sheet).toHaveTextContent(/payment is still being confirmed/i);
    expect(screen.getByRole("button", { name: "Check status" })).toBeInTheDocument();
  });

  it("offers Continue after the subscription becomes active, without auto-running", async () => {
    renderApp();
    await waitForAccess();
    fireEvent.click(screen.getByRole("button", { name: "Create backup" }));
    await screen.findByTestId("subscription-paywall");

    currentAccess = access({ status: "active", active: true });
    fireEvent.click(screen.getByRole("button", { name: "Check status" }));
    const carryOn = await screen.findByRole("button", { name: "Continue" });
    expect(screen.getByTestId("runs").textContent).toBe("0");

    fireEvent.click(carryOn);
    await waitFor(() => expect(screen.getByTestId("runs").textContent).toBe("1"));
  });

  it("opens the same explanation when the backend reports the restriction", async () => {
    renderApp();
    await waitForAccess();
    act(() => {
      window.dispatchEvent(
        new CustomEvent("lintel:subscription-required", {
          detail: { feature: "tournament.content", subscriptionStatus: "expired" },
        }),
      );
    });
    const sheet = await screen.findByTestId("subscription-paywall");
    expect(sheet).toHaveTextContent("You tried to edit rounds, motions, teams and draws.");
  });
});

describe("notifications", () => {
  // Sonner keeps one queue for the page; start each test from an empty one.
  beforeEach(async () => {
    act(() => dismiss());
    await waitFor(() => expect(document.querySelectorAll("[data-sonner-toast]").length).toBe(0));
  });

  it("shows each type with its own look and closes on demand", async () => {
    render(<Toaster />);
    act(() => {
      toast.success("Tournament created. Your Tabbycat site is being prepared.");
      toast.error("Import couldn't be completed. Your existing tournament data is unchanged.");
      toast.warning("Your card expires next month.");
      toast.info("Checkout opened in Paystack.");
    });

    await waitFor(() => {
      expect(screen.getByText(/Tournament created/)).toBeInTheDocument();
      expect(screen.getByText(/Import couldn't be completed/)).toBeInTheDocument();
      expect(screen.getByText(/card expires next month/)).toBeInTheDocument();
      expect(screen.getByText(/Checkout opened/)).toBeInTheDocument();
    });
    const types = Array.from(document.querySelectorAll("[data-sonner-toast]")).map((node) =>
      node.getAttribute("data-type"),
    );
    expect(types).toEqual(expect.arrayContaining(["success", "error", "warning", "info"]));
    // The toast surface is sized for a narrow screen, not a fixed desktop box.
    const style = (document.querySelector("[data-sonner-toast]") as HTMLElement).getAttribute("style") ?? "";
    // CSS serializers may write the subtraction either way; both mean the
    // toast is capped to the viewport minus 1.5rem on a narrow screen.
    expect(style).toMatch(/width:\s*min\(23rem,\s*(?:100vw\s*-\s*1\.5rem|-1\.5rem\s*\+\s*100vw)\)/);
  });

  it("runs an action button and dismisses the notification", async () => {
    let retried = 0;
    render(<Toaster />);
    let id = "";
    act(() => {
      id = toast.error({
        description: "The import could not finish. Your data is unchanged.",
        action: { label: "Retry", onClick: () => { retried += 1; } },
      });
    });
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    expect(retried).toBe(1);

    act(() => dismiss(id));
    await waitFor(() => expect(screen.queryByText(/import could not finish/)).toBeNull());
  });

  it("turns a loading notification into the settled result", async () => {
    render(<Toaster />);
    let resolve!: (value: string) => void;
    const work = new Promise<string>((done) => {
      resolve = done;
    });
    act(() => {
      void promiseToast(work, {
        loading: "Starting the import…",
        success: "Import finished. Your tournament now has this data.",
        error: "The import could not finish.",
      });
    });
    expect(await screen.findByText("Starting the import…")).toBeInTheDocument();
    act(() => resolve("ok"));
    expect(await screen.findByText("Import finished. Your tournament now has this data.")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("Starting the import…")).toBeNull());
  });

  it("replaces a repeated notification instead of stacking a stale timer", async () => {
    render(<Toaster />);
    act(() => {
      toast.info({ id: "renewal", description: "Checking your subscription…" });
      toast.success({ id: "renewal", description: "Subscription active." });
    });
    await waitFor(() => expect(screen.getByText("Subscription active.")).toBeInTheDocument());
    expect(screen.queryByText("Checking your subscription…")).toBeNull();
    expect(document.querySelectorAll("[data-sonner-toast]").length).toBe(1);
  });
});

