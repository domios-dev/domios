import { act, useMemo } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { beginChatSendRetry, addChatSend, setChatSendDraft, failChatSendRequest, removeChatSend, observeDeliveryStatus, readChatSends,
  useChatSends, __setChatSendRepositoryForTest } from "./chatSendStore";
import { deliveryState, type DeliverySend } from "./chatDeliveryModel";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { ChatBlockHostProvider, TabNameProvider, type ChatMentionValue } from "@codeterm/chat-ui";
import { LinkedText } from "../../../packages/chat-ui/src/codeterm/LinkedText";
import type { EnrichedChatEntry } from "./chatEnrichment";
import { ChatTranscriptRow, type ChatTranscriptRowContext } from "./ChatTranscriptRow";
import { MountedChatRows } from "./MountedChatRows";
import { useChatTabNameResolver, useChatTabNameStore } from "./useChatTabNameResolver";
import { ChatMessageRow, type MessageRowHandlers } from "./ChatMessageRow";
import { recordDroppedUploads } from "./DroppedUploadNotice";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";
import { __setInvokeForTest } from "../../lib/bridge";
import * as audio from "./voice/audio";
import * as attachmentHandoff from "./meshAttachmentHandoff";
import { deliveryMarker, openDeliveryActions } from "./chatStatus.testSupport";

vi.mock("@codeterm/chat-ui", async (original) => {
  const actual = await original<typeof import("@codeterm/chat-ui")>();
  return {
    ...actual,
    MessageBubble: ({ message, userFooter, resolveTabName }: { message: NormalizedChatMessage; userFooter?: ReactNode; resolveTabName?: (ref: string) => string | undefined }) => {
      const counts = (window as { __bubbleRenderCounts?: Record<string, number> }).__bubbleRenderCounts;
      if (counts) counts[message.id] = (counts[message.id] ?? 0) + 1;
      const resolved = message.id === "send-row" || message.id === "origin-row" ? resolveTabName?.("other123") : undefined;
      return <div>{message.content}{resolved ? `[${resolved}]` : null}{userFooter}</div>;
    },
  };
});

const handlers: MessageRowHandlers = {
  clipFor: () => null, partsFor: () => [], selectedFor: () => false, cursorFor: () => false, joinNextFor: () => false,
  select: () => {}, rowMouseDown: () => {}, toggle: () => {}, range: () => {}, endRange: () => {}, quote: () => {}, ask: () => {},
};

const context: ChatTranscriptRowContext = {
  tabId: "tab", promptAnswers: true, answeredInteractiveIds: new Set(), handlers,
  onContentLayout: () => {}, resolveTabName: () => undefined, resolvePeerName: () => undefined, onOpenPlan: () => {},
  resolvePlanRef: () => null, onRerunShellCommand: () => {}, onStopReminder: () => {}, onOpenJobs: () => {}, onFocusTab: () => {},
  onJumpToMessage: () => {}, onAnswerAsk: () => {}, deleteSend: () => {}, retrySend: () => {}, forkFrom: () => {}, revertTo: () => {},
};

it("updates the article name and remote chip together when the peer inventory changes", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  const root = createRoot(host);
  const subscribers = new Set<() => void>();
  const content = 'Ask <domios type="tab" id="worker" peer="Desk #2" />';
  let value: ChatMentionValue | null = null;
  const binding = {
    read: (key: string) => key === JSON.stringify(["here", "tab", "mesh:Desk #2/worker"]) ? value : null,
    subscribe: (listener: () => void) => { subscribers.add(listener); return () => subscribers.delete(listener); },
    refresh: () => {},
  };
  try {
    await act(async () => root.render(<ChatBlockHostProvider value={{ mentionTabId: "here", mentions: { binding, open: vi.fn() } }}>
      <ChatMessageRow msg={{ id: "m", type: "user", content }} selected={false} selecting={false} joinNext={false} cursor handlers={handlers}>
        <LinkedText text={content} />
      </ChatMessageRow>
    </ChatBlockHostProvider>));
    const article = host.querySelector('[role="article"]')!;
    expect(article.getAttribute("aria-label")).toBe("user message: Ask @Unknown tab");
    value = { id: "mesh:peer/worker", title: "Lumen", kind: "tab" };
    await act(async () => subscribers.forEach(listener => listener()));
    expect(article.getAttribute("aria-label")).toBe("user message: Ask @Lumen");
    expect(article.querySelector('button[aria-label="Lumen, shell tab"]')).not.toBeNull();
    value = { ...value, title: "Ambiguous peer", state: "ambiguous" };
    await act(async () => subscribers.forEach(listener => listener()));
    expect(article.getAttribute("aria-label")).toBe("user message: Ask @Ambiguous peer");
    expect(article.textContent).toContain("Ambiguous peer");
    expect(article.querySelector('button[data-ref-kind="tab"]')).toBeNull();
  } finally { await act(async () => root.unmount()); }
});

