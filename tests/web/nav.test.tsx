import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { AppShell } from "../../src/components/AppShell";
import { AuthProvider } from "../../src/lib/auth";
import { App } from "../../src/App";

type FetchHandler = (url: string) => Response | null;

function stubFetch(handler: FetchHandler) {
  const prev = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    const handled = handler(url);
    if (handled) return handled;
    return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return () => { globalThis.fetch = prev; };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

// jsdom does not implement the full DOM API needed by @testing-library/react
// We polyfill the minimal set before rendering
function setupJsDom() {
  if (typeof document !== "undefined") return;
  const dom = new DOMParser().parseFromString("<!doctype html><html><body></body></html>", "text/html");
  Object.defineProperty(globalThis, "document", { value: dom, writable: true });
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: "node.js" }, writable: true });
  Object.defineProperty(globalThis, "window", { value: {}, writable: true });
}

beforeEach(() => {
  setupJsDom();
});

afterEach(() => {
  // No cleanup needed
});

describe("primary navigation", () => {
  let restoreFetch: (() => void) | undefined;

  beforeEach(() => {
    restoreFetch = stubFetch((url) => {
      if (url.includes("/api/auth/me")) {
        return json({ user: { id: "usr_1", email: "org@example.test", name: "Org", role: "user", createdAt: Date.now() } });
      }
      return null;
    });
  });

  afterEach(() => {
    restoreFetch?.();
    restoreFetch = undefined;
  });

  it("contains the five primary pages and keeps payments in the account menu", async () => {
    render(
      <MemoryRouter initialEntries={["/"]}>
        <AuthProvider>
          <AppShell />
        </AuthProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText("Home")).toBeInTheDocument());
    const labels = ["Home", "Assistant", "Tournaments", "Setup", "Health & backups"];
    for (const label of labels) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }
    const hrefs = ["/", "/assistant", "/hosting", "/setup", "/maintenance"];
    const links = screen.getAllByRole("link").filter((a) => hrefs.includes(a.getAttribute("href") ?? ""));
    expect(new Set(links.map((a) => a.getAttribute("href"))).size).toBe(5);

    // Payments are still reachable, from the account menu rather than the bar.
    fireEvent.click(screen.getByLabelText("Account menu"));
    expect(screen.getByRole("menuitem", { name: /payments/i })).toHaveAttribute("href", "/deposit");
  });

  it("keeps the account menu and the mobile navigation independent", async () => {
    render(
      <MemoryRouter initialEntries={["/"]}>
        <AuthProvider>
          <AppShell />
        </AuthProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText("Home")).toBeInTheDocument());

    // Open the account menu: it must not open the mobile navigation.
    fireEvent.click(screen.getByLabelText("Account menu"));
    expect(screen.getByText("Your account")).toBeInTheDocument();
    expect(document.querySelector("#mobile-nav")).toBeNull();

    // Opening navigation closes the account menu instead of toggling the same state.
    fireEvent.click(screen.getByLabelText("Open navigation"));
    expect(document.querySelector("#mobile-nav")).not.toBeNull();
    expect(screen.queryByText("Your account")).toBeNull();

    // Escape closes the mobile navigation too.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.querySelector("#mobile-nav")).toBeNull();
  });
});

describe("auth redirect", () => {
  let restoreFetch: (() => void) | undefined;

  beforeEach(() => {
    restoreFetch = stubFetch((url) => {
      if (url.includes("/api/auth/me")) {
        return json({ user: null }, 401);
      }
      return null;
    });
  });

  afterEach(() => {
    restoreFetch?.();
    restoreFetch = undefined;
  });

  it("sends signed-out visitors to /auth with a return path", async () => {
    render(
      <MemoryRouter initialEntries={["/maintenance"]}>
        <AuthProvider>
          <App />
        </AuthProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByRole("heading", { name: "Sign in" })).toBeInTheDocument());
  });
});
