import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { AssistantPage } from "../../src/pages/Assistant";
import { AuthProvider } from "../../src/lib/auth";
import { Toaster } from "../../src/components/Toast";

const originalFetch = globalThis.fetch;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const user = {
  id: "usr_assistant",
  email: "organiser@example.test",
  name: "Organiser",
  role: "user",
  createdAt: 1,
  emailVerified: true,
  timezone: "UTC",
};

const instance = {
  id: "inst_regent",
  userId: user.id,
  name: "Regent Open",
  slug: "regent-open",
  tabbycatVersion: "2.12.1",
  rounds: 2,
  port: 0,
  status: "running",
  pid: null,
  isPublic: true,
  healthStatus: "healthy",
  healthMessage: "",
  healthCheckedAt: null,
  lastError: null,
  deployJobId: null,
  createdAt: 1,
  updatedAt: 1,
  urlPath: "/t/regent-open/",
  url: "https://lintel.test/t/regent-open/",
  domainUrl: null,
  hasAdminAccount: true,
  adminAccount: "regent-open",
  deployStage: { stage: "done", ok: true, detail: "" },
  canRebuild: "safe",
  expiresAt: null,
  expired: false,
};

const topLevelContext = {
  instance: { id: instance.id, name: instance.name, slug: instance.slug, status: "running", url: instance.url },
  overview: {
    tournament: { name: "Regent Open", slug: "regent-open", shortName: "RO", active: true },
    counts: {
      institutions: 2,
      teams: 6,
      speakers: 12,
      adjudicators: 0,
      venues: 3,
      rounds: 2,
      motions: 1,
      debates: 0,
      ballots: 0,
      confirmedBallots: 0,
    },
    rounds: [
      {
        id: 1,
        seq: 1,
        name: "Round 1",
        abbreviation: "R1",
        stage: "preliminary",
        drawType: "power_paired",
        drawStatus: "none",
        motionsReleased: "none",
        debateCount: 0,
        availableTeams: 4,
        availableAdjudicators: 0,
        availableVenues: 3,
        startsAt: null,
      },
    ],
    publicMotionsEnabled: true,
    motionsEnabled: true,
    publicPages: [],
  },
  recommendations: [
    {
      id: "adjudicators",
      severity: "high" as const,
      title: "Add adjudicators",
      detail: "No adjudicators are registered yet.",
      prompt: "Add adjudicators to this tournament.",
    },
  ],
};

const usage = {
  limit: 5,
  used: 0,
  remaining: 5,
  resetAt: Date.now() + 3_600_000,
  resetLabel: "in 3 hours",
  timezone: "UTC",
};

function makeOperation(overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    id: "op_1",
    conversationId: "conv",
    instanceId: instance.id,
    status: "running",
    progress: [{ label: "Talking to the AI model", at: now }],
    steps: [],
    result: null,
    error: null,
    errorKind: null,
    partial: "",
    createdAt: now,
    startedAt: now,
    finishedAt: null,
    updatedAt: now,
    ...overrides,
  };
}

interface StubOptions {
  finalReply?: string;
  failFirst?: boolean;
  cancelable?: boolean;
}

function stubAssistant(opts: StubOptions = {}) {
  let operationPolls = 0;
  let chatPosts = 0;
  let currentOp = makeOperation({ id: "op_1" });
  let pollPartialSent = false;
  const reply =
    opts.finalReply ??
    [
      "# Round 1 standings",
      "",
      "| Team | Points |",
      "| --- | --- |",
      "| Delta A | 3 |",
      "| Regent B | 1 |",
      "",
      "**Delta A** lead with *3 points*.",
      "",
      "- Draft draw created",
      "- Rooms allocated",
      "",
      "```text",
      "Round 1",
      "```",
    ].join("\n");

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.includes("/api/auth/me")) return json({ user });
    if (url.includes("/api/ai/status")) {
      return json({
        available: true,
        model: "gpt-6-2-sol",
        models: ["gpt-6-2-sol", "gpt-6-1-sol"],
        fallbackModels: ["gpt-6-1-sol"],
        streaming: true,
        usage,
        limits: { dailyMessages: 5, maxAttachments: 4, maxAttachmentBytes: 524288 },
      });
    }
    if (url.includes("/api/ai/usage")) return json({ usage });
    if (url.includes("/api/instances")) return json({ instances: [instance] });
    if (url.includes("/api/ai/context")) return json(topLevelContext);
    if (url.includes("/api/ai/operations?")) return json({ operations: [] });
    if (url.endsWith("/api/ai/chat") && method === "POST") {
      chatPosts += 1;
      operationPolls = 0;
      pollPartialSent = false;
      if (opts.failFirst && chatPosts === 1) {
        currentOp = makeOperation({ id: "op_1" });
      } else {
        currentOp = makeOperation({ id: `op_${chatPosts}` });
      }
      return json({ operation: currentOp, usage }, 202);
    }
    const opMatch = url.match(/\/api\/ai\/operations\/([^/?]+)(\/cancel)?$/);
    if (opMatch && opMatch[2]) {
      currentOp = makeOperation({
        id: opMatch[1]!,
        status: "canceled",
        partial: "## Partial answer\n\nDraw is ready so far.",
        finishedAt: Date.now(),
      });
      return json({ operation: currentOp, usage });
    }
    if (opMatch) {
      operationPolls += 1;
      const id = opMatch[1]!;
      if (opts.cancelable) {
        currentOp = makeOperation({
          id,
          status: "running",
          partial: "## Partial answer\n\nDraw is ready so far.",
        });
        return json({ operation: currentOp, usage });
      }
      if (opts.failFirst && chatPosts === 1) {
        currentOp = makeOperation({
          id,
          status: "failed",
          errorKind: "provider",
          error: "The AI provider is busy.",
          finishedAt: Date.now(),
        });
        return json({ operation: currentOp, usage });
      }
      if (!pollPartialSent) {
        pollPartialSent = true;
        currentOp = makeOperation({
          id,
          status: "running",
          partial: "Working on **Round 1** and the draw…",
        });
        return json({ operation: currentOp, usage });
      }
      currentOp = makeOperation({
        id,
        status: "succeeded",
        partial: reply,
        result: { reply, requestId: "req_1", model: "gpt-6-2-sol" },
        steps: [{ tool: "generate_draw", summary: "Draft draw generated for Round 1", ok: true }],
        progress: [{ label: "Done", at: Date.now() }],
        finishedAt: Date.now(),
      });
      return json({ operation: currentOp, usage });
    }
    return json({});
  }) as typeof fetch;
}