it("omitted attachment retry stays sending during preparation without recovery controls and sends once", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const tabId = "omitted-preparation";
  __setChatSendRepositoryForTest(new MemoryChatSendRepository());
  let finishPreparation!: (draft: attachmentHandoff.AttachmentDraft) => void;
  const preparation = new Promise<attachmentHandoff.AttachmentDraft>(resolve => { finishPreparation = resolve; });
  const prepare = vi.spyOn(attachmentHandoff, "composeAttachmentDraft").mockReturnValue(preparation);
  const store = vi.spyOn(audio, "storeBlob").mockResolvedValue("/opaque/recovered.png");
  const requests: Array<Record<string, unknown> | undefined> = [];
  let requestObserved!: () => void;
  const sent = new Promise<void>(resolve => { requestObserved = resolve; });
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
    expect(command).toBe("chat_send_text");
    requests.push(args);
    requestObserved();
    return { tab_id: tabId, send_id: "retry-tx", correlationId: args?.clientToken, state: "delivered",
      error: null, sequence: 1, retained_from: 1, ledger_id: "ledger" } as T;
  });
  addChatSend(tabId, { id: "original", correlationId: "original", content: "earlier", sentAtMs: 1 });
  recordDroppedUploads(tabId, "original", [{ id: 1, name: "recovered.png", blob: new Blob(["image"], { type: "image/png" }),
    state: "failed", failure: { message: "interrupted", retryable: true } }]);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  function Harness() {
    return useChatSends(tabId).map(send => {
      const message: NormalizedChatMessage = { id: send.id, type: "user", content: send.content };
      const entry: EnrichedChatEntry = { msg: message, item: { kind: "message", message }, origin: undefined };
      return <ChatTranscriptRow key={send.id} entry={entry} reports={[]} asks={[]} ariaLabel="Attachment send"
        selected={false} joinNext={false} selecting={false} cursor={false} streaming={false} latestFailedToolCall={false}
        forkable={false} revertible={false} context={{ ...context, tabId }} deliverySend={send} deliveryView={deliveryState(send)} />;
    });
  }
  try {
    await act(async () => root.render(<Harness />));
    const marker = host.querySelector<HTMLButtonElement>(".ct-msg-dot__button")!;
    await act(async () => marker.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", bubbles: true, cancelable: true })));
    const retry = document.querySelector<HTMLButtonElement>('[role="menuitem"][aria-label="Retry omitted attachments"]');
    expect(retry).not.toBeNull();
    await act(async () => retry!.click());
    expect(prepare).toHaveBeenCalledTimes(1);
    const send = readChatSends(tabId).find(item => item.id !== "original")!;
    expect(send.correlationId).toBe(send.id);
    expect(deliveryState(send)).toBe("sending");
    const bubble = host.querySelector(`[data-message-id="${send.id}"]`)!;
    expect(bubble.querySelector('[role="status"]')?.textContent).toContain("Sending");
    expect([...bubble.querySelectorAll("button")].map(button => button.textContent)).not.toContain("Remove");
    expect([...bubble.querySelectorAll("button")].map(button => button.textContent)).not.toContain("Edit and resend");
    expect(requests).toHaveLength(0);
    await act(async () => marker.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", bubbles: true, cancelable: true })));
    const busyRetry = document.querySelector<HTMLButtonElement>('[role="menuitem"][aria-label="Retry omitted attachments"]')!;
    expect(busyRetry.disabled).toBe(true);
    await act(async () => busyRetry.click());
    await act(async () => { finishPreparation({ composed: "prepared attachment", transcribeFailed: false }); await sent; });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.clientToken).toBe(send.correlationId);
    expect(readChatSends(tabId)).toHaveLength(2);
    expect(deliveryState(readChatSends(tabId).find(item => item.id === send.id)!)).toBe("delivered");
  } finally {
    await act(async () => root.unmount()); host.remove();
    prepare.mockRestore(); store.mockRestore(); __setInvokeForTest(null); __setChatSendRepositoryForTest(null);
  }
});

