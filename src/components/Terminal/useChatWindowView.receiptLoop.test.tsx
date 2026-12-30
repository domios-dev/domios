import { act, Component, useMemo, useRef, type ErrorInfo, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { ChatTranscriptRow, type ChatTranscriptRowContext } from "./ChatTranscriptRow";
import { useChatWindowView } from "./useChatWindowView";
import { useMountedChatWindow } from "./useMountedChatWindow";
import { useChatScroll } from "./useChatScroll";
import { clearTranscriptWindows, commitTranscriptBatch, commitTranscriptReplay, reconcileTranscriptWindow, useTranscriptWindow } from "./transcriptStore";
import { clearPersistedChatScrollState } from "./chatViewport";
import { addChatSend, ensureChatSendTabHydrated, forgetChatSendsInMemory, observeDeliveryStatus,
  readChatSends, __setChatSendRepositoryForTest } from "./chatSendStore";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";
import type { ChatSendStatus } from "./chatSendStatus";
import type { MountedEnrichRange } from "./chatViewportEnrichment";
import { IndexedChatRowGeometry } from "./chatRowGeometry";

const TAB = "receipt-loop";
const KEY = `${TAB}:session`;
const authority = { sourceSessionId: "session", sessionBindingNonce: "binding" };
const NOW = Date.now();
let root: Root;
let host: HTMLDivElement;
let failures: string[];
let projectedIds: string[];
let bubbleLayouts: number;
let measuredHeights: Map<string, Set<number>>;
let writes: string[];

class CaptureFailure extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: Error, info: ErrorInfo) { failures.push(`${error.message}\n${info.componentStack}`); }
  render() { return this.state.failed ? <p role="alert">Chat failed</p> : this.props.children; }
}

function extent(element: HTMLElement): number {
  if (element.hasAttribute("data-chat-window-row")) {
    const row = element.querySelector<HTMLElement>("[data-source-message-id]");
    const height = row?.dataset.sourceMessageId?.startsWith("disk-") ? 120 : 60;
    const id = element.dataset.chatWindowRow!;
    const seen = measuredHeights.get(id) ?? new Set<number>();
    seen.add(height); measuredHeights.set(id, seen);
    return height;
  }
  if (element.style.height) return Number.parseFloat(element.style.height) || 0;
  return Math.max(Number.parseFloat(element.style.minHeight) || 0,
    Array.from(element.children).reduce((sum, child) => sum + extent(child as HTMLElement), 0));
}

function offset(element: HTMLElement): number {
  const parent = element.parentElement;
  if (!parent || element.dataset.testid === "scroller") return 0;
  let top = offset(parent);
  for (const sibling of parent.children) {
    if (sibling === element) break;
    top += extent(sibling as HTMLElement);
  }
  return top + (Number.parseFloat(element.style.transform.slice(11)) || 0);
}

function Harness() {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const followTailRef = useRef(true);
  const userScrollingRef = useRef(false);
  const mountedRangeKeysRef = useRef<MountedEnrichRange | null>(null);
  const { transcript, anchorKey } = useTranscriptWindow(KEY);
  const view = useChatWindowView({ tabId: TAB, windowKey: KEY, agentSessionId: authority.sourceSessionId,
    transcript, anchorKey, followTailRef,
    mountedRangeKeysRef, scrollRef, transcriptOrder: "source", loadOlderPage: async () => null });
  projectedIds = view.enrichedMessages.map(entry => entry.msg.id);
  const mounted = useMountedChatWindow({ rows: view.enrichedMessages, scrollRef, active: true,
    followTailRef, userScrollingRef, mountedRangeKeysRef, sessionKey: KEY });
  const contentVersion = useMemo(() => ({ rows: view.enrichedMessages, revision: mounted.revision,
    start: mounted.range.start, end: mounted.range.end }),
  [view.enrichedMessages, mounted.revision, mounted.range.start, mounted.range.end]);
  const scroll = useChatScroll({ scrollRef, contentRef: mounted.contentRef, sessionKey: KEY, active: true,
    prependVersion: view.enrichedMessages[0]?.msg.id,
    loading: false, messageCount: view.enrichedMessages.length, contentVersion, followTailRef, userScrollingRef,
    onViewportChange: mounted.syncViewport, reconcileDetachedLayout: mounted.reconcileDetachedLayout,
    applyViewportIntent: mounted.applyViewportIntent, readMountedAnchor: mounted.readContentAnchor,
    finishLayoutGesture: mounted.finishLayoutGesture, onModeChange: mode => view.setHistoryReading(mode === "detached"),
    newerCount: view.hasNewerMessages ? Math.max(1, view.newerMessageCount) : 0 });
  const noop = () => {};
  const context: ChatTranscriptRowContext = {
    tabId: TAB, promptAnswers: true, answeredInteractiveIds: new Set(),
    handlers: { clipFor: () => null, partsFor: () => [], selectedFor: () => false, cursorFor: () => false,
      joinNextFor: () => false, select: noop, rowMouseDown: noop, toggle: noop, range: noop, endRange: noop, quote: noop, ask: noop },
    onContentLayout: () => { bubbleLayouts++; scroll.handleContentLayout(); }, resolveTabName: () => undefined,
    resolvePeerName: () => undefined, onOpenPlan: noop, resolvePlanRef: () => null, onRerunShellCommand: noop,
    onStopReminder: noop, onOpenJobs: noop, onFocusTab: noop, onJumpToMessage: noop, onAnswerAsk: noop,
    deleteSend: noop, retrySend: noop, forkFrom: noop, revertTo: noop,
  };
  return <div data-testid="scroller" ref={element => {
    scrollRef.current = element;
    if (!element || Object.prototype.hasOwnProperty.call(element, "scrollHeight")) return;
    let top = 0;
    const maximum = () => Math.max(0, extent(element) - 500);
    Object.defineProperties(element, {
      clientHeight: { get: () => 500 }, clientWidth: { get: () => 800 },
      scrollHeight: { get: () => extent(element) },
      scrollTop: { get: () => Math.min(top, maximum()), set: (value: number) => { top = Math.max(0, Math.min(value, maximum())); } },
    });
  }} onScroll={scroll.handleScroll}>
    <div ref={mounted.extentGuardRef}><div ref={mounted.contentRef}>
      <div ref={mounted.topSpacerRef} />
      <div ref={mounted.rowsRef}>{view.enrichedMessages.slice(mounted.range.start, mounted.range.end).map(entry =>
        <ChatTranscriptRow key={entry.msg.id} entry={entry} reports={[]} asks={[]} sourceOrdinal={0}
          selected={false} joinNext={false} selecting={false} cursor={false} streaming={false}
          latestFailedToolCall={false} forkable={false} revertible={false} context={context} />)}</div>
      <div ref={mounted.bottomSpacerRef} />
    </div></div>
  </div>;
}

