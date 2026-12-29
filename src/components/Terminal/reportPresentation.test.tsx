import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import type { ToolEvent } from "@codeterm/chat-core";
import { ReportPresentationScope } from "@codeterm/chat-ui";
import { ChatTranscriptRow, OutboundReportRow, type ChatTranscriptRowContext } from "./ChatTranscriptRow";
import type { MessageRowHandlers } from "./ChatMessageRow";
import type { EnrichedChatEntry } from "./chatEnrichment";
import { anchorUnplacedReportRows, outboundReportRows, type LiveOutboundReport } from "./outboundReportRows";
import { useOutboundReportOwnership } from "./useOutboundReportRows";
import { placeChatRails } from "./chatBodyVisibility";
import { chatEntryTimeMs } from "./outboundReportPlacement";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const handlers: MessageRowHandlers = {
  clipFor: () => null, partsFor: () => [], selectedFor: () => false, cursorFor: () => false, joinNextFor: () => false,
  select: () => {}, rowMouseDown: () => {}, toggle: () => {}, range: () => {}, endRange: () => {}, quote: () => {}, ask: () => {},
};
const context: ChatTranscriptRowContext = {
  tabId: "sender", promptAnswers: true, answeredInteractiveIds: new Set(), handlers,
  onContentLayout: () => {}, resolveTabName: () => undefined, resolvePeerName: () => undefined, onOpenPlan: () => {},
  resolvePlanRef: () => null, onRerunShellCommand: () => {}, onStopReminder: () => {}, onOpenJobs: () => {}, onFocusTab: () => {},
  onJumpToMessage: () => {}, onAnswerAsk: () => {}, deleteSend: () => {}, retrySend: () => {}, forkFrom: () => {}, revertTo: () => {},
};

function command(id: string, detail: string, result = ""): ToolEvent {
  return { id, phase: "result", status: "success", kind: "command", summary: detail, detail, result,
    message: { id, type: "tool_call", content: detail, toolName: "Bash", toolKind: "command", toolDetail: detail, toolResult: result } };
}

function ReportWindow({ event, hiddenAfter = false, newer, live = [] }: {
  event: ToolEvent; hiddenAfter?: boolean; newer?: EnrichedChatEntry; live?: LiveOutboundReport[];
}) {
  const entry: EnrichedChatEntry = { msg: event.message, item: { kind: "tool", event }, origin: undefined };
  const rows = newer && !hiddenAfter ? [entry, newer] : [entry];
  const projection = outboundReportRows({ rows, transcript: [event.message], live, recipient: () => "Opaque receiver" });
  const placement = placeChatRails({ visible: true, hiddenBefore: false, hiddenAfter, messages: rows,
    messageTimeMs: chatEntryTimeMs, reportTimes: projection.rail.map(report => report.at), askTimes: [] }).reports;
  const anchored = anchorUnplacedReportRows(projection, placement);
  const ownedCallIds = useOutboundReportOwnership(anchored, placement);
  const railRow = (index: number) => <OutboundReportRow key={index} entry={projection.rail[index]} context={context} />;
  return <ReportPresentationScope ownedCallIds={ownedCallIds}>
    {(placement.afterIndex.get(-1) ?? []).map(railRow)}
    {rows.map((row, index) => <ChatTranscriptRow key={row.msg.id} entry={row}
      reports={[...(anchored.byRow.get(index) ?? []), ...(placement.afterIndex.get(index) ?? []).map(at => projection.rail[at])]} asks={[]}
      selected={false} joinNext={false} selecting={false} cursor={false} streaming={false}
      latestFailedToolCall={false} forkable={false} revertible={false} context={context} />)}
    {placement.trailing.map(railRow)}
  </ReportPresentationScope>;
}

async function mounted(event: ToolEvent, check: (host: HTMLElement) => void | Promise<void>, options?: { hiddenAfter?: boolean; live?: LiveOutboundReport[] }) {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ReportWindow event={event} {...options} />));
    await check(host);
  } finally { await act(async () => root.unmount()); host.remove(); }
}

it("an accepted report has one presentation and retains its command and output in Details", async () => {
  const detail = "domios agent report --from-pad result.md";
  const output = JSON.stringify({ report_id: "accepted-owner", target_tab_id: "target" });
  await mounted(command("accepted-call", detail, output), async host => {
    expect(host.querySelectorAll('[data-testid="chat-outbound-report"]').length).toBe(1);
    expect(host.querySelector('[data-testid="chat-report-call"]')).toBeNull();
    expect(host.querySelector('[data-message-id="accepted-call"]')).not.toBeNull();
    const card = host.querySelector<HTMLElement>('[data-testid="chat-outbound-report"]')!;
    await act(async () => card.querySelector<HTMLElement>("summary")!.click());
    expect(card.textContent).toContain(detail);
    expect(card.textContent).toContain(output);
  });
});