it("offers Retry for a sendable refusal but never for an empty attachment-only draft", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const draft = { text: "", attachments: [], recordedVoiceAttachments: [], capsules: {}, reply: null };
  const send: DeliverySend = { id: "empty-refusal", content: "file1", sentAtMs: 1, correlationId: "own", requestFailed: true, draft };
  const message: NormalizedChatMessage = { id: send.id, content: send.content, type: "user" };
  const row: EnrichedChatEntry = { msg: message, item: { kind: "message", message }, origin: undefined };
  const retrySend = vi.fn();
  const render = (deliverySend: DeliverySend) => <ChatTranscriptRow entry={row} reports={[]} asks={[]}
    ariaLabel="Failed send" selected={false} joinNext={false} selecting={false} cursor={false} streaming={false}
    latestFailedToolCall={false} forkable={false} revertible={false} context={{ ...context, retrySend }}
    deliverySend={deliverySend} deliveryView="failed" />;
  try {
    await act(async () => root.render(render(send)));
    await openDeliveryActions(host);
    expect(Array.from(document.querySelectorAll('[role="menu"][aria-label="Message actions"] button')).some(button => button.textContent === "Retry")).toBe(false);
    addChatSend("empty-retry", send); setChatSendDraft("empty-retry", send.id, draft); failChatSendRequest("empty-retry", send.id);
    expect(beginChatSendRetry("empty-retry", send.id)).toBeUndefined();
    await act(async () => root.render(render({ ...send, draft: { ...draft, text: "sendable" } })));
    await openDeliveryActions(host);
    const retry = Array.from(document.querySelectorAll("button")).find(button => button.textContent === "Retry");
    expect(retry).toBeDefined();
    await act(async () => retry!.click());
    expect(retrySend).toHaveBeenCalledExactlyOnceWith(send.id);
  } finally { await act(async () => root.unmount()); host.remove(); removeChatSend("empty-retry", send.id); }
});

