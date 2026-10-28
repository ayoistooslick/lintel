import { config } from "../config";
import { csvHeaderSummary_forPrompt } from "./summary";
import { TOOL_DEFINITIONS, executeTool, ToolError } from "./tools";
import { chatCompletion, type ChatMessageInput, type ToolCall } from "./agent";

/** Never trust the model's memory of user content; clamp repeat abuse. */
const MAX_HISTORY = 24;
const MAX_MESSAGE_CHARS = 8_000;
const MAX_TOOL_OUTPUT_CHARS = 7_000;
const MAX_TOOL_ROUNDS = Math.max(1, config.aiMaxToolRounds);

export interface UiMessage {
  role: "user" | "assistant";
  content: string;
}

export interface AttachmentNote {
  filename: string;
  size: number;
  kind: "csv" | "text" | "unsupported";
  /** Full or truncated text for text/csv files, when readable. */
  text?: string;
}

export interface TurnResult {
  reply: string;
  steps: { tool: string; summary: string; ok: boolean }[];
}

function systemPrompt(userEmail: string, nowIso: string): string {
  return [
    "You are Lintel's tournament assistant. Lintel hosts Tabbycat, the debate tabulation software.",
    "You help tournament organisers who may never have run a server: use plain, friendly language.",
    `The person you are talking to is signed in as ${userEmail}. Today: ${nowIso}.`,
    "",
    "Your capabilities (via tools): list or find tournaments; create and deploy a new tournament;",
    "check status and health; import data (teams, speakers, adjudicators, venues, rounds, motions,",
    "institutions and more from CSV); read and change tournament settings; create verified backups;",
    "list backups; start a stopped tournament.",
    "",
    "Rules:",
    "- Call find_tournaments whenever you need a tournament's id; never guess ids.",
    "- Always call read_tournament_settings before change_tournament_settings, and pass the exact keys it returns.",
    "- If a tool reports validation problems, explain them in ordinary words and how to fix them. Never retry the same failing values silently.",
    "- Deleting tournaments, restoring backups and updating the Tabbycat version cannot be done from chat; tell the person to use the Hosting or Maintenance page for those.",
    "- Backups: creating one is safe; restoring replaces live data and is manual by design.",
    "- Data import format (column headers per file kind):",
    csvHeaderSummary_forPrompt(),
    "",
    "Tone: short and concrete. End answers with the next step (e.g. the tournament URL) when there is one.",
  ].join("\n");
}

function clampHistory(messages: UiMessage[]): ChatMessageInput[] {
  return messages
    .filter((m) => m.role === "user" || m.role === "assistant")
    .slice(-MAX_HISTORY)
    .map((m) => ({
      role: m.role,
      content: m.content.slice(0, MAX_MESSAGE_CHARS),
    }));
}

function attachNotes(messages: ChatMessageInput[], notes: AttachmentNote[]): void {
  if (notes.length === 0) return;
  const parts = notes.map((note) => {
    if (note.kind === "unsupported") {
      return `File "${note.filename}" (${(note.size / 1024).toFixed(0)} KB): skipped. Only .csv, .txt and .md files can be read in chat.`;
    }
    return `File "${note.filename}" (${(note.size / 1024).toFixed(0)} KB):\n${note.text ?? ""}`;
  });
  messages.push({
    role: "user",
    content: `[Attached files]\n${parts.join("\n\n").slice(0, MAX_MESSAGE_CHARS)}`,
  });
}

async function runToolCalls(
  userId: string,
  calls: ToolCall[],
  history: ChatMessageInput[],
  steps: TurnResult["steps"],
): Promise<void> {
  for (const call of calls) {
    const friendlyName: string = call.name;
    let output: string;
    let ok = true;
    try {
      output = await executeTool(call.name, call.arguments, userId);
    } catch (err) {
      ok = false;
      output = err instanceof ToolError ? err.message : "The operation failed unexpectedly.";
    }
    steps.push({
      tool: friendlyName,
      summary:
        ok
          ? summarizeSuccess(friendlyName, output)
          : `${friendlyName} reported a problem`,
      ok,
    });
    history.push({ role: "tool", content: output.slice(0, MAX_TOOL_OUTPUT_CHARS), tool_call_id: call.id, name: call.name });
  }
}

function summarizeSuccess(friendlyName: string, output: string): string {
  const tool = friendlyName;
  const firstLine = output.split("\n")[0] ?? "";
  switch (tool) {
    case "create_tournament":
      return firstLine.includes("deployed") ? `Created tournament` : "Started creating a tournament";
    case "import_csv":
      return output.startsWith("Imported") ? "Imported data" : "Ran a data import";
    case "change_tournament_settings":
      return output.startsWith("Done") ? "Saved tournament settings" : "Attempted a settings change";
    case "create_backup":
      return "Created a backup";
    case "check_health":
      return firstLine.includes("healthy") ? "Health check passed" : "Health check found a problem";
    case "start_tournament":
      return firstLine.includes("running again") ? "Started the tournament" : "Attempted to start the tournament";
    default:
      return tool;
  }
}

/**
 * Run one assistant turn: provider call(s) with a bounded in-process tool loop.
 * Tools run against the real Lintel services using the signed-in user's
 * permissions, so nothing the chat can do would be impossible through the UI.
 */
export async function runAssistantTurn(
  user: { id: string; email: string },
  messages: UiMessage[],
  attachments: AttachmentNote[],
): Promise<TurnResult> {
  const history: ChatMessageInput[] = [
    { role: "system", content: systemPrompt(user.email, new Date().toISOString()) },
    ...clampHistory(messages),
  ];
  attachNotes(history, attachments);

  const steps: TurnResult["steps"] = [];
  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const turn = await chatCompletion(history, TOOL_DEFINITIONS);
    if (turn.toolCalls.length === 0) {
      return { reply: turn.content.trim(), steps };
    }
    history.push({ role: "assistant", content: turn.content || "" });
    await runToolCalls(user.id, turn.toolCalls, history, steps);
  }
  // The model kept calling tools; let it summarise once more without tools.
  const final = await chatCompletion(history, []);
  return { reply: final.content.trim(), steps };
}
