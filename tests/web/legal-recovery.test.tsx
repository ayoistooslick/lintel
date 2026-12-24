import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { BillingPolicyPage, PrivacyPage, TermsPage } from "../../src/pages/Legal";
import { ForgotPasswordPage, ResetPasswordPage, VerifyEmailPage } from "../../src/pages/AccountRecovery";
import { Toaster } from "../../src/components/Toast";
import { resetAuthNoticeDedupe } from "../../src/lib/authNotify";

function renderAt(ui: React.ReactNode, path = "/") {
  return render(<MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>);
}

afterEach(() => {
  vi.restoreAllMocks();
  resetAuthNoticeDedupe();
});

describe("public legal pages", () => {
  it("explains privacy, terms and billing with the published operator details", () => {
    const privacy = renderAt(<PrivacyPage />);
    expect(screen.getByRole("heading", { level: 1, name: /privacy policy/i })).toBeInTheDocument();
    expect(screen.getByText(/independently operated by/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "davidayodele847@gmail.com" })).toHaveAttribute("href", "mailto:davidayodele847@gmail.com");
    expect(screen.getByRole("heading", { name: /account information/i })).toBeInTheDocument();
    privacy.unmount();

    const terms = renderAt(<TermsPage />);
    expect(screen.getByRole("heading", { level: 1, name: /terms of service/i })).toBeInTheDocument();
    expect(screen.getByText(/Federal Republic of Nigeria/i)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /disputes and applicable law/i })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /open-source software and licences/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /tabbycat licence/i })).toHaveAttribute("href", "https://github.com/TabbycatDebate/tabbycat/blob/v2.12.1/LICENSE.md");
    expect(screen.getByRole("link", { name: /exact source release/i })).toHaveAttribute("href", "https://github.com/TabbycatDebate/tabbycat/tree/v2.12.1");
    expect(screen.getByRole("link", { name: /lintel third-party notices/i })).toHaveAttribute("href", "https://github.com/ayoistooslick/lintel/blob/main/THIRD_PARTY_NOTICES.md");
    terms.unmount();

    renderAt(<BillingPolicyPage />);
    expect(screen.getByRole("heading", { level: 1, name: /billing and refunds/i })).toBeInTheDocument();
    expect(screen.getByText("https://paystack.shop/pay/supp-lintel")).toBeInTheDocument();
    expect(screen.getByText(/Refund requests are reviewed case by case/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /support page/i })).toHaveAttribute("href", "/support");
    expect(screen.getByRole("heading", { name: /operator and billing contact/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "davidayodele847@gmail.com" })).toHaveAttribute("href", "mailto:davidayodele847@gmail.com");
  });
});

describe("account recovery pages", () => {
  it("requests a reset link without revealing whether the account exists", async () => {
    const previous = globalThis.fetch;
    let body: unknown = null;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      body = init?.body ? JSON.parse(String(init.body)) : null;
      return new Response(
        JSON.stringify({ message: "If an account exists for that address, a password reset link has been sent." }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;
    try {
      renderAt(
        <>
          <ForgotPasswordPage />
          <Toaster />
        </>,
        "/forgot-password",
      );
      fireEvent.change(screen.getByLabelText("Email"), { target: { value: "person@example.test" } });
      fireEvent.click(screen.getByRole("button", { name: /send reset link/i }));
      await waitFor(() => expect(screen.getByText(/If an account exists for that address/i)).toBeInTheDocument());
      expect(body).toEqual({ email: "person@example.test" });
      expect(screen.getByRole("link", { name: /privacy/i })).toHaveAttribute("href", "/privacy");
      expect(screen.getByRole("link", { name: /terms/i })).toHaveAttribute("href", "/terms");
    } finally {
      globalThis.fetch = previous;
    }
  });

  it("explains missing or invalid reset and verification links instead of submitting", () => {
    const reset = renderAt(<ResetPasswordPage />, "/reset-password");
    expect(screen.getByRole("heading", { name: /reset link missing/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /request a new reset link/i })).toHaveAttribute("href", "/forgot-password");
    reset.unmount();

    renderAt(<VerifyEmailPage />, "/verify-email");
    expect(screen.getByRole("heading", { name: /verification failed/i })).toBeInTheDocument();
    expect(screen.getByText(/does not contain a verification token/i)).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: /sign in/i }).some((link) => link.getAttribute("href") === "/auth")).toBe(true);
  });
});
