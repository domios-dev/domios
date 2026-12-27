import { act, useMemo } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import type { EnrichedChatEntry } from "./chatEnrichment";
import type { ChatTranscriptRowContext } from "./ChatTranscriptRow";
import type { MessageRowHandlers } from "./ChatMessageRow";
import { TabNameProvider } from "@codeterm/chat-ui";
import { MountedChatRows } from "./MountedChatRows";
import { useChatTabNameResolver, useChatTabNameStore } from "./useChatTabNameResolver";

const handlers: MessageRowHandlers = {
  clipFor: () => null, partsFor: () => [], selectedFor: () => false, cursorFor: () => false, joinNextFor: () => false,
  select: () => {}, rowMouseDown: () => {}, toggle: () => {}, range: () => {}, endRange: () => {}, quote: () => {}, ask: () => {},
};

const baseContext: ChatTranscriptRowContext = {
  tabId: "tab", promptAnswers: true, answeredInteractiveIds: new Set(), handlers,
  onContentLayout: () => {}, resolveTabName: () => undefined, resolvePeerName: () => undefined, onOpenPlan: () => {},
  resolvePlanRef: () => null, onRerunShellCommand: () => {}, onStopReminder: () => {}, onOpenJobs: () => {}, onFocusTab: () => {},
  onJumpToMessage: () => {}, onAnswerAsk: () => {}, deleteSend: () => {}, retrySend: () => {}, forkFrom: () => {}, revertTo: () => {},
};

