import { afterEach, describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { SupportPage } from "../../src/pages/Support";

function stubSupport(body: unknown) {
  const prev = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as unknown as typeof fetch;
  return () => {
    globalThis.fetch = prev;
  };
}

afterEach(() => {
  // Each test restores its own stub.
});

describe("support page", () => {
  it("reads as part of Lintel and states that contributions are closed when no link exists", async () => {
    const restore = stubSupport({ configured: false, link: null });
    try {
      render(
        <MemoryRouter>
          <SupportPage />
        </MemoryRouter>,
      );
      expect(screen.getByRole("heading", { level: 1 }).textContent).toMatch(/support/i);
      expect(screen.getByText(/teenage developer behind Lintel/i)).toBeInTheDocument();
      expect(await screen.findByRole("heading", { name: /contributions aren't open yet/i })).toBeInTheDocument();
      expect(screen.getByText(/no verified payment link/i)).toBeInTheDocument();
      expect(screen.queryByRole("link", { name: /support lintel/i })).toBeNull();
      expect(screen.getByText(/no pressure\. using Lintel is already appreciated\./i)).toBeInTheDocument();
    } finally {
      restore();
    }
  });

  it("renders a real, safe support button once the operator configures a link", async () => {
    const restore = stubSupport({ configured: true, link: "https://example.test/give" });
    try {
      render(
        <MemoryRouter>
          <SupportPage />
        </MemoryRouter>,
      );
      const cta = await screen.findByRole("link", { name: /support lintel/i });
      expect(cta.getAttribute("href")).toBe("https://example.test/give");
      expect(cta.getAttribute("target")).toBe("_blank");
      expect(cta.getAttribute("rel")).toContain("noopener");
      expect(screen.getByText(/never sees or stores your payment details/i)).toBeInTheDocument();
    } finally {
      restore();
    }
  });

  it("explains what contributions fund without inventing a payment provider", async () => {
    const restore = stubSupport({ configured: false, link: null });
    try {
      render(
        <MemoryRouter>
          <SupportPage />
        </MemoryRouter>,
      );
      expect(screen.getByText(/hosting/i)).toBeInTheDocument();
      expect(screen.getByText(/maintenance/i)).toBeInTheDocument();
      expect(screen.getByText(/late nights/i)).toBeInTheDocument();
      expect(screen.queryByRole("textbox")).toBeNull();
    } finally {
      restore();
    }
  });
});
