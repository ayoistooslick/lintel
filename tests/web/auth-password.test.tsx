import { afterEach, describe, expect, it } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { AuthPage } from "../../src/pages/Auth";
import { AuthProvider } from "../../src/lib/auth";
import { VerificationPendingPage, storeVerificationStatus } from "../../src/pages/VerificationPending";

const originalFetch = globalThis.fetch;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function renderAuth(initial = "/auth") {
  return render(
    <MemoryRouter initialEntries={[initial]}>
      <AuthProvider>
        <AuthPage />
      </AuthProvider>
    </MemoryRouter>,
  );
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  try {
    sessionStorage.clear();
  } catch {
    /* ignore */
  }
});

describe("password visibility controls", () => {
  it("hides passwords by default and toggles visibility inside the login field", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/auth/me")) return json({ error: { code: "unauthorized" } }, 401);
      return json({});
    }) as typeof fetch;
    renderAuth();
    await waitFor(() => expect(screen.getByRole("heading", { name: "Sign in" })).toBeInTheDocument());

    const password = screen.getByLabelText("Password") as HTMLInputElement;
    expect(password).toHaveAttribute("type", "password");
    expect(password).toHaveAttribute("autocomplete", "current-password");
    const toggle = screen.getByRole("button", { name: "Show password" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(toggle).toHaveAttribute("aria-controls", password.id);
    expect(toggle.closest("div")?.contains(password)).toBe(true);

    fireEvent.click(toggle);
    expect(password).toHaveAttribute("type", "text");
    const hide = screen.getByRole("button", { name: "Hide password" });
    expect(hide).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(hide);
    expect(password).toHaveAttribute("type", "password");
    expect(screen.getByRole("button", { name: "Show password" })).toBeInTheDocument();
  });

  it("also provides the visibility toggle on signup and keeps new-password autocomplete", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/auth/me")) return json({ error: { code: "unauthorized" } }, 401);
      return json({});
    }) as typeof fetch;
    renderAuth();
    await waitFor(() => expect(screen.getByRole("heading", { name: "Sign in" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /new here\? create an account/i }));
    await waitFor(() => expect(screen.getByRole("heading", { name: /create your account|create an account/i })).toBeInTheDocument());
    expect(screen.queryByText(/choose your account plan/i)).toBeNull();
    expect(screen.getByText(/choose a plan after verifying your email/i)).toBeInTheDocument();
    const password = screen.getByLabelText(/^Password/ ) as HTMLInputElement;
    expect(password).toHaveAttribute("type", "password");
    expect(password).toHaveAttribute("autocomplete", "new-password");
    fireEvent.click(screen.getByRole("button", { name: "Show password" }));
    expect(password).toHaveAttribute("type", "text");
  });
});

describe("verification-pending screen", () => {
  it("explains unavailable email delivery and never claims an email was sent", async () => {
    storeVerificationStatus({
      email: "pending@example.test",
      sent: false,
      emailConfigured: false,
      reason: "not_configured",
    });
    let resendBody: unknown = null;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/auth/me")) {
        return json({
          user: {
            id: "usr_pending",
            email: "pending@example.test",
            name: "Pending",
            role: "user",
            createdAt: Date.now(),
            emailVerified: false,
          },
        });
      }
      if (url.includes("/api/auth/resend-verification")) {
        resendBody = init?.body ? JSON.parse(String(init.body)) : null;
        return json(
          {
            error: {
              code: "service_unavailable",
              message:
                "Email delivery is not configured on this server. Contact the operator to enable verification emails.",
            },
          },
          503,
        );
      }
      return json({});
    }) as typeof fetch;

    render(
      <MemoryRouter initialEntries={["/verify-email-pending"]}>
        <AuthProvider>
          <VerificationPendingPage />
        </AuthProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByRole("heading", { name: /verify your email address/i })).toBeInTheDocument());
    expect(screen.getByRole("alert")).toHaveTextContent(/email delivery is not configured/i);
    expect(screen.queryByText(/we sent a single-use verification link/i)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /resend verification email/i }));
    await waitFor(() => expect(resendBody).toEqual({ email: "pending@example.test" }));
    await waitFor(() => expect(screen.getByText(/Contact the operator to enable verification emails/i)).toBeInTheDocument());
  });

  it("reports success after a resend when the provider accepts the message", async () => {
    storeVerificationStatus({
      email: "ok@example.test",
      sent: true,
      emailConfigured: true,
    });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/auth/me")) {
        return json({
          user: {
            id: "usr_ok",
            email: "ok@example.test",
            name: "Ok",
            role: "user",
            createdAt: Date.now(),
            emailVerified: false,
          },
        });
      }
      if (url.includes("/api/auth/resend-verification")) {
        return json({ ok: true, message: "A new verification link has been sent." }, 202);
      }
      return json({});
    }) as typeof fetch;
    render(
      <MemoryRouter initialEntries={["/verify-email-pending"]}>
        <AuthProvider>
          <VerificationPendingPage />
        </AuthProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByRole("button", { name: /resend verification email/i })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /resend verification email/i }));
    await waitFor(() => expect(screen.getByText(/a new verification link has been sent/i)).toBeInTheDocument());
  });
});