function receipt(index: number): ChatSendStatus {
  const id = `relay-${index}`;
  return { tab_id: TAB, send_id: id, correlationId: id, ledger_id: "ledger", sequence: index + 1,
    retained_from: 1, state: "delivered", error: null,
    matched_row: { ordinal: 1, source: { source_session_id: authority.sourceSessionId,
      record: { kind: "structured", thread_id: authority.sourceSessionId, item_id: index < 9 ? `disk-${index}` : id } } },
    system_send: { content: `opaque-${index}`, sent_at_ms: NOW - 1000 + index } };
}

async function seed(knownTwin: boolean) {
  __setChatSendRepositoryForTest(new MemoryChatSendRepository());
  await ensureChatSendTabHydrated(TAB);
  const live: NormalizedChatMessage[] = [{ id: "relay-0", type: "user", content: "opaque-0", sourceSessionId: authority.sourceSessionId,
    ...(knownTwin ? { runtimeSourceItemId: "disk-0" } : {}) }];
  for (let index = 0; index < 29; index++) {
    const status = receipt(index);
    addChatSend(TAB, { id: status.send_id, correlationId: status.correlationId!,
      content: status.system_send!.content, sentAtMs: status.system_send!.sent_at_ms, status });
  }
  commitTranscriptBatch(KEY, { kind: "snapshot", authority, range: { start: 1000, end: 2000 }, rows: live });
  commitTranscriptBatch(KEY, { kind: "backfill", authority, range: { start: 0, end: 1000 },
    rows: [...Array.from({ length: 28 }, (_, index) => index + 1), 0].map(index => ({ id: index < 9 ? `disk-${index}` : `relay-${index}`, type: "user", content: `opaque-${index}`,
      sourceSessionId: authority.sourceSessionId, timestamp: new Date(NOW - 1000 + index).toISOString() })) });
}