function renderAssistant() {
  return render(
    <MemoryRouter initialEntries={["/assistant"]}>
      <AuthProvider>
        <AssistantPage />
        <Toaster />
      </AuthProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  stubAssistant();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

describe("assistant chat experience", () => {
  it("shows real tournament context and data-backed recommendations", async () => {
    renderAssistant();
    expect(await screen.findByText("Regent Open")).toBeInTheDocument();
    expect(await screen.findByText("Add adjudicators")).toBeInTheDocument();
    expect(screen.getByText("Needs attention (1)")).toBeInTheDocument();
    expect(screen.getByText("No adjudicators are registered yet.")).toBeInTheDocument();
    expect(screen.getByText("gpt-6-2-sol")).toBeInTheDocument();
    // Applying the recommendation only fills the composer, it does not auto-run.
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(screen.getByLabelText("Message the assistant")).toHaveValue("Add adjudicators to this tournament.");
  });

  it("streams partial text, blocks duplicate submits, renders Markdown and action cards", async () => {
    renderAssistant();
    await waitFor(() => expect(screen.getByLabelText("Message the assistant")).toBeInTheDocument());
    const input = screen.getByLabelText("Message the assistant");
    fireEvent.change(input, { target: { value: "Generate the draw for Round 1." } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    // While the turn runs there is a Stop control instead of a Send button.
    expect(await screen.findByRole("button", { name: "Stop generating" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Send message" })).toBeNull();
    expect(await screen.findByText("Round 1")).toBeInTheDocument();

    // The final structured answer arrives with Markdown, a table and actions.
    expect(await screen.findByRole("heading", { name: "Round 1 standings" }, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.getAllByRole("cell", { name: "Delta A" })[0]).toBeInTheDocument();
    expect(screen.getByText("3 points").tagName).toBe("EM");
    expect(screen.getByText("Round 1", { selector: "code" })).toBeInTheDocument();
    expect(screen.getByText("Draft draw generated for Round 1")).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Actions taken" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send message" })).toBeInTheDocument();
    // The user's message is shown once even though polling repeated.
    expect(screen.getAllByText("Generate the draw for Round 1.")).toHaveLength(1);
  });

  it("lets the person stop generation and keeps the streamed partial answer", async () => {
    stubAssistant({ cancelable: true });
    renderAssistant();
    await waitFor(() => expect(screen.getByLabelText("Message the assistant")).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("Message the assistant"), { target: { value: "Prepare the tournament" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    expect(await screen.findByRole("button", { name: "Stop generating" })).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Partial answer" })).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Stop generating" }));

    expect(await screen.findByText("Generation stopped.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Partial answer" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send message" })).toBeInTheDocument();
  });

  it("offers Retry after a failed response and succeeds on the next attempt", async () => {
    stubAssistant({ failFirst: true });
    renderAssistant();
    await waitFor(() => expect(screen.getByLabelText("Message the assistant")).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("Message the assistant"), { target: { value: "Show standings" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    expect(await screen.findByText("This answer did not finish.", {}, { timeout: 3000 })).toBeInTheDocument();
    const retry = screen.getByRole("button", { name: "Retry" });
    fireEvent.click(retry);

    expect(await screen.findByRole("heading", { name: "Round 1 standings" }, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.queryByText("This answer did not finish.")).toBeNull();
    expect(screen.getAllByText("Show standings")).toHaveLength(1);
  });
});
