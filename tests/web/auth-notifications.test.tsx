import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { AuthPage } from "../../src/pages/Auth";
import { ResetPasswordPage } from "../../src/pages/AccountRecovery";
import { AppShell } from "../../src/components/AppShell";
import { AuthProvider, useAuth } from "../../src/lib/auth";
import { api } from "../../src/lib/api";
import { Toaster, dismiss } from "../../src/components/Toast";
import {
  AuthNotices,
  notifyAuth,
  queueAuthNotice,
  resetAuthNoticeDedupe,
} from "../../src/lib/authNotify";

const originalFetch = globalThis.fetch;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const user = {
  id: "usr_notice",
  email: "organiser@example.test",
  name: "Organiser",
  role: "user",
  createdAt: 1,
  emailVerified: true,
};

function ExpiryProbe() {
  const { user: current } = useAuth();
  return (
    <div>
      <output data-testid="signed-in">{current ? current.email : "signed-out"}</output>
      <button
        type="button"
        onClick={() => {
          void Promise.all([
            api.get("/api/instances").catch(() => undefined),
            api.get("/api/instances").catch(() => undefined),
          ]);
        }}
      >
        Load tournaments
      </button>
    </div>
  );
}

beforeEach(() => {
  dismiss();
  resetAuthNoticeDedupe();
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  dismiss();
  resetAuthNoticeDedupe();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

describe("authentication notifications", () => {
  it("shows a queued success notice once after a full page navigation", async () => {
    queueAuthNotice("login", "success", "Signed in successfully.");
    render(
      <>
        <AuthNotices />
        <Toaster />
      </>,
    );
    expect(await screen.findByText("Signed in successfully.")).toBeInTheDocument();
    expect(screen.getAllByText("Signed in successfully.")).toHaveLength(1);
    expect(sessionStorage.getItem("lintel-auth-notice")).toBeNull();
    // The secret is never included and no password is echoed.
    expect(document.body.textContent).not.toMatch(/password:/i);
  });

  it("deduplicates repeated notifications for the same auth event", async () => {
    render(<Toaster />);
    notifyAuth("session-expired", "error", "Your session expired. Sign in again.");
    notifyAuth("session-expired", "error", "Your session expired. Sign in again.");
    await waitFor(() => expect(screen.getByText("Your session expired. Sign in again.")).toBeInTheDocument());
    expect(screen.getAllByText("Your session expired. Sign in again.")).toHaveLength(1);
  });

  it("uses a toast instead of a permanent inline error for failed login and incorrect credentials", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/auth/me")) return json({ error: { code: "unauthorized" } }, 401);
      if (url.includes("/api/auth/login")) {
        return json({ error: { code: "unauthorized", message: "Invalid email or password" } }, 401);
      }
      return json({});
    }) as typeof fetch;

    render(
      <MemoryRouter initialEntries={["/auth"]}>
        <AuthProvider>
          <AuthPage />
          <Toaster />
        </AuthProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByRole("heading", { name: "Sign in" })).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "person@example.test" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "wrong-password" } });
    fireEvent.click(screen.getByRole("button", { name: /^Sign in$/ }));

    expect(await screen.findByText("Invalid email or password")).toBeInTheDocument();
    expect(screen.getAllByText("Invalid email or password")).toHaveLength(1);
    expect(sessionStorage.getItem("lintel-auth-notice")).toBeNull();
    expect(screen.queryByText(/Signed in successfully/i)).toBeNull();
  });

  it("queues a success notice for registration and successful login", async () => {
    const authNotify = await import("../../src/lib/authNotify");
    const queueSpy = vi.spyOn(authNotify, "queueAuthNotice");
    let mode: "register" | "login" = "register";
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST" && url.includes("/api/auth/register")) {
        return json(
          {
            user: { ...user, emailVerified: false },
            emailVerification: { sent: true, emailConfigured: true },
          },
          201,
        );
      }
      if (init?.method === "POST" && url.includes("/api/auth/login")) {
        return json({ user, emailVerification: { sent: false, emailConfigured: true } });
      }
      return json({ error: { code: "unauthorized" } }, 401);
    }) as typeof fetch;

    const first = render(
      <MemoryRouter initialEntries={["/auth"]}>
        <AuthProvider>
          <AuthPage />
        </AuthProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByRole("heading", { name: "Sign in" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /new here\? create an account/i }));
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Create your account" })).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText("Your name"), { target: { value: "New Organiser" } });
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "new@example.test" } });
    fireEvent.change(screen.getByLabelText(/^Password/), { target: { value: "a-long-password" } });
    fireEvent.click(screen.getByRole("button", { name: /create account/i }));
    await waitFor(() => expect(queueSpy).toHaveBeenCalled());
    expect(queueSpy.mock.calls.at(-1)?.[0]).toBe("register");
    expect(queueSpy.mock.calls.at(-1)?.[2]).toMatch(/Account created successfully/i);
    expect(String(queueSpy.mock.calls.at(-1)?.[2])).not.toContain("a-long-password");
    first.unmount();

    mode = "login";
    expect(mode).toBe("login");
    queueSpy.mockClear();
    render(
      <MemoryRouter initialEntries={["/auth"]}>
        <AuthProvider>
          <AuthPage />
        </AuthProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByRole("heading", { name: "Sign in" })).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "organiser@example.test" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "a-long-password" } });
    fireEvent.click(screen.getByRole("button", { name: /^Sign in$/ }));
    await waitFor(() => expect(queueSpy).toHaveBeenCalled());
    expect(queueSpy.mock.calls.at(-1)?.[0]).toBe("login");
    expect(queueSpy.mock.calls.at(-1)?.[2]).toBe("Signed in successfully.");
    expect(String(queueSpy.mock.calls.at(-1)?.[2])).not.toContain("a-long-password");
  });

  it("explains an expired session once and signs the person out", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/auth/me")) return json({ user });
      if (url.includes("/api/instances")) {
        return json({ error: { code: "unauthorized", message: "Session expired" } }, 401);
      }
      return json({});
    }) as typeof fetch;

    render(
      <MemoryRouter>
        <AuthProvider>
          <ExpiryProbe />
          <Toaster />
        </AuthProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByTestId("signed-in").textContent).toBe(user.email));
    fireEvent.click(screen.getByRole("button", { name: "Load tournaments" }));

    expect(
      await screen.findByText("Your session expired. Sign in again to continue."),
    ).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId("signed-in").textContent).toBe("signed-out"));
    expect(screen.getAllByText("Your session expired. Sign in again to continue.")).toHaveLength(1);
  });

  it("shows a success toast for logout and does not leave a stale success banner", async () => {
    let logoutCalled = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/auth/me")) return json({ user });
      if (url.includes("/api/auth/logout") && init?.method === "POST") {
        logoutCalled += 1;
        return json({ ok: true });
      }
      return json({});
    }) as typeof fetch;

    render(
      <MemoryRouter initialEntries={["/dashboard"]}>
        <AuthProvider>
          <Routes>
            <Route element={<AppShell />}>
              <Route path="*" element={<div>Dashboard content</div>} />
            </Route>
          </Routes>
          <Toaster />
        </AuthProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByLabelText("Account menu")).toBeInTheDocument());
    fireEvent.click(screen.getByLabelText("Account menu"));
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));

    expect(await screen.findByText("Signed out successfully.")).toBeInTheDocument();
    expect(logoutCalled).toBe(1);
    expect(screen.getAllByText("Signed out successfully.")).toHaveLength(1);
  });

  it("confirms a completed password reset with a toast", async () => {
    let body: unknown = null;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/auth/reset-password")) {
        body = init?.body ? JSON.parse(String(init.body)) : null;
        return json({ ok: true });
      }
      return json({});
    }) as typeof fetch;

    render(
      <MemoryRouter initialEntries={["/reset-password?token=reset-token"]}>
        <ResetPasswordPage />
        <Toaster />
      </MemoryRouter>,
    );
    fireEvent.change(screen.getByLabelText(/^New password/), { target: { value: "new-long-password" } });
    fireEvent.change(screen.getByLabelText("Confirm new password"), { target: { value: "new-long-password" } });
    fireEvent.click(screen.getByRole("button", { name: "Update password" }));

    expect(
      await screen.findByText("Password updated successfully. Sign in with your new password."),
    ).toBeInTheDocument();
    expect(body).toEqual({ token: "reset-token", password: "new-long-password" });
    expect(screen.getByRole("heading", { name: "Password updated" })).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("new-long-password");
  });

  it("does not report an expired session for a normal signed-out visit", async () => {
    globalThis.fetch = (async () =>
      json({ error: { code: "unauthorized", message: "Not signed in" } }, 401)) as unknown as typeof fetch;
    render(
      <MemoryRouter>
        <AuthProvider>
          <Toaster />
        </AuthProvider>
      </MemoryRouter>,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText(/session expired/i)).toBeNull();
  });
});
