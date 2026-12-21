import { afterEach, describe, expect, it } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { AccountPage } from "../../src/pages/Account";
import { AuthProvider } from "../../src/lib/auth";

const originalFetch = globalThis.fetch;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("account deletion UI", () => {
  it("requires the email and password, then sends the deletion request and signs out", async () => {
    let deleteBody: unknown = null;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/api/auth/me")) {
        return json({
          user: {
            id: "usr_delete_ui",
            email: "delete-ui@example.test",
            name: "Delete UI",
            role: "user",
            createdAt: Date.now(),
            timezone: "UTC",
            plan: "free",
            emailVerified: true,
          },
        });
      }
      if (url.includes("/api/notifications") && method === "GET") {
        return json({
          preferences: {
            enabled: true,
            tournamentUpdates: true,
            deploymentFailures: true,
            aiReplies: true,
            expiryReminders: true,
            billingEvents: true,
            accountErrors: true,
          },
          notifications: [],
          pushEnabled: false,
        });
      }
      if (url === "/api/account" && method === "DELETE") {
        deleteBody = init?.body ? JSON.parse(String(init.body)) : null;
        return json({ ok: true, deleted: true });
      }
      return json({});
    }) as typeof fetch;

    render(
      <MemoryRouter initialEntries={["/account"]}>
        <AuthProvider>
          <Routes>
            <Route path="/account" element={<AccountPage />} />
            <Route path="/auth" element={<div>Signed out screen</div>} />
          </Routes>
        </AuthProvider>
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByRole("heading", { name: "Your account" })).toBeInTheDocument());
    const button = screen.getByRole("button", { name: "Delete my account" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText(/Confirm your email/), {
      target: { value: "delete-ui@example.test" },
    });
    fireEvent.change(screen.getByLabelText("Current password (confirm deletion)"), {
      target: { value: "hunter2hunter2" },
    });
    expect(button.disabled).toBe(false);

    fireEvent.click(button);
    await waitFor(() => expect(screen.getByText("Signed out screen")).toBeInTheDocument());
    expect(deleteBody).toEqual({
      password: "hunter2hunter2",
      confirm: "delete-ui@example.test",
    });
  });
});
