import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { readFileSync } from "node:fs";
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

const regularUser = {
  id: "usr_1",
  email: "org@example.test",
  name: "Org",
  role: "user",
  createdAt: Date.now(),
  emailVerified: true,
};

const adminUser = {
  ...regularUser,
  id: "usr_admin",
  email: "admin@example.test",
  name: "Admin",
  role: "admin",
};

function RouteProbe() {
  const location = useLocation();
  return <div data-testid="route">{location.pathname}</div>;
}

function renderShell(initialEntry = "/") {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <AuthProvider>
        <Routes>
          <Route element={<AppShell />}>
            <Route path="*" element={<RouteProbe />} />
          </Route>
        </Routes>
      </AuthProvider>
    </MemoryRouter>,
  );
}

describe("header branding and floating navigation", () => {
  let restoreFetch: (() => void) | undefined;
  let currentUser: Record<string, unknown> = regularUser;

  beforeEach(() => {
    currentUser = regularUser;
    restoreFetch = stubFetch((url) => {
      if (url.includes("/api/auth/me")) return json({ user: currentUser });
      return null;
    });
  });

  afterEach(() => {
    restoreFetch?.();
    restoreFetch = undefined;
  });

  it("shows the existing logo mark and lowercase intel wordmark in the header only", async () => {
    renderShell();
    await waitFor(() => expect(screen.getByTestId("route")).toBeInTheDocument());

    const brand = screen.getByRole("link", { name: "Lintel home" });
    expect(brand).toHaveTextContent("intel");
    expect(brand.querySelector("svg")).not.toBeNull();
    expect(brand.textContent).toBe("intel");
    // The page title and description keep the product name Lintel.
    const html = readFileSync("index.html", "utf8");
    expect(html).toContain("<title>Lintel — Run your debate tournament, not the spreadsheet chaos</title>");
    expect(html).toContain(
      "content=\"Run your debate tournament with Lintel. Set up participants, publish matchups, track results and manage your tournament website in one place.\"",
    );
  });

  it("keeps Lintel naming in other product-facing places", () => {
    const logoFiles = [
      "public/logo/logo-horizontal.svg",
      "public/logo/logo-primary.svg",
      "public/logo/symbol.svg",
      "public/logo/symbol-inverse.svg",
    ];
    for (const file of logoFiles) {
      expect(readFileSync(file, "utf8")).toContain('aria-label="Lintel"');
    }
    const authRoutes = readFileSync("src/server/auth/routes.ts", "utf8");
    expect(authRoutes).toContain("Verify your Lintel email address");
    expect(authRoutes).toContain("Reset your Lintel password");
    expect(authRoutes).not.toMatch(/\bIntel\b/);
    const legal = readFileSync("src/pages/Legal.tsx", "utf8");
    expect(legal).toContain("Lintel legal");
    expect(legal).not.toMatch(/\bIntel\b/);
    const help = readFileSync("src/pages/Help.tsx", "utf8");
    expect(help).toContain("What is Lintel?");
    expect(help).not.toMatch(/\bIntel\b/);
    const sw = readFileSync("public/sw.js", "utf8");
    expect(sw).toContain("Lintel");
  });

  it("replaces the hamburger with exactly three primary destinations and More", async () => {
    renderShell("/dashboard");
    await waitFor(() => expect(screen.getByTestId("route")).toBeInTheDocument());

    expect(screen.queryByLabelText(/open navigation/i)).toBeNull();
    expect(screen.queryByLabelText(/close navigation/i)).toBeNull();
    expect(document.querySelector("#mobile-nav")).toBeNull();

    const nav = screen.getByRole("navigation", { name: "Primary navigation" });
    expect(nav.className).toContain("lintel-float-nav");
    expect(nav.querySelector(".lintel-glass-nav")).not.toBeNull();

    const links = within(nav).getAllByRole("link");
    expect(links).toHaveLength(3);
    expect(links.map((link) => link.getAttribute("href"))).toEqual(["/dashboard", "/hosting", "/assistant"]);
    expect(within(nav).getByRole("link", { name: /^Dashboard$/ })).toHaveAttribute("aria-current", "page");
    expect(within(nav).getByRole("link", { name: /^Tournaments$/ })).toHaveAttribute("href", "/hosting");
    expect(within(nav).getByRole("link", { name: /^Assistant$/ })).toHaveAttribute("href", "/assistant");

    const more = within(nav).getByRole("button", { name: "More" });
    expect(more).toHaveAttribute("aria-haspopup", "menu");
    expect(more).toHaveAttribute("aria-expanded", "false");
    expect(within(nav).queryByRole("link", { name: /Setup/i })).toBeNull();
  });

  it("opens More with every remaining destination and no duplicates", async () => {
    renderShell();
    await waitFor(() => expect(screen.getByTestId("route")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "More" }));
    const menu = screen.getByRole("menu", { name: "More destinations" });
    expect(within(menu).getByRole("group", { name: "Run and prepare" })).toBeInTheDocument();
    expect(within(menu).getByRole("group", { name: "Support" })).toBeInTheDocument();

    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((item) => ({ href: item.getAttribute("href"), label: item.textContent }))).toEqual([
      { href: "/setup", label: "Setup" },
      { href: "/maintenance", label: "Health & backups" },
      { href: "/help", label: "Help" },
    ]);
    for (const primary of ["Home", "Tournaments", "Assistant"]) {
      expect(within(menu).queryByRole("menuitem", { name: new RegExp(`^${primary}$`) })).toBeNull();
    }
    // Menu items use icons beside readable labels.
    for (const item of items) expect(item.querySelector("svg")).not.toBeNull();
  });

  it("navigates from More, closes the menu, and highlights the active destination", async () => {
    renderShell();
    await waitFor(() => expect(screen.getByTestId("route")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Setup" }));
    expect(screen.getByTestId("route")).toHaveTextContent("/setup");
    await waitFor(() => expect(screen.queryByRole("menu", { name: "More destinations" })).toBeNull());

    const more = screen.getByRole("button", { name: "More" });
    expect(more).toHaveAttribute("aria-current", "page");
    expect(more.className).toContain("lintel-float-nav-active");

    fireEvent.click(more);
    const menu = screen.getByRole("menu", { name: "More destinations" });
    expect(within(menu).getByRole("menuitem", { name: "Setup" })).toHaveAttribute("aria-current", "page");
    expect(within(menu).getByRole("menuitem", { name: "Setup" }).className).toContain("bg-signal/20");
    expect(within(menu).getByRole("menuitem", { name: "Help" })).not.toHaveAttribute("aria-current");

    fireEvent.click(within(menu).getByRole("menuitem", { name: "Help" }));
    expect(screen.getByTestId("route")).toHaveTextContent("/help");
    await waitFor(() => expect(screen.queryByRole("menu", { name: "More destinations" })).toBeNull());
  });

  it("closes More on outside click and Escape, returning focus to More on Escape", async () => {
    renderShell();
    await waitFor(() => expect(screen.getByTestId("route")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "More" }));
    expect(screen.getByRole("menu", { name: "More destinations" })).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("menu", { name: "More destinations" })).toBeNull();

    const more = screen.getByRole("button", { name: "More" });
    fireEvent.click(more);
    expect(screen.getByRole("menu", { name: "More destinations" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "More destinations" })).toBeNull();
    expect(document.activeElement).toBe(more);
  });

  it("supports keyboard opening and arrow-key navigation inside More", async () => {
    renderShell();
    await waitFor(() => expect(screen.getByTestId("route")).toBeInTheDocument());

    const more = screen.getByRole("button", { name: "More" });
    more.focus();
    fireEvent.keyDown(more, { key: "ArrowDown" });
    const menu = screen.getByRole("menu", { name: "More destinations" });
    const items = within(menu).getAllByRole("menuitem");
    expect(document.activeElement).toBe(items[0]);

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "ArrowUp" });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "End" });
    expect(document.activeElement).toBe(items[items.length - 1]);
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Home" });
    expect(document.activeElement).toBe(items[0]);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "More destinations" })).toBeNull();
    expect(document.activeElement).toBe(more);
  });

  it("shows admin destinations only to administrators", async () => {
    const first = renderShell();
    await waitFor(() => expect(screen.getByTestId("route")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    expect(screen.queryByRole("menuitem", { name: "Admin panel" })).toBeNull();
    first.unmount();

    currentUser = adminUser;
    restoreFetch?.();
    restoreFetch = stubFetch((url) => {
      if (url.includes("/api/auth/me")) return json({ user: adminUser });
      return null;
    });
    renderShell();
    await waitFor(() => expect(screen.getByTestId("route")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    const admin = screen.getByRole("menuitem", { name: "Admin panel" });
    expect(admin).toHaveAttribute("href", "/admin");
    expect(within(screen.getByRole("group", { name: "Admin" })).getByRole("menuitem", { name: "Admin panel" })).toBe(admin);
  });

  it("keeps the account menu independent and closes it with Escape", async () => {
    renderShell();
    await waitFor(() => expect(screen.getByTestId("route")).toBeInTheDocument());
    fireEvent.click(screen.getByLabelText("Account menu"));
    expect(screen.getByText("Your account")).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /billing/i })).toHaveAttribute("href", "/billing");
    expect(screen.queryByRole("menuitem", { name: /admin panel/i })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByText("Your account")).toBeNull();
  });

  it("uses compact responsive glass surfaces, safe-area spacing and reduced motion safeguards", async () => {
    renderShell();
    await waitFor(() => expect(screen.getByTestId("route")).toBeInTheDocument());

    const nav = screen.getByRole("navigation", { name: "Primary navigation" });
    const home = within(nav).getByRole("link", { name: /^Dashboard$/ });
    const more = within(nav).getByRole("button", { name: "More" });
    // Mobile stacks icon over label; desktop switches to a row.
    expect(home.className).toContain("flex-col");
    expect(home.className).toContain("sm:flex-row");
    expect(more.className).toContain("flex-col");
    expect(more.className).toContain("sm:flex-row");

    fireEvent.click(more);
    const menu = screen.getByRole("menu", { name: "More destinations" });
    expect(menu.className).toContain("lintel-glass-menu");
    expect(menu.className).toContain("lintel-more-menu");
    expect(menu.className).toContain("w-[min(17rem,calc(100vw-1rem))]");
    expect(menu.className).toContain("max-h-[min(24rem,calc(100dvh-7rem))]");

    const css = readFileSync("src/index.css", "utf8");
    expect(css).toContain(".lintel-glass-nav");
    expect(css).toContain(".lintel-more-menu");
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
