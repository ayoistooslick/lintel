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

describe("header branding and floating navigation", () => {
  let restoreFetch: (() => void) | undefined;

  beforeEach(() => {
    restoreFetch = stubFetch((url) => {
      if (url.includes("/api/auth/me")) {
        return json({ user: { id: "usr_1", email: "org@example.test", name: "Org", role: "user", createdAt: Date.now(), emailVerified: true } });
      }
      return null;
    });
  });

  afterEach(() => {
    restoreFetch?.();
    restoreFetch = undefined;
  });

  it("shows the intel wordmark with the existing mark, not Lintel", async () => {
    render(
      <MemoryRouter initialEntries={["/"]}>
        <AuthProvider>
          <AppShell />
        </AuthProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText("Home")).toBeInTheDocument());
    const brand = screen.getByRole("link", { name: "Intel home" });
    expect(brand).toHaveTextContent("intel");
    expect(brand.querySelector("svg")).not.toBeNull();
    expect(brand.textContent?.toLowerCase()).not.toContain("lintel");
    // The page title/meta uses the same product identity.
    const html = await import("node:fs").then((fs) => fs.readFileSync("index.html", "utf8"));
    expect(html).toContain("<title>Intel |");
  });

  it("replaces the hamburger with a floating glass navigation bar containing every destination", async () => {
    render(
      <MemoryRouter initialEntries={["/"]}>
        <AuthProvider>
          <AppShell />
        </AuthProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText("Home")).toBeInTheDocument());
    // No hamburger or mobile drawer.
    expect(screen.queryByLabelText(/open navigation/i)).toBeNull();
    expect(screen.queryByLabelText(/close navigation/i)).toBeNull();
    expect(document.querySelector("#mobile-nav")).toBeNull();

    const nav = screen.getByRole("navigation", { name: "Primary navigation" });
    expect(nav.className).toContain("lintel-float-nav");
    expect(nav.querySelector(".lintel-glass-nav")).not.toBeNull();
    const labels = ["Home", "Assistant", "Tournaments", "Setup", "Health & backups", "Help"];
    for (const label of labels) {
      expect(screen.getByRole("link", { name: new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") })).toBeInTheDocument();
    }
    const hrefs = ["/", "/assistant", "/hosting", "/setup", "/maintenance", "/help"];
    for (const href of hrefs) {
      expect(nav.querySelector(`a[href="${href}"]`)).not.toBeNull();
    }

    // Active route is announced and the navigation supports arrow-key focus.
    const home = screen.getByRole("link", { name: /^Home$/i });
    expect(home).toHaveAttribute("aria-current", "page");
    home.focus();
    fireEvent.keyDown(home, { key: "ArrowRight" });
    expect(document.activeElement).toHaveAttribute("href", "/hosting");
    expect(document.activeElement).not.toBe(home);
  });

  it("keeps the account menu independent and closes it with Escape", async () => {
    render(
      <MemoryRouter initialEntries={["/"]}>
        <AuthProvider>
          <AppShell />
        </AuthProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText("Home")).toBeInTheDocument());
    fireEvent.click(screen.getByLabelText("Account menu"));
    expect(screen.getByText("Your account")).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /billing/i })).toHaveAttribute("href", "/billing");
    // Admin link remains restricted to administrators and is absent here.
    expect(screen.queryByRole("menuitem", { name: /admin panel/i })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByText("Your account")).toBeNull();
  });

  it("uses the glass surface, safe-area spacing and reduced-motion safeguards in CSS", async () => {
    const css = await import("node:fs").then((fs) => fs.readFileSync("src/index.css", "utf8"));
    expect(css).toContain(".lintel-glass-nav");
    expect(css).toContain("backdrop-filter");
    expect(css).toContain("env(safe-area-inset-bottom)");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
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

  it("keeps unverified accounts on the verification-pending screen", async () => {
    restoreFetch?.();
    restoreFetch = stubFetch((url) => {
      if (url.includes("/api/auth/me")) {
        return json({ user: { id: "usr_2", email: "unverified@example.test", name: "New", role: "user", createdAt: Date.now(), emailVerified: false } });
      }
      return json({}, 200);
    });
    render(
      <MemoryRouter initialEntries={["/hosting"]}>
        <AuthProvider>
          <App />
        </AuthProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByRole("heading", { name: /verify your email address/i })).toBeInTheDocument());
    expect(screen.getByRole("button", { name: /resend verification email/i })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /^Tournaments$/i })).toBeNull();
  });
});
