import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { SupportPage } from "../../src/pages/Support";
import { __resetPublicMetaCache } from "../../src/lib/publicMeta";

/** Stub the two public reads the page makes. */
function stubApi(opts: { link?: string | null; discord?: string | null } = {}) {
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/meta")) {
      return new Response(
        JSON.stringify({
          baseUrl: "https://lintel.test",
          tournamentDomain: "lintel.test",
          discordInviteUrl: opts.discord === undefined ? "https://discord.gg/wCGzg6dBP" : opts.discord,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({ configured: Boolean(opts.link), link: opts.link ?? null }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as unknown as typeof fetch;
  return () => {
    globalThis.fetch = previous;
  };
}

function renderPage() {
  return render(
    <MemoryRouter>
      <SupportPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  __resetPublicMetaCache();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("support page", () => {
  it("shows the public OPay details without a link or an account", async () => {
    const restore = stubApi();
    const clipboard = { writeText: vi.fn().mockResolvedValue(undefined) };
    Object.assign(navigator, { clipboard });
    try {
      renderPage();
      expect(screen.getByRole("heading", { level: 1 }).textContent).toMatch(/support lintel/i);
      expect(
        screen.getByText(/help keep tournament hosting, maintenance and development running/i),
      ).toBeInTheDocument();
      expect(screen.getByText("OPay")).toBeInTheDocument();
      expect(screen.getByText("David")).toBeInTheDocument();
      expect(screen.getByText("9012834275")).toBeInTheDocument();
      expect(screen.getByText(/does not process the payment/i)).toBeInTheDocument();
      expect(screen.getByText(/never ask for your OTP, PIN or card details/i)).toBeInTheDocument();
      expect(screen.queryByText(/open the support page/i)).toBeNull();
    } finally {
      restore();
    }
  });

  it("copies the account number and says so", async () => {
    const restore = stubApi();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    try {
      renderPage();
      fireEvent.click(screen.getByRole("button", { name: /copy account number/i }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("9012834275"));
      expect((await screen.findAllByText(/account number copied/i)).length).toBeGreaterThan(0);
    } finally {
      restore();
    }
  });

  it("copies the full account details", async () => {
    const restore = stubApi();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    try {
      renderPage();
      fireEvent.click(screen.getByRole("button", { name: /copy account details/i }));
      await waitFor(() =>
        expect(writeText).toHaveBeenCalledWith("OPay\nDavid\n9012834275"),
      );
      expect((await screen.findAllByText(/account details copied/i)).length).toBeGreaterThan(0);
    } finally {
      restore();
    }
  });

  it("keeps the optional external payment page when one is configured", async () => {
    const restore = stubApi({ link: "https://example.test/give" });
    try {
      renderPage();
      const cta = await screen.findByRole("link", { name: /open the support page/i });
      expect(cta.getAttribute("href")).toBe("https://example.test/give");
      expect(cta.getAttribute("target")).toBe("_blank");
      expect(cta.getAttribute("rel")).toContain("noopener");
    } finally {
      restore();
    }
  });

  it("shows the Discord invitation as an external link", async () => {
    const restore = stubApi();
    try {
      renderPage();
      expect(await screen.findByRole("heading", { name: /stay updated/i })).toBeInTheDocument();
      const link = screen.getByRole("link", { name: /join discord/i });
      expect(link.getAttribute("href")).toBe("https://discord.gg/wCGzg6dBP");
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toContain("noopener");
    } finally {
      restore();
    }
  });

  it("does not show a Discord link when the server has no approved invitation", async () => {
    const restore = stubApi({ discord: null });
    try {
      renderPage();
      await screen.findByRole("heading", { level: 1 });
      expect(screen.queryByRole("heading", { name: /stay updated/i })).toBeNull();
      expect(screen.queryByRole("link", { name: /join discord/i })).toBeNull();
    } finally {
      restore();
    }
  });
});