it("keeps one visible report before and after paging past a later receipt", async () => {
  const event = command("edge-call", "domios agent report --from-pad result.md",
    JSON.stringify({ report_id: "edge-report", target_tab_id: "target" }));
  event.message.timestamp = "2026-01-02T03:04:05Z";
  const newerMessage = { id: "newer", type: "assistant" as const, content: "Opaque continuation", timestamp: "2026-01-02T03:04:07Z" };
  const newer: EnrichedChatEntry = { msg: newerMessage, item: { kind: "message", message: newerMessage }, origin: undefined };
  const live: LiveOutboundReport[] = [{ targetTabId: "target", at: Date.parse("2026-01-02T03:04:06Z"), position: null,
    descriptor: { reportId: "edge-report", recipient: "Opaque receiver", task: null, status: null, sha: null, message: "Opaque body", taskOutcome: null } }];
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ReportWindow event={event} hiddenAfter newer={newer} live={live} />));
    expect(host.querySelector('[data-testid="chat-report-call"]')).toBeNull();
    expect(host.querySelectorAll('[data-testid="chat-outbound-report"]').length).toBe(1);
    await act(async () => root.render(<ReportWindow event={event} hiddenAfter={false} newer={newer} live={live} />));
    expect(host.querySelector('[data-testid="chat-report-call"]')).toBeNull();
    expect(host.querySelectorAll('[data-testid="chat-outbound-report"]').length).toBe(1);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("a rejected transition with a later receipt keeps its failure marker outside its folded run and its reason one tap away", async () => {
  const report = command("rejected-call", "domios agent report --from-pad result.md", JSON.stringify({
    report_id: "rejected-owner", target_tab_id: "target",
    task_report: { persisted: false, transition_rejected: true, cause: "opaque refusal", report_outcome: "transition_rejected" },
  }));
  const other = command("ordinary-call", "git status");
  other.message.timestamp = "2026-01-02T03:04:05Z";
  const run: ToolEvent = { ...other, toolRun: { toolName: "Bash", kind: "command", members: [other, report],
    entries: [{ kind: "action", event: other }, { kind: "action", event: report }],
    runningCount: 0, failedCount: 0, latestStatus: "success", errors: [] } };
  await mounted(run, async host => {
    expect(host.querySelectorAll('[data-testid="chat-outbound-report"]').length).toBe(1);
    expect(host.querySelector('[data-testid="chat-report-call"]')).toBeNull();
    const owner = host.querySelector('[data-report-call-id="rejected-call"]')!;
    expect(owner.querySelector("details[open]")).toBeNull();
    expect(owner.querySelector('summary [data-state="failed"]')).not.toBeNull();
    const marker = owner.querySelector<HTMLButtonElement>('summary button[aria-haspopup="menu"]')!;
    expect(marker.getAttribute("aria-label")).toContain("Needs attention");
    await act(async () => marker.click());
    expect(document.querySelector('[role="note"]')?.textContent).toContain("opaque refusal");
    expect(owner.querySelector('summary[aria-expanded]')?.getAttribute("aria-expanded")).toBe("false");
    await act(async () => marker.click());
    expect(owner.closest("[data-message-id]")).toBeNull();
    expect(host.querySelector('[data-testid="chat-tool-run"]')?.getAttribute("data-expanded")).toBe("false");
  }, { hiddenAfter: true, live: [{ targetTabId: "target", at: Date.parse("2026-01-02T03:04:06Z"), position: null,
    descriptor: { reportId: "rejected-owner", recipient: "Opaque receiver", task: null, status: null, sha: null, message: "Opaque report",
      taskOutcome: { persisted: false, transitionRejected: true, cause: "opaque refusal", reportOutcome: "transition_rejected" } } }] });
});

it("a command without a receipt keeps one report call row", async () => {
  await mounted(command("unreceipted-call", "domios agent report --from-pad result.md"), host => {
    expect(host.querySelector('[data-testid="chat-outbound-report"]')).toBeNull();
    expect(host.querySelectorAll('[data-testid="chat-report-call"]').length).toBe(1);
  });
});