it("a failed routed send offers no Retry and tells the owner how to resend it", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const send: DeliverySend = {
    id: "routed-failure", content: "opaque", sentAtMs: 1, correlationId: "routed",
    status: { send_id: "routed-failure", state: "failed", error: "launch_degraded_before_write", tab_id: "tab", ledger_id: "ledger",
      sequence: 1, retained_from: 1, correlationId: "routed", system_send: { content: "opaque", sent_at_ms: 1 } },
  };
  const message: NormalizedChatMessage = { id: send.id, content: send.content, type: "user" };
  const row: EnrichedChatEntry = { msg: message, item: { kind: "message", message }, origin: { kind: "system", context: "CLI" } };
  const retrySend = vi.fn();
  try {
    await act(async () => root.render(<ChatTranscriptRow entry={row} reports={[]} asks={[]} ariaLabel="Routed send" selected={false}
      joinNext={false} selecting={false} cursor={false} streaming={false} latestFailedToolCall={false} forkable={false} revertible={false}
      context={{ ...context, retrySend }} deliverySend={send} deliveryView="failed" />));
    await openDeliveryActions(host);
    expect(Array.from(document.querySelectorAll('[role="menu"][aria-label="Message actions"] button')).some(button => button.textContent === "Retry")).toBe(false);
    expect(host.querySelector('[role="status"]')?.textContent).toContain("domios send");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("shows a refusal with an explicit Retry and removes it when delivery wins", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const send: DeliverySend = {
    id: "busy-row", content: "opaque", sentAtMs: 1, correlationId: "busy-correlation",
    draft: { text: "opaque", attachments: [], recordedVoiceAttachments: [], capsules: {}, reply: null },
    status: { send_id: "busy-request", state: "failed", error: "launch_ended_before_write", tab_id: "tab",
      ledger_id: "ledger", sequence: 1, retained_from: 1, correlationId: "busy-correlation" },
  };
  const message: NormalizedChatMessage = { id: send.id, content: send.content, type: "user" };
  const row: EnrichedChatEntry = { msg: message, item: { kind: "message", message }, origin: undefined };
  const retrySend = vi.fn();
  const render = (deliveryView: "failed" | "uncertain" | "delivered", deliverySend = send) =>
    <ChatTranscriptRow entry={row} reports={[]} asks={[]} ariaLabel="Own send" selected={false} joinNext={false}
      selecting={false} cursor={false} streaming={false} latestFailedToolCall={false} forkable={false} revertible={false}
      context={{ ...context, retrySend }} deliverySend={deliverySend} deliveryView={deliveryView} />;
  try {
    await act(async () => root.render(render("failed")));
    expect(deliveryState(send)).toBe("failed");
    expect(host.querySelector('[role="status"]')).not.toBeNull();
    expect(retrySend).not.toHaveBeenCalled();
    await openDeliveryActions(host);
    const retry = Array.from(document.querySelectorAll("button")).find(button => button.textContent === "Retry");
    expect(retry).toBeDefined();
    await act(async () => retry!.click());
    expect(retrySend).toHaveBeenCalledExactlyOnceWith(send.id);
    addChatSend("busy-retry", send);
    setChatSendDraft("busy-retry", send.id, send.draft!);
    observeDeliveryStatus({ ...send.status!, tab_id: "busy-retry" });
    const fresh = beginChatSendRetry("busy-retry", send.id);
    expect(fresh?.id).toBe(send.id);
    expect(fresh?.correlationId).not.toBe(send.correlationId);
    expect(readChatSends("busy-retry")).toHaveLength(1);
    expect(beginChatSendRetry("busy-retry", send.id)).toBeUndefined();
    await act(async () => root.render(render("uncertain", { ...send, status: { ...send.status!, state: "submit_unconfirmed", error: null } })));
    await openDeliveryActions(host);
    expect(Array.from(document.querySelectorAll('[role="menu"][aria-label="Message actions"] button')).some(button => button.textContent === "Retry")).toBe(false);
    expect(deliveryMarker(host)?.getAttribute("aria-label")).toContain("Delivery unconfirmed");
    await act(async () => root.render(render("delivered", { ...send, status: { ...send.status!, state: "delivered", error: null } })));
    expect(deliveryMarker(host)?.getAttribute("aria-label")).toBe("Message actions");
    expect(host.querySelector('[role="status"]')?.textContent).toBe("");
  } finally { await act(async () => root.unmount()); host.remove(); removeChatSend("busy-retry", send.id); }
});

it("shifting the mounted row range renders only entering rows and skips retained rows", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const counts: Record<string, number> = {};
  (window as { __bubbleRenderCounts?: Record<string, number> }).__bubbleRenderCounts = counts;
  const rows: EnrichedChatEntry[] = Array.from({ length: 40 }, (_, index) => {
    const msg: NormalizedChatMessage = { id: `row-${index}`, type: "assistant", content: `message ${index}` };
    return { msg, item: { kind: "message", message: msg }, origin: undefined };
  });
  const identities = rows.map(({ msg }) => ({ id: msg.id, key: msg.id, ordinal: 0 }));
  const emptyMap = new Map();
  const emptySet = new Set<string>();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const renderRange = (start: number, end: number) => (
    <MountedChatRows
      visible
      rows={rows}
      start={start}
      end={end}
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
      rowContext={context}
    />
  );
  try {
    await act(async () => root.render(renderRange(15, 30)));
    for (let i = 15; i < 30; i++) expect(counts[`row-${i}`]).toBe(1);
    await act(async () => root.render(renderRange(10, 25)));
    // Retained rows 15..24 must not re-render; only entering rows 10..14 render once.
    for (let i = 10; i < 15; i++) expect(counts[`row-${i}`]).toBe(1);
    for (let i = 15; i < 25; i++) expect(counts[`row-${i}`], `retained row-${i} re-rendered`).toBe(1);
    for (let i = 25; i < 30; i++) expect(host.querySelector(`[data-message-id="row-${i}"]`)).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    delete (window as { __bubbleRenderCounts?: Record<string, number> }).__bubbleRenderCounts;
  }
});

