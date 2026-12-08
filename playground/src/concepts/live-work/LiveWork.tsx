import { useEffect, useState } from "react";
import { reduceToolEvents, type NormalizedChatMessage } from "@codeterm/chat-core";
import { MessageBubble } from "@codeterm/chat-ui";
import "./liveWork.css";

/** How a harness feeds live work today: live = updates while the step runs; start = shown when the step starts,
 *  no progress; gap = the harness sends it but Domios drops it (being added); none = not available. */
export type Feed = "live" | "start" | "gap" | "none";
export const HARNESSES = ["Codex", "ACP · Gemini, Qwen…", "OpenCode", "Claude Code", "Cursor", "Rotterdom"] as const;

export const CARDS: { title: string; feeds: Feed[]; note?: string }[] = [
  { title: "Reading a file", feeds: ["start", "start", "start", "start", "none", "start"] },
  { title: "Running a command", feeds: ["live", "live", "gap", "gap", "none", "gap"], note: "Rotterdom needs partial stdout from the host" },
  { title: "Searching code", feeds: ["start", "start", "start", "start", "none", "start"] },
  { title: "Editing a file", feeds: ["live", "live", "gap", "start", "none", "gap"], note: "OpenCode v2 and Rotterdom stream the arguments" },
  { title: "Reading the web", feeds: ["start", "start", "start", "start", "none", "start"] },
  { title: "Thinking", feeds: ["live", "live", "live", "start", "none", "live"] },
  { title: "Plan progress", feeds: ["live", "live", "gap", "none", "none", "none"], note: "Shown in the composer's plan header, not in the transcript" },
  { title: "Sub-agents working", feeds: ["start", "gap", "gap", "start", "none", "none"] },
  { title: "Waiting for approval", feeds: ["live", "live", "live", "live", "none", "none"] },
  { title: "Compacting", feeds: ["live", "live", "live", "live", "none", "live"] },
  { title: "Retrying", feeds: ["live", "start", "gap", "live", "none", "none"] },
  { title: "Calling a tool (MCP)", feeds: ["live", "start", "start", "start", "none", "none"] },
];

function useTick(ms = 900) {
  const [n, setN] = useState(0);
  useEffect(() => { const t = setInterval(() => setN((v) => v + 1), ms); return () => clearInterval(t); }, [ms]);
  return n;
}

const OUTPUT = [
  " ✓ LivePreview.test.tsx (4 tests) 41ms",
  " ✓ ToolRunCard.test.tsx (9 tests) 133ms",
  " ✓ CommandCard.test.tsx (12 tests) 88ms",
  " ✓ EditCard.test.tsx (6 tests) 52ms",
  " ✓ FetchCard.test.tsx (3 tests) 17ms",
  " ✓ MessageBubble.status.test.tsx (6 tests) 61ms",
];
const NEW_LINES = [
  "  return <TurnStopNotice reason={reason} content={content} />;",
  "  // calm callout: title, next step, Details",
  "}",
];

/** Real transcript rows: the shipped MessageBubble and tool cards, fed running calls the way runtimes send them. */
function Transcript({ messages }: { messages: NormalizedChatMessage[] }) {
  return <>{reduceToolEvents(messages).map((item) => {
    const message = item.kind === "message" ? item.message : item.event.message;
    return <MessageBubble key={message.id} message={message} item={item.kind === "tool" ? item : undefined} />;
  })}</>;
}