async function seedOrphanTail() {
  __setChatSendRepositoryForTest(new MemoryChatSendRepository());
  await ensureChatSendTabHydrated(TAB);
  const disk: NormalizedChatMessage[] = [];
  const live: NormalizedChatMessage[] = [];
  for (let turn = 1; turn <= 3; turn++) {
    const at = NOW - 4000 + turn * 1000;
    const content = `<domios from="tab" label="Sender" tab="sender">opaque-${turn}</domios>`;
    for (let tool = 0; tool < 64; tool++) disk.push({ id: `tool-${turn}-${tool}`, type: "tool_call", content: "opaque",
      toolName: "exec", toolStatus: "completed", toolCompletedAtMs: at + tool });
    disk.push({ id: `answer-${turn}`, type: "assistant", content: `opaque-answer-${turn}` });
    const system = { content, sent_at_ms: at, runtime_source_item_id: `disk-${turn}`,
      placement: { sourceSessionId: authority.sourceSessionId, toolFlowId: `flow-${turn}`, inputMidTurn: false } };
    addChatSend(TAB, { id: `starter-${turn}`, correlationId: `starter-${turn}`, content, sentAtMs: at,
      status: { ...receipt(turn), send_id: `starter-${turn}`, correlationId: `starter-${turn}`, system_send: system,
        matched_row: { ordinal: 1, source: { source_session_id: authority.sourceSessionId,
          record: { kind: "structured", thread_id: authority.sourceSessionId, item_id: `starter-${turn}` } } } } });
    live.push({ id: `starter-${turn}`, type: "user", content, runtimeSourceItemId: `disk-${turn}`,
      toolFlowId: `flow-${turn}`, inputMidTurn: false, timestamp: new Date(at).toISOString() });
  }
  disk.push({ id: "running", type: "tool_call", content: "opaque", toolName: "exec", toolStatus: "running", toolStartedAtMs: NOW });
  reconcileTranscriptWindow(KEY, { kind: "snapshot", authority, range: null, placement: "oldest", rows: [
    { id: "provider-session:visit:first:session:old", sourceSessionId: "session", type: "user", content: "opaque-first" },
    { id: "provider-session:other:old", sourceSessionId: "other", type: "assistant", content: "opaque-other" },
  ] });
  reconcileTranscriptWindow(KEY, { kind: "snapshot", authority, range: { start: 100, end: 1000 }, rows: disk });
  commitTranscriptReplay(KEY, [{ authority, range: null, messages: live }]);
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  failures = []; projectedIds = []; bubbleLayouts = 0; measuredHeights = new Map(); writes = [];
  const update = IndexedChatRowGeometry.prototype.update;
  vi.spyOn(IndexedChatRowGeometry.prototype, "update").mockImplementation(function(this: IndexedChatRowGeometry, index, height) {
    const changed = update.call(this, index, height);
    if (changed) writes.push("mounted/height");
    return changed;
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function(this: HTMLElement) { return offset(this); });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
    const scroller = host.querySelector<HTMLElement>('[data-testid="scroller"]');
    const top = this === scroller ? 0 : offset(this) - (scroller?.scrollTop ?? 0);
    return { top, bottom: top + extent(this), height: extent(this), left: 0, right: 800, width: 800,
      x: 0, y: top, toJSON: () => ({}) };
  });
});

afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks();
  forgetChatSendsInMemory(); __setChatSendRepositoryForTest(null);
  clearTranscriptWindows(); clearPersistedChatScrollState(KEY);
});

for (const shape of ["not-yet-known", "known", "orphan-unloaded"] as const) it(`retained receipts converge with ${shape} twins through own send, streaming and every remount`, async () => {
  if (shape === "orphan-unloaded") await seedOrphanTail();
  else await seed(shape === "known");
  await act(async () => root.render(<CaptureFailure><Harness /></CaptureFailure>));
  console.info("receipt loop projection", { shape, duplicateIds: projectedIds.filter((id, index) => projectedIds.indexOf(id) !== index),
    measuredAtBothHeights: [...measuredHeights].filter(([, heights]) => heights.size > 1).map(([id]) => id), writes: writes.slice(-12), failures });
  expect(failures).toEqual([]);
  expect(new Set(projectedIds).size).toBe(projectedIds.length);
  if (shape !== "orphan-unloaded") expect(host.querySelectorAll('[data-chat-window-row="relay-0"]')).toHaveLength(1);
  let generation = 0;
  const remount = async (stage: string) => {
    await act(async () => root.render(<CaptureFailure key={++generation}><Harness /></CaptureFailure>));
    console.info("receipt loop stage", { shape, stage, writes: writes.slice(-12), failures });
    expect(failures).toEqual([]);
    expect(new Set(projectedIds).size).toBe(projectedIds.length);
  };
  await remount("retained");
  await act(async () => {
    addChatSend(TAB, { id: "own-token", correlationId: "own-token", content: "opaque-own", sentAtMs: NOW });
  });
  await remount("optimistic");
  await act(async () => {
    observeDeliveryStatus({ ...receipt(30), send_id: "own-send", correlationId: "own-token", system_send: undefined,
      matched_row: undefined, state: "written", sequence: 40 });
  });
  await remount("written");
  await act(async () => { commitTranscriptReplay(KEY, [{ authority, range: null, messages: [
    { id: "own-send", type: "user", content: "opaque-own", sourceSessionId: authority.sourceSessionId },
    { id: "own-answer", type: "assistant", content: "opaque-stream", toolFlowId: "own-flow" },
  ] }]); });
  await remount("live-row");
  await act(async () => { commitTranscriptReplay(KEY, [{ authority, range: null, messages: [
    { id: "own-send", type: "user", content: "opaque-own", runtimeSourceItemId: "own-disk", sourceSessionId: authority.sourceSessionId },
    { id: "own-answer", type: "assistant", content: "opaque-stream-continued", toolFlowId: "own-flow" },
  ] }]); });
  await remount("twin-known");
  await act(async () => observeDeliveryStatus({ ...receipt(30), send_id: "own-send", correlationId: "own-token",
    system_send: undefined, sequence: 41, matched_row: { ordinal: 1, source: { source_session_id: authority.sourceSessionId,
      record: { kind: "structured", thread_id: authority.sourceSessionId, item_id: "own-send" } } } }));
  expect(readChatSends(TAB).find(send => send.id === "own-token")?.status?.state).toBe("delivered");
  await remount("delivered");
  expect(host.querySelectorAll('[data-chat-window-row="own-token"]')).toHaveLength(1);
  expect(bubbleLayouts).toBeGreaterThan(0);
});
