import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { Markdown } from "../../src/components/Markdown";

describe("assistant Markdown rendering", () => {
  it("renders headings, bold, inline code, links, lists, tables and code blocks", () => {
    const text = [
      "# Round 1 standings",
      "",
      "**Delta A** lead with *3 points* and `2 wins`.",
      "",
      "| Team | Points |",
      "| --- | --- |",
      "| Delta A | 3 |",
      "| Regent B | 1 |",
      "",
      "- Draw generated",
      "- Rooms allocated",
      "",
      "1. Confirm ballots",
      "2. Publish results",
      "",
      "```json",
      '{"round": 1}',
      "```",
      "",
      "See [the tournament](/hosting/inst_1).",
    ].join("\n");

    render(<Markdown text={text} />);

    expect(screen.getByRole("heading", { level: 2, name: "Round 1 standings" })).toBeInTheDocument();
    expect(screen.getAllByText("Delta A").some((el) => el.tagName === "STRONG")).toBe(true);
    expect(screen.getByText("3 points").tagName).toBe("EM");
    expect(screen.getByText("2 wins").tagName).toBe("CODE");
    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Team" })).toBeInTheDocument();
    expect(screen.getAllByRole("cell", { name: "Delta A" })[0]).toBeInTheDocument();
    const lists = screen.getAllByRole("list");
    expect(lists).toHaveLength(2);
    expect(lists[0]!.tagName).toBe("UL");
    expect(lists[0]!.children).toHaveLength(2);
    expect(lists[1]!.tagName).toBe("OL");
    expect(lists[1]!.children).toHaveLength(2);
    expect(screen.getByText("Confirm ballots")).toBeInTheDocument();
    expect(screen.getByText('{"round": 1}')).toBeInTheDocument();
    const link = screen.getByRole("link", { name: "the tournament" });
    expect(link.getAttribute("href")).toMatch(/\/hosting\/inst_1$/);
  });

  it("does not create links for unsafe URLs and leaves raw HTML as text", () => {
    const { container } = render(
      <Markdown text={"[click](javascript:alert(1)) <script>alert(1)</script> **bold**"} />,
    );
    expect(screen.queryByRole("link")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(screen.getByText(/<script>alert\(1\)<\/script>/)).toBeInTheDocument();
    expect(screen.getByText("bold").tagName).toBe("STRONG");
  });
});