it("append-only streamed updates re-render only the new or changed row and never pre-existing inbound rows", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const counts: Record<string, number> = {};
  (window as { __bubbleRenderCounts?: Record<string, number> }).__bubbleRenderCounts = counts;
  const { projectContextEpochs, reduceToolEvents, stabilizeTimelineItems } = await import("@codeterm/chat-core");
  const { createEnrichmentCache } = await import("./chatEnrichment");
  const { enrichTimelineViewportFirst, priorityViewportRange } = await import("./chatViewportEnrichment");
  const cache = createEnrichmentCache();
  let priorTimeline: import("@codeterm/chat-core").TimelineItem[] | undefined;

  const baseMessages: NormalizedChatMessage[] = [
    {
      id: "report-1",
      type: "user",
      content: '<domios from="report" label="Ravel" tab="aaaa1111">Opaque report body</domios>',
      inboundKind: "report",
      segments: [{ type: "frame", kind: "tab", from: "report", attrs: { from: "report", label: "Ravel", tab: "aaaa1111" }, body: "Opaque report body", tip: null }],
    },
    { id: "a-1", type: "assistant", content: "Opaque assistant reply" },
    {
      id: "msg-2",
      type: "user",
      content: '<domios from="tab" label="Elgar" tab="bbbb2222">Opaque routed message</domios>',
      segments: [{ type: "frame", kind: "tab", from: "tab", attrs: { from: "tab", label: "Elgar", tab: "bbbb2222" }, body: "Opaque routed message", tip: null }],
    },
    { id: "a-2", type: "assistant", content: "Second reply" },
    { id: "loaded-file-edit", type: "tool_call", content: "", toolKind: "edit", toolName: "FileChange", toolId: "loaded-call", toolFlowId: "stream-turn", toolStatus: "completed",
      fileDiffs: [{ path: "r2/render-0.ts", kind: "add", additions: 1, deletions: 0,
        hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: ["+opaque"] }] }] },
    { id: "turn-diff-render", type: "tool_call", content: "", toolKind: "edit", toolName: "turn_diff", toolFlowId: "stream-turn", toolStatus: "completed",
      toolResult: Array.from({ length: 18 }, (_, index) => `--- /dev/null\n+++ b/r2/render-${index}.ts\n@@ -0,0 +1 @@\n+opaque\n`).join("") },
  ];

  const projectRows = (messages: NormalizedChatMessage[]) => {
    const reduced = stabilizeTimelineItems(priorTimeline, reduceToolEvents(projectContextEpochs(messages)));
    priorTimeline = reduced;
    const range = priorityViewportRange(reduced, { windowSize: 100 });
    return enrichTimelineViewportFirst(reduced, cache, range).entries;
  };

  const emptyMap = new Map();
  const emptySet = new Set<string>();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const renderRows = (rows: EnrichedChatEntry[], streamingId: string | null) => (
    <MountedChatRows
      visible
      rows={rows}
      start={0}
      end={rows.length}
      identities={rows.map(({ msg }) => ({ id: msg.id, key: msg.id, ordinal: 0 }))}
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
      agentActivityKind={streamingId ? "working" : "idle"}
      agentActive={streamingId !== null}
      selected={emptySet}
      selecting={false}
      cursor="report-1-segment-0"
      streamingId={streamingId}
      latestFailedToolCallId={null}
      latestStopNoticeId={null}
      readOnly={false}
      forkableMessages={emptySet}
      canRevertTurns={false}
      rowContext={context}
    />
  );

  try {
    const initialRows = projectRows(baseMessages);
    const summary = initialRows.find(row => row.msg.id === "turn-diff-render");
    expect(summary?.item.kind === "tool" && summary.item.event.fileChangeSummary).toBe(true);
    await act(async () => root.render(renderRows(initialRows, null)));
    for (const row of initialRows) expect(counts[row.msg.id]).toBe(1);

    // Append a new streaming assistant message.
    const chunk1Rows = projectRows([...baseMessages, { id: "a-stream", type: "assistant", content: "Chunk 1" }]);
    for (let i = 0; i < initialRows.length; i++) expect(chunk1Rows[i]).toBe(initialRows[i]);
    await act(async () => root.render(renderRows(chunk1Rows, "a-stream")));
    for (const row of initialRows) expect(counts[row.msg.id], `pre-existing row ${row.msg.id} re-rendered on append`).toBe(1);
    expect(counts["a-stream"]).toBe(1);

    // Grow the streamed assistant message with another chunk.
    const chunk2Rows = projectRows([...baseMessages, { id: "a-stream", type: "assistant", content: "Chunk 1 + Chunk 2" }]);
    for (let i = 0; i < initialRows.length; i++) expect(chunk2Rows[i]).toBe(initialRows[i]);
    await act(async () => root.render(renderRows(chunk2Rows, "a-stream")));
    for (const row of initialRows) expect(counts[row.msg.id], `pre-existing row ${row.msg.id} re-rendered on delta`).toBe(1);
    expect(counts["a-stream"]).toBe(2);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    delete (window as { __bubbleRenderCounts?: Record<string, number> }).__bubbleRenderCounts;
  }
});

