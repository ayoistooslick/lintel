import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { SupportPage } from "../../src/pages/Support";
import { __resetPublicMetaCache } from "../../src/lib/publicMeta";

function stubApi() {
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/meta")) {
      return new Response(
        JSON.stringify({ baseUrl: "https://lintel.test", tournamentDomain: "lintel.test", discordInviteUrl: "https://discord.gg/wCGzg6dBP" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ configured: true, link: "https://paystack.shop/pay/supp-lintel" }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
  return () => { globalThis.fetch = previous; };
}

function renderPage() {
  return render(<MemoryRouter><SupportPage /></MemoryRouter>);
}

beforeEach(() => { __resetPublicMetaCache(); });
afterEach(() => { vi.restoreAllMocks(); });

describe("support page", () => {
  it("shows the Paystack support link and no OPay details", async () => {
    const restore = stubApi();
    try {
      renderPage();
      expect(screen.getByRole("heading", { level: 1 }).textContent).toMatch(/support lintel/i);
      expect(screen.getByText("https://paystack.shop/pay/supp-lintel")).toBeInTheDocument();
      expect(screen.queryByText(/OPay/i)).toBeNull();
      expect(screen.queryByText("9012834275")).toBeNull();
      expect(screen.queryByText("David")).toBeNull();
    } finally { restore(); }
  });
});