function runningCalls(t: number): NormalizedChatMessage[] {
  const out = OUTPUT.slice(0, 2 + (t % (OUTPUT.length - 1))).join("\n");
  const added = NEW_LINES.slice(0, 1 + (t % NEW_LINES.length)).join("\n");
  const step = (i: number, summary: string, running = false): NormalizedChatMessage => ({
    id: `lw-step-${i}`, sourceSessionId: "lw", type: "tool_call", content: "browser", toolId: `lw-step-${i}`, toolName: "browser", toolKind: "generic",
    toolInput: { action: "click", action_summary: summary }, toolStatus: running ? "running" : "completed",
  });
  return [
    { id: "lw-cmd", type: "tool_call", content: "npx vitest run packages/chat-ui", toolId: "lw-cmd", toolName: "shell", toolKind: "command",
      toolInput: { command: "npx vitest run packages/chat-ui" }, toolStatus: "running", toolResult: out, toolStartedAtMs: Date.now() - 14_000 },
    { id: "lw-edit", type: "tool_call", content: "Edit", toolId: "lw-edit", toolName: "Edit", toolKind: "edit", toolStatus: "running",
      toolEdits: [{ path: "packages/chat-ui/src/MessageBubble.tsx", old: "  return <span className=\"min-w-0 truncate\">{label}</span>;", new: added }] },
    { id: "lw-fetch", type: "tool_call", content: "WebFetch", toolId: "lw-fetch", toolName: "WebFetch", toolKind: "fetch", toolStatus: "running",
      toolSummary: "agentclientprotocol.com", toolDetail: "https://agentclientprotocol.com/protocol/prompt-turn" },
    { id: "lw-mcp", type: "tool_call", content: "mcp__github__search_issues", toolId: "lw-mcp", toolName: "mcp__github__search_issues", toolKind: "generic",
      toolStatus: "running", toolInput: { query: "chat error callout", state: "open" } },
    step(1, "Open the gallery"), { id: "lw-step-1-r", sourceSessionId: "lw", type: "tool_result", content: "", toolId: "lw-step-1", toolResult: "ok" },
    step(2, "Switch to the dark theme"), { id: "lw-step-2-r", sourceSessionId: "lw", type: "tool_result", content: "", toolId: "lw-step-2", toolResult: "ok" },
    step(3, "Capture the running card", true),
  ];
}

export function LiveWorkRunning() {
  const t = useTick();
  return <div className="lw-stage"><Transcript messages={runningCalls(t)} /></div>;
}

const CHAT_SEQUENCE: NormalizedChatMessage[] = [
  { id: "lw-u", type: "user", content: "Make chat turn errors look clean and tell the user what to do next." },
  { id: "lw-a", type: "assistant", content: "I'll find where stop reasons render, map them to plain copy, then run the focused tests." },
  { id: "lw-s", type: "tool_call", content: "Grep", toolId: "lw-s", toolName: "Grep", toolKind: "search", toolStatus: "completed", toolSummary: "turn_stop_reason", toolResult: "MessageBubble.tsx:584\nrenderability.ts:16" },
  { id: "lw-r", type: "tool_call", content: "Read", toolId: "lw-r", toolName: "Read", toolKind: "read", toolStatus: "completed", toolSummary: "packages/chat-ui/src/MessageBubble.tsx", toolResult: "…" },
];

export function LiveWorkInChat() {
  const t = useTick();
  const phase = Math.floor(t / 5) % 3;
  const tail: NormalizedChatMessage[] = phase === 0
    ? [{ id: "lw-think", type: "thinking", content: "Comparing which runtime events arrive before a tool finishes, so the row can go live the moment the step starts." }]
    : phase === 1
      ? [{ id: "lw-edit2", type: "tool_call", content: "Edit", toolId: "lw-edit2", toolName: "Edit", toolKind: "edit", toolStatus: "running",
          toolEdits: [{ path: "packages/chat-ui/src/MessageBubble.tsx", old: "  return <span>{label}</span>;", new: NEW_LINES.slice(0, 1 + (t % 3)).join("\n") }] }]
      : [{ id: "lw-cmd2", type: "tool_call", content: "npx vitest run packages/chat-ui", toolId: "lw-cmd2", toolName: "shell", toolKind: "command", toolStatus: "running",
          toolInput: { command: "npx vitest run packages/chat-ui" }, toolResult: OUTPUT.slice(0, 1 + (t % OUTPUT.length)).join("\n"), toolStartedAtMs: Date.now() - 6_000 }];
  return <div className="lw-stage"><Transcript messages={[...CHAT_SEQUENCE, ...tail]} /></div>;
}

const Q_LABEL: Record<Feed, string> = { live: "live", start: "at start", gap: "being added", none: "—" };

export function LiveWorkMatrix() {
  return (
    <div className="lw">
      <div className="lw-intro">
        <h2>Which harness feeds live work</h2>
        From the provider adapters. “Being added” means the harness already sends it and the adapter work for 1.24 picks it up.
      </div>
      <div className="lw-matrix-wrap">
        <table className="lw-matrix">
          <thead><tr><th>Step</th>{HARNESSES.map((h) => <th key={h}>{h}</th>)}<th>Note</th></tr></thead>
          <tbody>
            {CARDS.map((card) => (
              <tr key={card.title}>
                <td>{card.title}</td>
                {card.feeds.map((f, i) => <td key={i} data-q={f}>{Q_LABEL[f]}</td>)}
                <td className="note">{card.note ?? ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