it("exposes the accessible Fork from here action only for non-streaming own-session eligible assistant-cursor rows", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const sessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const cursorUuid = "22222222-2222-4222-8222-222222222222";
  const forkFrom = vi.fn();
  const baseMsg: NormalizedChatMessage & { forkCursor?: string } = {
    id: "msg_b:text:0",
    type: "assistant",
    content: "Complete assistant boundary",
    sourceSessionId: sessionId,
    toolFlowId: `${sessionId}:turn:send-2`,
    forkCursor: cursorUuid,
  };
  const rowHandlers: MessageRowHandlers = {
    ...handlers,
    clipFor: (id) => (id === baseMsg.id ? { id: baseMsg.id, role: "assistant", author: "Claude", source: baseMsg.content } : null),
  };
  const renderRow = (
    forkable: boolean,
    streaming: boolean,
    msg: NormalizedChatMessage & { forkCursor?: string } = baseMsg,
    expectedSessionId: string | null = sessionId,
  ) => {
    const entry: EnrichedChatEntry = { msg, item: { kind: "message", message: msg }, origin: undefined };
    return (
      <ChatTranscriptRow
        entry={entry}
        reports={[]}
        asks={[]}
        ariaLabel="Assistant message"
        selected={false}
        joinNext={false}
        selecting={false}
        cursor
        streaming={streaming}
        latestFailedToolCall={false}
        forkable={forkable}
        revertible={false}
        context={{ ...context, handlers: rowHandlers, forkFrom, forkMode: "assistant-cursor", expectedSessionId }}
      />
    );
  };

  const openMenu = async () => {
    const article = host.querySelector<HTMLElement>('[role="article"]')!;
    await act(async () => { article.focus(); });
    const dot = host.querySelector<HTMLButtonElement>('button[aria-label="Message actions"]')!;
    expect(dot).not.toBeNull();
    if (dot.getAttribute("aria-expanded") !== "true") {
      await act(async () => { dot.click(); });
    }
    expect(document.querySelector('[role="menu"][aria-label="Message actions"]')).not.toBeNull();
  };

  try {
    // Streaming row never renders Fork from here even if forkable were true.
    await act(async () => root.render(renderRow(true, true)));
    await openMenu();
    expect(document.querySelector('button[role="menuitem"][aria-label="Fork from here"]')).toBeNull();

    // Missing sourceSessionId fails closed and never renders Fork from here.
    await act(async () => root.render(renderRow(true, false, { ...baseMsg, sourceSessionId: undefined })));
    await openMenu();
    expect(document.querySelector('button[role="menuitem"][aria-label="Fork from here"]')).toBeNull();

    // Foreign session fails closed.
    await act(async () => root.render(renderRow(true, false, baseMsg, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")));
    await openMenu();
    expect(document.querySelector('button[role="menuitem"][aria-label="Fork from here"]')).toBeNull();

    // Non-eligible row never renders Fork from here.
    await act(async () => root.render(renderRow(false, false)));
    await openMenu();
    expect(document.querySelector('button[role="menuitem"][aria-label="Fork from here"]')).toBeNull();

    // Eligible complete own-session row renders Fork from here and forwards the exact native forkCursor once (never toolFlowId).
    await act(async () => root.render(renderRow(true, false)));
    await openMenu();
    const forkButton = document.querySelector<HTMLButtonElement>('button[role="menuitem"][aria-label="Fork from here"]');
    expect(forkButton).not.toBeNull();
    await act(async () => { forkButton!.click(); });
    expect(forkFrom).toHaveBeenCalledExactlyOnceWith(cursorUuid);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("explains under a waiting message bubble when the agent was stopped", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const msg: NormalizedChatMessage = { id: "waiting-1", type: "user", content: "held message" };
  const entry = { msg, item: { kind: "message" as const, message: msg }, origin: undefined };
  const queued: DeliverySend = {
    id: "waiting-1",
    correlationId: "corr-waiting-1",
    content: "held message",
    sentAtMs: 1,
    status: {
      send_id: "host-waiting-1",
      tab_id: "tab-1",
      correlationId: "corr-waiting-1",
      state: "held",
      error: null,
      pending_reason: "stopped_by_person",
      ledger_id: "ledger-1",
      sequence: 1,
      retained_from: 1,
    },
  };
  try {
    await act(async () => root.render(
      <ChatTranscriptRow entry={entry} reports={[]} asks={[]} ariaLabel="Waiting message"
        waitsForStoppedAgent
        deliverySend={queued} deliveryView="queued" selected={false} joinNext={false}
        selecting={false} cursor={false} streaming={false} latestFailedToolCall={false}
        forkable={false} revertible={false} context={context} />,
    ));
    expect(host.textContent).toContain("Waiting for your message or Restart.");

    await act(async () => root.render(
      <ChatTranscriptRow entry={entry} reports={[]} asks={[]} ariaLabel="Waiting message"
        deliverySend={queued}
        deliveryView="queued" selected={false} joinNext={false}
        selecting={false} cursor={false} streaming={false} latestFailedToolCall={false}
        forkable={false} revertible={false} context={context} />,
    ));
    expect(host.textContent).not.toContain("Waiting for your message or Restart.");

    await act(async () => root.render(
      <ChatTranscriptRow entry={entry} reports={[]} asks={[]} ariaLabel="Waiting message"
        waitsForLargeChat deliverySend={queued} deliveryView="queued" selected={false} joinNext={false}
        selecting={false} cursor={false} streaming={false} latestFailedToolCall={false}
        forkable={false} revertible={false} context={context} />,
    ));
    expect(host.textContent).toContain("Opening a large chat, this can take a few minutes");
    await act(async () => root.render(
      <ChatTranscriptRow entry={entry} reports={[]} asks={[]} ariaLabel="Waiting message"
        deliverySend={queued} deliveryView="queued" selected={false} joinNext={false}
        selecting={false} cursor={false} streaming={false} latestFailedToolCall={false}
        forkable={false} revertible={false} context={context} />,
    ));
    expect(host.textContent).not.toContain("Opening a large chat, this can take a few minutes");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("keeps one condition note while held input remains, including during a newer running turn", async () => {
  for (const reason of ["stopped_by_person", "stopped_by_agent"]) await heldNotice(reason);
});

async function heldNotice(reason: string) {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const rows: EnrichedChatEntry[] = ["first", "second"].map(id => {
    const msg: NormalizedChatMessage = { id, type: "user", content: `opaque-${id}` };
    return { msg, item: { kind: "message", message: msg }, origin: undefined };
  });
  let deliverySends: DeliverySend[] = rows.map(({ msg }) => ({
    id: msg.id, correlationId: msg.id, content: msg.content, sentAtMs: 1,
    status: { send_id: msg.id, tab_id: "tab", state: "held", pending_reason: reason, error: null,
      correlationId: msg.id, ledger_id: "ledger", sequence: 1, retained_from: 1 },
  }));
  const emptyMap = new Map();
  const emptySet = new Set<string>();
  const render = (stopped: boolean, ledger?: Map<string, NonNullable<DeliverySend["status"]>>, continuation = false) => <MountedChatRows visible rows={rows} start={0} end={rows.length}
    identities={rows.map(({ msg }) => ({ id: msg.id, key: msg.id, ordinal: 0 }))}
    liveToolId={null} daySeparators={emptyMap} originPropsById={emptyMap}
    reportRowsByRow={emptyMap} reportAfterIndex={emptyMap} outboundReports={[]} askAfterIndex={emptyMap} asks={[]}
    deliverySends={deliverySends} hostStatuses={ledger} claimedSendIds={[]} agentActivityKind={stopped ? "idle" : "working"}
    runtimeStoppedQuietly={stopped} stopContinuationRunning={continuation} agentActive={!stopped} selected={emptySet} selecting={false} cursor={null}
    streamingId={null} latestFailedToolCallId={null} latestStopNoticeId={null} readOnly={false}
    forkableMessages={emptySet} canRevertTurns={false} rowContext={context} />;
  const notice = reason === "stopped_by_agent" ? "Waiting for a message or Restart." : "Waiting for your message or Restart.";
  try {
    await act(async () => root.render(render(true)));
    expect(host.textContent?.split(notice)).toHaveLength(2);
    const fold = Array.from(host.querySelectorAll("button")).find(button => button.getAttribute("aria-label") === "Fold 1 queued");
    expect(fold).toBeDefined();
    await act(async () => fold!.click());
    const expand = Array.from(host.querySelectorAll("button")).find(button => button.getAttribute("aria-label") === "1 more queued");
    expect(expand).toBeDefined();
    await act(async () => expand!.click());
    expect(host.textContent).toContain("opaque-second");
    expect(host.textContent?.split(notice)).toHaveLength(2);
    await act(async () => root.render(render(false)));
    expect(host.textContent?.split(notice)).toHaveLength(2);
    await act(async () => root.render(render(false, undefined, true)));
    expect(host.textContent).not.toContain(notice);
    expect(host.textContent?.split("Waiting for the current answer to finish")).toHaveLength(2);
    await act(async () => root.render(render(true, undefined, true)));
    expect(host.textContent?.split(notice)).toHaveLength(2);
    expect(host.textContent).not.toContain("Waiting for the current answer to finish");
    await act(async () => root.render(render(false)));
    expect(host.textContent?.split(notice)).toHaveLength(2);
    const ledger = new Map(deliverySends.map(send => [send.status!.send_id, { ...send.status!, state: "written" as const, pending_reason: undefined }]));
    await act(async () => root.render(render(false, ledger)));
    expect(host.textContent).not.toContain(notice);
    expect(deliverySends.every(send => send.status?.state === "held")).toBe(true);
    deliverySends = deliverySends.map(send => ({ ...send, status: { ...send.status!, state: "written", pending_reason: undefined } }));
    await act(async () => root.render(render(false)));
    expect(host.textContent).not.toContain(notice);
    expect(host.textContent).toContain("opaque-first");
    expect(host.textContent).toContain("opaque-second");
  } finally { await act(async () => root.unmount()); host.remove(); }
}

it("renaming another tab re-renders only rows that reference tab names and updates their displayed name", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const counts: Record<string, number> = {};
  (window as { __bubbleRenderCounts?: Record<string, number> }).__bubbleRenderCounts = counts;

  const plainUser: NormalizedChatMessage = { id: "plain-u", type: "user", content: "ordinary prompt" };
  const plainAssistant: NormalizedChatMessage = { id: "plain-a", type: "assistant", content: "ordinary reply" };
  const sendMsg: NormalizedChatMessage = { id: "send-row", type: "tool_call", content: 'domios send --tab other123 "hi"' };
  const originMsg: NormalizedChatMessage = { id: "origin-row", type: "user", content: "from peer tab" };
  const rows: EnrichedChatEntry[] = [
    { msg: plainUser, item: { kind: "message", message: plainUser }, origin: undefined },
    { msg: plainAssistant, item: { kind: "message", message: plainAssistant }, origin: undefined },
    {
      msg: sendMsg,
      item: {
        kind: "tool",
        event: { id: "send-row", phase: "result", status: "success", kind: "codeterm", summary: sendMsg.content, detail: sendMsg.content, message: sendMsg },
      },
      origin: undefined,
    },
    {
      msg: originMsg,
      item: { kind: "message", message: originMsg },
      origin: { kind: "tab", tabIdShort: "other123", title: "" },
    },
  ];
  const identities = rows.map((row, ordinal) => ({ id: row.msg.id, key: row.msg.id, ordinal }));
  const emptyMap = new Map();
  const emptySet = new Set<string>();
  const resolvers: Array<(ref: string) => string | undefined> = [];

  function Harness({ names }: { names: ReadonlyMap<string, string> }) {
    const resolveTabName = useChatTabNameResolver(names);
    const tabNameStore = useChatTabNameStore(names);
    resolvers.push(resolveTabName);
    const rowContext = useMemo<ChatTranscriptRowContext>(() => ({ ...context, resolveTabName }), [resolveTabName]);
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
    expect(counts).toEqual({ "plain-u": 1, "plain-a": 1, "send-row": 1, "origin-row": 1 });

    await act(async () => root.render(<Harness names={new Map([["other123", "RenamedTitle"]])} />));
    expect(resolvers[1]).toBe(resolvers[0]);
    expect(resolvers[0]("other123")).toBe("RenamedTitle");
    // No transcript row re-renders on tab rename; leaf components subscribe directly to TabNameStore.
    expect(counts).toEqual({ "plain-u": 1, "plain-a": 1, "send-row": 1, "origin-row": 1 });
  } finally {
    delete (window as { __bubbleRenderCounts?: Record<string, number> }).__bubbleRenderCounts;
    await act(async () => root.unmount());
    host.remove();
  }
});
