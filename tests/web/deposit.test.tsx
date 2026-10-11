import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { DepositPage } from "../../src/pages/Deposit";

// Polyfill the DOM globals that jsdom provides but node doesn't expose
// (Vitest jsdom env sometimes doesn't set these before tests run)
function ensureDomGlobals() {
  if (typeof document !== "undefined") return;
  const w = globalThis.window;
  const d = w?.document;
  if (!d) return;
  Object.defineProperty(globalThis, "document", {
    value: d,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(globalThis, "navigator", {
    value: w.navigator,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(globalThis, "window", {
    value: w,
    writable: true,
    configurable: true,
  });
}

// Run after all other beforeEach hooks and after the vitest jsdom env
// has fully initialized. This is the fallback when the global
// is not yet available at test start.
afterEach(() => {
  if (typeof document === "undefined" || document.nodeType !== 9) {
    ensureDomGlobals();
  }
});

function stubFetch() {
  const prev = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/deposit")) {
      return new Response(
        JSON.stringify({ available: false, message: "Deposits are not available yet. Lintel is currently free for all tournament hosts." }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return () => { globalThis.fetch = prev; };
}

describe("Deposit page", () => {
  let restoreFetch: (() => void) | undefined;

  beforeEach(() => {
    restoreFetch = stubFetch();
  });

  afterEach(() => {
    restoreFetch?.();
    restoreFetch = undefined;
  });

  it("states that deposits are unavailable", async () => {
    render(
      <MemoryRouter initialEntries={["/deposit"]}>
        <DepositPage />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText("Deposits are unavailable")).toBeInTheDocument());
    expect(screen.getByText(/free for all tournament hosts/i)).toBeInTheDocument();
  });

  it("contains no payment collection controls", async () => {
    const { container } = render(
      <MemoryRouter initialEntries={["/deposit"]}>
        <DepositPage />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText("Deposits are unavailable")).toBeInTheDocument());
    expect(container.querySelector("input")).toBeNull();
    expect(container.querySelector("form")).toBeNull();
    expect(screen.queryByText(/card number|cvv|billing|pay now|deposit funds/i)).toBeNull();
  });
});
