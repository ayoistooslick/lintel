import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { DepositPage } from "../../src/pages/Deposit";

function stubFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/deposit")) {
        return new Response(
          JSON.stringify({ available: false, message: "Deposits are not available yet. Lintel is currently free for all tournament hosts." }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }),
  );
}

describe("Deposit page", () => {
  beforeEach(() => stubFetch());

  it("states that deposits are unavailable", async () => {
    render(
      <MemoryRouter>
        <DepositPage />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText("Deposits are unavailable")).toBeInTheDocument());
    expect(screen.getByText(/free for all tournament hosts/i)).toBeInTheDocument();
  });

  it("contains no payment collection controls", async () => {
    const { container } = render(
      <MemoryRouter>
        <DepositPage />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText("Deposits are unavailable")).toBeInTheDocument());
    expect(container.querySelector("input")).toBeNull();
    expect(container.querySelector("form")).toBeNull();
    expect(screen.queryByText(/card number|cvv|billing|pay now|deposit funds/i)).toBeNull();
  });
});
