import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { AppShell } from "../../src/components/AppShell";
import { AuthProvider } from "../../src/lib/auth";
import { App } from "../../src/App";

type FetchHandler = (url: string) => Response | null;

function stubFetch(handler: FetchHandler) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const handled = handler(url);
      if (handled) return handled;
      return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } });
    }),
  );
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("primary navigation", () => {
  beforeEach(() => {
    stubFetch((url) => {
      if (url.includes("/api/auth/me")) {
        return json({ user: { id: "usr_1", email: "org@example.test", name: "Org", role: "user", createdAt: Date.now() } });
      }
      return null;
    });
  });

  it("contains exactly the five required pages", async () => {
    render(
      <MemoryRouter initialEntries={["/"]}>
        <AuthProvider>
          <AppShell />
        </AuthProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText("Home")).toBeInTheDocument());
    const labels = ["Home", "Hosting", "Setup", "Maintenance", "Deposit"];
    for (const label of labels) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }
    // The desktop nav renders exactly five primary links.
    const links = screen.getAllByRole("link").filter((a) => {
      const href = a.getAttribute("href") ?? "";
      return ["/", "/hosting", "/setup", "/maintenance", "/deposit"].includes(href);
    });
    expect(new Set(links.map((a) => a.getAttribute("href"))).size).toBe(5);
  });
});

describe("auth redirect", () => {
  beforeEach(() => {
    stubFetch((url) => {
      if (url.includes("/api/auth/me")) return json({ error: { code: "unauthorized", message: "Authentication required" } }, 401);
      return null;
    });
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