it("updates displayed tab names across SDK inbound messages, reports, nested agent calls, and tool_call fallbacks without re-rendering plain rows", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const counts: Record<string, number> = {};
  (window as { __bubbleRenderCounts?: Record<string, number> }).__bubbleRenderCounts = counts;

  const plainUser: NormalizedChatMessage = { id: "plain-u", type: "user", content: "ordinary prompt" };
  const plainAssistant: NormalizedChatMessage = { id: "plain-a", type: "assistant", content: "ordinary reply" };
  const sdkInboundMsg: NormalizedChatMessage = {
    id: "sdk-inbound",
    type: "user",
    content: "hello from peer",
    fromTab: "other123",
    fromLabel: "",
    inboundKind: "tab",
  };
  const sdkReportMsg: NormalizedChatMessage = {
    id: "sdk-report",
    type: "user",
    content: "status: done\nFinished work",
    fromTab: "other123",
    fromLabel: "",
    inboundKind: "report",
  };
  const fallbackToolCallMsg: NormalizedChatMessage = {
    id: "fallback-tool",
    type: "tool_call",
    toolName: "Bash",
    toolKind: "command",
    toolDetail: 'domios send "ping fallback" --tab other123',
    toolInput: { command: 'domios send "ping fallback" --tab other123' },
    toolResult: "Sent",
    content: 'domios send "ping fallback" --tab other123',
  };
  const nestedSendMsg: NormalizedChatMessage = {
    id: "nested-send",
    type: "tool_call",
    toolName: "Bash",
    toolKind: "command",
    toolDetail: 'domios send "ping nested" --tab other123',
    toolInput: { command: 'domios send "ping nested" --tab other123' },
    toolResult: "Sent",
    content: 'domios send "ping nested" --tab other123',
  };
  const agentRunMsg: NormalizedChatMessage = {
    id: "agent-group",
    type: "tool_call",
    toolName: "Agent",
    content: "Subagent",
  };

  const rows: EnrichedChatEntry[] = [
    { msg: plainUser, item: { kind: "message", message: plainUser }, origin: undefined },
    { msg: plainAssistant, item: { kind: "message", message: plainAssistant }, origin: undefined },
    // SDK inbound tab message & report leave entry.origin undefined; MessageBubble derives effectiveOrigin via structuredInboundFromMessage.
    { msg: sdkInboundMsg, item: { kind: "message", message: sdkInboundMsg }, origin: undefined },
    { msg: sdkReportMsg, item: { kind: "message", message: sdkReportMsg }, origin: undefined },
    // Fallback tool_call where entry.item.kind !== "tool".
    { msg: fallbackToolCallMsg, item: { kind: "message", message: fallbackToolCallMsg }, origin: undefined },
    // Nested codeterm send inside event.agents.agents.
    {
      msg: agentRunMsg,
      item: {
        kind: "tool",
        event: {
          id: "agent-group",
          phase: "result",
          status: "success",
          kind: "task",
          summary: "Subagent",
          message: agentRunMsg,
          agents: {
            messages: [],
            agents: [
              {
                key: "sub-1",
                id: "sub-1",
                name: "Worker",
                state: "completed",
                depth: 0,
                actions: [
                  {
                    id: "nested-send",
                    status: "success",
                    kind: "command",
                    summary: nestedSendMsg.content,
                    detail: nestedSendMsg.content,
                  },
                ],
              },
            ],
          },
        },
      },
      origin: undefined,
    },
  ];
  const identities = rows.map((row, ordinal) => ({ id: row.msg.id, key: row.msg.id, ordinal }));
  const emptyMap = new Map();
  const emptySet = new Set<string>();

  function Harness({ names }: { names: ReadonlyMap<string, string> }) {
    const resolveTabName = useChatTabNameResolver(names);
    const tabNameStore = useChatTabNameStore(names);
    const rowContext = useMemo<ChatTranscriptRowContext>(() => ({ ...baseContext, resolveTabName }), [resolveTabName]);
    return (
      <TabNameProvider store={tabNameStore}>
        <MountedChatRows
          visible
          rows={rows}
          start={0}
          end={rows.length}
          identities={identities}
          liveToolId={null}
          daySeparators={emptyMap}
          originPropsById={emptyMap}
          reportRowsByRow={emptyMap}
          reportAfterIndex={emptyMap}
          outboundReports={[]}
          askAfterIndex={emptyMap}
          asks={[]}
          deliverySends={[]}
          claimedSendIds={[]}
          agentActivityKind="idle"
          agentActive={false}
          selected={emptySet}
          selecting={false}
          cursor={null}
          streamingId={null}
          latestFailedToolCallId={null}
          latestStopNoticeId={null}
          readOnly={false}
          forkableMessages={emptySet}
          canRevertTurns={false}
          rowContext={rowContext}
        />
      </TabNameProvider>
    );
  }

  try {
    await act(async () => root.render(<Harness names={new Map([["other123", "OldTitle"]])} />));
    // Expand the subagent group and nested action so the nested codeterm card renders.
    const agentGroupEl = host.querySelector('[data-message-id="agent-group"]')!;
    const buttons = Array.from(agentGroupEl.querySelectorAll<HTMLElement>('button[aria-expanded], summary[aria-expanded]'));
    for (const button of buttons) {
      if (button.getAttribute("aria-expanded") === "false") {
        await act(async () => button.click());
      }
    }
    const nestedButtons = Array.from(agentGroupEl.querySelectorAll<HTMLElement>('button[aria-expanded], summary[aria-expanded]'));
    for (const button of nestedButtons) {
      if (button.getAttribute("aria-expanded") === "false") {
        await act(async () => button.click());
      }
    }

    expect(host.querySelector('[data-message-id="sdk-inbound"]')?.textContent).toContain("OldTitle");
    expect(host.querySelector('[data-message-id="sdk-report"]')?.textContent).toContain("OldTitle");
    expect(host.querySelector('[data-message-id="fallback-tool"]')?.textContent).toContain("OldTitle");
    expect(host.querySelector('[data-message-id="agent-group"]')?.textContent).toContain("OldTitle");
    expect(counts["plain-u"]).toBe(1);
    expect(counts["plain-a"]).toBe(1);
    const agentGroupRendersBeforeRename = counts["agent-group"];

    await act(async () => root.render(<Harness names={new Map([["other123", "RenamedTitle"]])} />));

    expect(host.querySelector('[data-message-id="sdk-inbound"]')?.textContent).toContain("RenamedTitle");
    expect(host.querySelector('[data-message-id="sdk-inbound"]')?.textContent).not.toContain("OldTitle");
    expect(host.querySelector('[data-message-id="sdk-report"]')?.textContent).toContain("RenamedTitle");
    expect(host.querySelector('[data-message-id="sdk-report"]')?.textContent).not.toContain("OldTitle");
    expect(host.querySelector('[data-message-id="fallback-tool"]')?.textContent).toContain("RenamedTitle");
    expect(host.querySelector('[data-message-id="fallback-tool"]')?.textContent).not.toContain("OldTitle");
    expect(host.querySelector('[data-message-id="agent-group"]')?.textContent).toContain("RenamedTitle");
    expect(host.querySelector('[data-message-id="agent-group"]')?.textContent).not.toContain("OldTitle");
    // Plain rows (and even the enclosing MessageBubbles) must never re-render when another tab is renamed.
    expect(counts["plain-u"]).toBe(1);
    expect(counts["plain-a"]).toBe(1);
    expect(counts["sdk-inbound"]).toBe(1);
    expect(counts["sdk-report"]).toBe(1);
    expect(counts["fallback-tool"]).toBe(1);
    expect(counts["agent-group"]).toBe(agentGroupRendersBeforeRename);

    // Removing the tab clears the stale name without re-rendering any transcript row.
    await act(async () => root.render(<Harness names={new Map()} />));
    expect(host.querySelector('[data-message-id="sdk-inbound"]')?.textContent).not.toContain("RenamedTitle");
    expect(host.querySelector('[data-message-id="sdk-report"]')?.textContent).not.toContain("RenamedTitle");
    expect(host.querySelector('[data-message-id="fallback-tool"]')?.textContent).not.toContain("RenamedTitle");
    expect(host.querySelector('[data-message-id="agent-group"]')?.textContent).not.toContain("RenamedTitle");
    expect(counts["plain-u"]).toBe(1);
    expect(counts["plain-a"]).toBe(1);
  } finally {
    delete (window as { __bubbleRenderCounts?: Record<string, number> }).__bubbleRenderCounts;
    await act(async () => root.unmount());
    host.remove();
  }
});
