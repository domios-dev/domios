import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import {
  addChatSend,
  __setChatSendRepositoryForTest,
  ensureChatSendTabHydrated,
  failChatSendRequest,
  forgetChatSendsInMemory,
  observeDeliveryStatus,
  readChatSends,
} from "./chatSendStore";
import {
  canEditChatSend,
  canRetryChatSend,
  deliveryPresentation,
  deliverySendForRow,
  deliveryState,
  isWaitingSend,
  undeliveredSends,
  type DeliverySend,
  type HostSendLedger,
} from "./chatDeliveryModel";
import { chatSendRetention } from "./chatSendDurableModel";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";
import { clearTranscriptWindows } from "./transcriptStore";
import type { ChatBackfillResult, ChatStartResult, KnownChatWindow } from "./chatSessionAuthority";
import type { ChatResumeResult } from "./chatResume";
import { TERMINAL_VIEWER_RECONNECTED_EVENT } from "../../lib/terminalViewerEvents";
import { ChatTranscriptRow, type ChatTranscriptRowContext } from "./ChatTranscriptRow";
import { ChatSetupState } from "./ChatSetupState";
import { CHAT_BODY_NONE, chatBodyView, chatRowVisible, preSnapshotDeliverySends } from "./chatBodyVisibility";
import { sendsOfCurrentAttempt } from "./firstTurnLocalRows";
import { AgentStateIndicator } from "./AgentStateIndicator";
import { tabActivity } from "../../lib/tabActivity";
import type { Tab } from "../../lib/types";
import { useChatSession } from "./useChatSession";
import { openDeliveryActions } from "./chatStatus.testSupport";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_MS = 1_796_000_000_000;

let root: Root | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  clearTranscriptWindows();
  forgetChatSendsInMemory();
  __setChatSendRepositoryForTest(null);
  __setInvokeForTest(null);
  __setListenForTest(null);
  document.body.replaceChildren();
});

function turnPair(prefix: string, index: number, atMs: number, extraUser: Partial<NormalizedChatMessage> = {}): NormalizedChatMessage[] {
  return [
    {
      id: `${prefix}-u-${index}`,
      type: "user",
      content: `${prefix} question ${index}`,
      timestamp: new Date(atMs).toISOString(),
      seq: index * 2,
      ...extraUser,
    },
    {
      id: `${prefix}-a-${index}`,
      type: "assistant",
      content: `${prefix} answer ${index}`,
      timestamp: new Date(atMs + 1_000).toISOString(),
      seq: index * 2 + 1,
    },
  ];
}

function makeGap(sessionId: string, beforeOffset: number, cursor = "archived_visit"): NormalizedChatMessage {
  return {
    id: `history-gap:provider_session:${sessionId}:${beforeOffset}`,
    type: "system",
    content: "Earlier history is not loaded.",
    timelineMarker: {
      kind: "history_gap",
      source: "provider_session",
      session_id: sessionId,
      before_offset: beforeOffset,
      cursor,
    },
  };
}

describe("multi-epoch paged chat history and retained bubbles", () => {
  it("loads one bounded tail page on open, never shows user-only stretches, reconciles old submit_unconfirmed bubbles, preserves dismissals, and pages across epochs in order without teleporting", async () => {
    __setChatSendRepositoryForTest(new MemoryChatSendRepository());
    __setListenForTest(async () => () => {});

    const tabId = "multi-epoch-tab";
    const currentSession = "claude-epoch-3";
    const currentNonce = "launch-now";
    const day1 = BASE_MS - 5 * DAY_MS;
    const day2 = BASE_MS - 3 * DAY_MS;
    const day3Old = BASE_MS - DAY_MS;
    const today = BASE_MS;

    // Epoch 3 (current): 2 pages of 160 rows each (320 rows > SMALL_TRANSCRIPT_RAW_LIMIT 240).
    const epoch3Page2 = Array.from({ length: 80 }, (_, i) => turnPair("e3-p2", i, today + i * 5_000)).flat();
    const epoch3Page1 = Array.from({ length: 80 }, (_, i) =>
      turnPair("e3-p1", i, day3Old + i * 5_000, i === 20 ? { content: "unconfirmed yesterday prompt" } : {}),
    ).flat();

    // Deferred archived epochs: empty epoch 2b -> codex epoch 2 (100 rows) -> acp epoch 1 (60 rows).
    const gapEmpty = makeGap("2:2222222222222222", 0);
    const gapCodex = makeGap("1:1111111111111111", 0);
    const gapAcp = makeGap("0:0000000000000000", 0);

    const codexRows: NormalizedChatMessage[] = Array.from({ length: 50 }, (_, i) => [
      {
        id: `provider-session:1:1111111111111111:codex-u-${i}`,
        sourceSessionId: "codex-epoch-2",
        type: "user" as const,
        content: i === 10 ? "unconfirmed codex prompt" : i === 15 ? "dismissed codex prompt" : `codex question ${i}`,
        timestamp: new Date(day2 + i * 5_000).toISOString(),
        seq: i * 2,
      },
      {
        id: `provider-session:1:1111111111111111:codex-a-${i}`,
        sourceSessionId: "codex-epoch-2",
        type: "assistant" as const,
        content: `codex answer ${i}`,
        timestamp: new Date(day2 + i * 5_000 + 1_000).toISOString(),
        seq: i * 2 + 1,
      },
    ]).flat();
    const acpRows: NormalizedChatMessage[] = Array.from({ length: 30 }, (_, i) => [
      {
        id: `provider-session:0:0000000000000000:acp-u-${i}`,
        sourceSessionId: "acp-epoch-1",
        type: "user" as const,
        content: `acp question ${i}`,
        timestamp: new Date(day1 + i * 5_000).toISOString(),
        sourceRecord: { kind: "structured" as const, thread_id: "acp-epoch-1", item_id: `acp-u-${i}` },
        seq: i * 2,
      },
      {
        id: `provider-session:0:0000000000000000:acp-a-${i}`,
        sourceSessionId: "acp-epoch-1",
        type: "assistant" as const,
        content: `acp answer ${i}`,
        timestamp: new Date(day1 + i * 5_000 + 1_000).toISOString(),
        seq: i * 2 + 1,
      },
    ]).flat();

    const backfillCalls: number[] = [];
    const historyPageCalls: string[] = [];

    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") {
        const res: ChatStartResult = {
          kind: "snapshot",
          text: "",
          subscription_id: String(args?.subscriptionId ?? "sub-1"),
          source_session_id: currentSession,
          session_binding_nonce: currentNonce,
          offset: 200_000,
          start_offset: 100_000,
          offset_kind: "bytes",
          cursor: JSON.stringify({ kind: "bytes", incarnation: "e3", offset: 200_000 }),
          messages: epoch3Page2,
          archived_messages: [gapEmpty],
        };
        return res as T;
      }
      if (command === "chat_backfill") {
        const before = Number(args?.beforeOffset);
        backfillCalls.push(before);
        const page: ChatBackfillResult = {
          text: "",
          source_session_id: currentSession,
          session_binding_nonce: currentNonce,
          start_offset: 0,
          end_offset: 100_000,
          offset_kind: "bytes",
          older_lost: false,
          messages: epoch3Page1,
        };
        return page as T;
      }
      if (command === "chat_history_page") {
        const sessionId = String(args?.sessionId);
        historyPageCalls.push(sessionId);
        if (sessionId === "2:2222222222222222") return { messages: [gapCodex] } as T;
        if (sessionId === "1:1111111111111111") return { messages: [gapAcp, ...codexRows] } as T;
        if (sessionId === "0:0000000000000000") return { messages: acpRows } as T;
        return { messages: [] } as T;
      }
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [] as T;
      return {} as T;
    });

    // Seed retained bubbles from earlier pages & epochs before opening the chat.
    await ensureChatSendTabHydrated(tabId);
    addChatSend(tabId, {
      id: "old-e3-unconfirmed",
      correlationId: "old-e3-unconfirmed",
      content: "unconfirmed yesterday prompt",
      sentAtMs: day3Old + 20 * 5_000 - 400,
      echoBoundary: { sourceSessionId: currentSession, sessionBindingNonce: "launch-yesterday", lastRowId: "e3-p1-a-19", endOffset: 50_000 },
    });
    await observeDeliveryStatus({
      tab_id: tabId,
      send_id: "tx-e3-unc",
      correlationId: "old-e3-unconfirmed",
      state: "submit_unconfirmed",
      error: null,
      ledger_id: "ledger-old",
      sequence: 1,
      retained_from: 1,
    });
    addChatSend(tabId, {
      id: "old-codex-unconfirmed",
      correlationId: "old-codex-unconfirmed",
      content: "unconfirmed codex prompt",
      sentAtMs: day2 + 10 * 5_000 - 300,
      echoBoundary: { sourceSessionId: "codex-epoch-2", sessionBindingNonce: "launch-day2", lastRowId: "codex-a-9", endOffset: 10_000 },
    });
    await observeDeliveryStatus({
      tab_id: tabId,
      send_id: "tx-codex-unc",
      correlationId: "old-codex-unconfirmed",
      state: "submit_unconfirmed",
      error: null,
      ledger_id: "ledger-day2",
      sequence: 1,
      retained_from: 1,
    });
    // Proven zero-write failed send from an unloaded earlier epoch: stays hidden at tail until codex-epoch-2 loads.
    addChatSend(tabId, {
      id: "old-codex-failed",
      correlationId: "old-codex-failed",
      content: "failed codex prompt",
      sentAtMs: day2 + 12 * 5_000,
      echoBoundary: { sourceSessionId: "codex-epoch-2", sessionBindingNonce: "launch-day2", lastRowId: "codex-a-11", endOffset: 12_000 },
    });
    failChatSendRequest(tabId, "old-codex-failed", new Error("launch_degraded_before_write"));
    // Unproven submit_unconfirmed send with evicted boundary (never arrived): must stay uncertain forever.
    addChatSend(tabId, {
      id: "old-unproven-uncertain",
      correlationId: "old-unproven-uncertain",
      content: "e3-p2 question 0",
      sentAtMs: today - 60_000,
      echoBoundary: { sourceSessionId: currentSession, sessionBindingNonce: "launch-yesterday", lastRowId: "evicted-never-loaded", endOffset: 10_000 },
    });
    await observeDeliveryStatus({
      tab_id: tabId,
      send_id: "tx-unproven",
      correlationId: "old-unproven-uncertain",
      state: "submit_unconfirmed",
      error: null,
      ledger_id: "ledger-old",
      sequence: 2,
      retained_from: 1,
    });
    // Unproven submit_unconfirmed send anchored at the end of acp-epoch-1 whose text matches codex-epoch-2's first user turn:
    // loading both archived epochs MUST NOT cross-epoch confirm it from codex-epoch-2!
    addChatSend(tabId, {
      id: "old-acp-cross-epoch",
      correlationId: "old-acp-cross-epoch",
      content: "codex question 0",
      sentAtMs: day1 + 29 * 5_000 + 2_000,
      echoBoundary: { sourceSessionId: "acp-epoch-1", sessionBindingNonce: "launch-day1", lastRowId: "acp-a-29", endOffset: 5_000 },
    });
    await observeDeliveryStatus({
      tab_id: tabId,
      send_id: "tx-acp-cross",
      correlationId: "old-acp-cross-epoch",
      state: "submit_unconfirmed",
      error: null,
      ledger_id: "ledger-day1",
      sequence: 1,
      retained_from: 1,
    });
    addChatSend(tabId, {
      id: "old-codex-dismissed",
      correlationId: "old-codex-dismissed",
      content: "dismissed codex prompt",
      sentAtMs: day2 + 15 * 5_000 - 200,
      dismissed: true,
      echo: { content: "dismissed codex prompt", timestampMs: day2 + 15 * 5_000 },
      echoBoundary: { sourceSessionId: "codex-epoch-2", sessionBindingNonce: "launch-day2", lastRowId: "codex-a-14", endOffset: 15_000 },
    });

    const retriedIds: string[] = [];
    const noop = () => {};
    const rowContext: ChatTranscriptRowContext = {
      tabId,
      promptAnswers: false,
      answeredInteractiveIds: new Set(),
      handlers: {
        clipFor: () => null,
        partsFor: () => [],
        selectedFor: () => false,
        cursorFor: () => false,
        joinNextFor: () => false,
        select: noop,
        rowMouseDown: noop,
        toggle: noop,
        range: noop,
        endRange: noop,
        quote: noop,
        ask: noop,
      },
      onContentLayout: noop,
      resolveTabName: () => undefined,
      resolvePeerName: () => undefined,
      onOpenPlan: noop,
      resolvePlanRef: () => ({ title: "", planTitle: "", state: "loading", rawLabel: "", fullRef: "" }),
      onRerunShellCommand: noop,
      onStopReminder: noop,
      onOpenJobs: noop,
      onFocusTab: noop,
      onJumpToMessage: noop,
      onAnswerAsk: noop,
      deleteSend: noop,
      retrySend: (sendId: string) => { retriedIds.push(sendId); },
      forkFrom: noop,
      revertTo: noop,
    };

    let latest!: ReturnType<typeof useChatSession>;
    function Harness() {
      latest = useChatSession({
        tabId,
        agentSessionId: currentSession,
        sessionBindingNonce: currentNonce,
        active: true,
      });
      const deliverySends = readChatSends(tabId);
      return createElement(
        "div",
        null,
        createElement("div", { "data-testid": "timeline-count" }, latest.enrichedMessages.length),
        ...latest.enrichedMessages.map((entry) => {
          const deliverySend = deliverySendForRow(deliverySends, entry.msg);
          const deliveryView = deliverySend ? deliveryPresentation(deliverySend, false) : undefined;
          return createElement(ChatTranscriptRow, {
            key: entry.msg.id,
            entry,
            reports: [],
            asks: [],
            deliverySend,
            deliveryView,
            deliveryBehindTurn: false,
            selected: false,
            joinNext: false,
            selecting: false,
            cursor: false,
            streaming: false,
            latestFailedToolCall: false,
            forkable: false,
            revertible: false,
            context: rowContext,
          });
        }),
      );
    }

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => { root!.render(createElement(Harness)); });
    await act(async () => { await Promise.resolve(); });

    // 1. Initial load fetches ONLY the last page: 0 backfill, 0 history_page, 0 leaked older user bubbles in timeline,
    //    and NO attention block covering the tail.
    expect(backfillCalls).toEqual([]);
    expect(historyPageCalls).toEqual([]);
    expect(latest.enrichedMessages).toHaveLength(100);
    const renderedIds = latest.enrichedMessages.map(({ msg }) => msg.id);
    expect(renderedIds).not.toContain("old-e3-unconfirmed");
    expect(renderedIds).not.toContain("old-codex-unconfirmed");
    expect(renderedIds).not.toContain("old-codex-failed");
    expect(renderedIds).not.toContain("old-codex-dismissed");
    expect(latest.allMessages.some((msg) => msg.id === "old-e3-unconfirmed" || msg.id === "old-codex-unconfirmed" || msg.id === "old-codex-failed")).toBe(false);
    expect(host.querySelector('[data-testid="chat-unresolved-sends"]')).toBeNull();
    expect(host.textContent).not.toContain("Earlier messages needing attention");

    // Hiding `old-codex-failed` at the tail never alters or confirms its failed delivery state.
    const hiddenFailed = readChatSends(tabId).find((send) => send.id === "old-codex-failed")!;
    expect(deliveryState(hiddenFailed)).toBe("failed");

    // P1-1: Evicted-boundary uncertain send with matching text 60s later in today's tail MUST NOT fabricate delivery!
    const unproven = readChatSends(tabId).find((send) => send.id === "old-unproven-uncertain")!;
    expect(unproven.echo).toBeUndefined();
    expect(deliveryState(unproven)).toBe("uncertain");
    expect(chatSendRetention(unproven)).toBe("active");

    // 2. Scroll up to reveal remaining 60 rows of page 2, then fetch page 1 of current epoch.
    await act(async () => { await latest.loadOlder(false); });
    await act(async () => { await latest.loadOlder(false); });
    await act(async () => { latest.revealReadRows(); });
    expect(backfillCalls).toEqual([100_000]);
    expect(latest.backfillNotice).toBeNull();

    // Old submit_unconfirmed bubble in page 1 reconciled against the transcript and lost Delivery unconfirmed!
    const reconciledE3 = readChatSends(tabId).find((send) => send.id === "old-e3-unconfirmed")!;
    expect(reconciledE3.echo).toBeDefined();
    expect(deliveryState(reconciledE3)).toBe("delivered");
    expect(chatSendRetention(reconciledE3)).toBe("settled");

    // 3. Continue scrolling up through the rest of epoch 3, skipping empty epoch 2b into codex epoch 2, then acp epoch 1.
    for (let step = 0; step < 6 && historyPageCalls.length < 3; step++) {
      await act(async () => { await latest.loadOlder(false); });
      await act(async () => { latest.revealReadRows(); });
      if (historyPageCalls.length === 2 && !retriedIds.length) {
        // Once codex-epoch-2 loads, `old-codex-failed` appears at its own chronological slot with working Retry!
        const codexIds = latest.enrichedMessages.map(({ msg }) => msg.id);
        const failedIdx = codexIds.indexOf("old-codex-failed");
        const prevIdx = codexIds.indexOf("provider-session:1:1111111111111111:codex-a-11");
        expect(failedIdx).toBeGreaterThan(prevIdx);
        const failedBubble = host.querySelector('[data-message-id="old-codex-failed"]')!;
        expect(failedBubble).not.toBeNull();
        await openDeliveryActions(failedBubble);
        const menu = document.querySelector('[role="menu"][aria-label="Message actions"]')!;
        expect(menu.textContent).toContain("Not delivered: the agent did not start.");
        const retryBtn = [...menu.querySelectorAll("button")].find((b) => b.textContent === "Retry");
        expect(retryBtn).toBeDefined();
        await act(async () => { retryBtn!.click(); });
        expect(retriedIds).toEqual(["old-codex-failed"]);
      }
    }
    expect(retriedIds).toEqual(["old-codex-failed"]);
    expect(historyPageCalls).toEqual([
      "2:2222222222222222",
      "1:1111111111111111",
      "0:0000000000000000",
    ]);

    // Old submit_unconfirmed bubble from codex archived epoch reconciled and dropped Delivery unconfirmed!
    const reconciledCodex = readChatSends(tabId).find((send) => send.id === "old-codex-unconfirmed")!;
    expect(reconciledCodex.echo).toBeDefined();
    expect(deliveryState(reconciledCodex)).toBe("delivered");
    expect(chatSendRetention(reconciledCodex)).toBe("settled");

    // Cross-epoch uncertain bubble anchored at acp-a-29 MUST NOT confirm from codex-epoch-2's "codex question 0"!
    const crossEpoch = readChatSends(tabId).find((send) => send.id === "old-acp-cross-epoch")!;
    expect(crossEpoch.echo).toBeUndefined();
    expect(deliveryState(crossEpoch)).toBe("uncertain");
    expect(chatSendRetention(crossEpoch)).toBe("active");

    // Dismissed message in codex archived epoch remains hidden!
    const visibleAfterArchive = latest.enrichedMessages.map(({ msg }) => msg.id);
    expect(visibleAfterArchive).not.toContain("provider-session:1:1111111111111111:codex-u-15");

    // Sliding window anchored inside archived epoch stays at the oldest archived epoch (never teleported back to latest!).
    expect(visibleAfterArchive[0]).toBe("provider-session:0:0000000000000000:acp-u-0");
    expect(visibleAfterArchive).not.toContain("e3-p2-a-79");
  });

  it("thousands-of-messages fixture: initial open loads one bounded page, reopen/switch/reconnect never refetches full history or flickers loading, and scroll-up pages in order", async () => {
    __setChatSendRepositoryForTest(new MemoryChatSendRepository());
    __setListenForTest(async () => () => {});

    const tabId = "thousands-tab";
    const session = "runtime-stored-session";
    const nonce = "launch-3k";
    const TOTAL_PAGES = 30; // 30 * 100 = 3,000 messages
    const PAGE_ROWS = 100;
    const PAGE_BYTES = 10_000;
    const allPages: NormalizedChatMessage[][] = Array.from({ length: TOTAL_PAGES }, (_, pageIndex) =>
      Array.from({ length: PAGE_ROWS / 2 }, (_, pairIndex) => {
        const turn = pageIndex * (PAGE_ROWS / 2) + pairIndex;
        return turnPair("msg", turn, BASE_MS + turn * 2_000);
      }).flat(),
    );

    const startCalls: Array<{ knownWindow: KnownChatWindow | undefined }> = [];
    const backfillCalls: number[] = [];
    let resumeCalls = 0;

    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") {
        const known = args?.knownWindow as KnownChatWindow | undefined;
        startCalls.push({ knownWindow: known });
        const tailOffset = TOTAL_PAGES * PAGE_BYTES;
        if (known && known.source_session_id === session && known.session_binding_nonce === nonce && known.end_offset === tailOffset) {
          const unchanged: ChatStartResult = {
            kind: "unchanged",
            text: "",
            subscription_id: String(args?.subscriptionId ?? "sub"),
            source_session_id: session,
            session_binding_nonce: nonce,
            offset: tailOffset,
            start_offset: (TOTAL_PAGES - 1) * PAGE_BYTES,
            offset_kind: "bytes",
            cursor: JSON.stringify({ kind: "bytes", incarnation: "rt-3k", offset: tailOffset }),
          };
          return unchanged as T;
        }
        const snap: ChatStartResult = {
          kind: "snapshot",
          text: "",
          subscription_id: String(args?.subscriptionId ?? "sub"),
          source_session_id: session,
          session_binding_nonce: nonce,
          offset: tailOffset,
          start_offset: (TOTAL_PAGES - 1) * PAGE_BYTES,
          offset_kind: "bytes",
          cursor: JSON.stringify({ kind: "bytes", incarnation: "rt-3k", offset: tailOffset }),
          messages: allPages[TOTAL_PAGES - 1],
        };
        return snap as T;
      }
      if (command === "chat_resume") {
        resumeCalls += 1;
        const unsupported: ChatResumeResult = { kind: "unsupported", source_kind: "items" };
        return unsupported as T;
      }
      if (command === "chat_backfill") {
        const before = Number(args?.beforeOffset);
        backfillCalls.push(before);
        const pageIndex = Math.max(0, Math.floor(before / PAGE_BYTES) - 1);
        const page: ChatBackfillResult = {
          text: "",
          source_session_id: session,
          session_binding_nonce: nonce,
          start_offset: pageIndex * PAGE_BYTES,
          end_offset: (pageIndex + 1) * PAGE_BYTES,
          offset_kind: "bytes",
          older_lost: false,
          messages: allPages[pageIndex],
        };
        return page as T;
      }
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [] as T;
      return {} as T;
    });

    const loadingSamples: boolean[] = [];
    let latest!: ReturnType<typeof useChatSession>;
    function Harness({ active, history }: { active: boolean; history: "loading" | "complete" }) {
      latest = useChatSession({
        tabId,
        agentSessionId: session,
        sessionBindingNonce: nonce,
        active,
        history,
      });
      loadingSamples.push(latest.loading);
      return createElement("div", null, latest.enrichedMessages.length);
    }

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    // 1. Initial open: fetches ONLY 1 bounded page (100 of 3,000 messages), 0 backfill calls.
    await act(async () => { root!.render(createElement(Harness, { active: true, history: "loading" })); });
    await act(async () => { await Promise.resolve(); });
    expect(startCalls).toHaveLength(1);
    expect(startCalls[0].knownWindow).toBeUndefined();
    expect(backfillCalls).toEqual([]);
    expect(latest.enrichedMessages).toHaveLength(100);
    expect(latest.enrichedMessages[0].msg.id).toBe("msg-u-1450");
    expect(latest.enrichedMessages[99].msg.id).toBe("msg-a-1499");

    // Clear loading samples after initial mount so we prove ZERO loading flicker on switch/settle/focus.
    loadingSamples.length = 0;

    // 2. Runtime history settles ("loading" -> "complete"): keeps knownWindow, gets Unchanged, zero loading flicker.
    await act(async () => { root!.render(createElement(Harness, { active: true, history: "complete" })); });
    await act(async () => { await Promise.resolve(); });
    expect(startCalls).toHaveLength(2);
    expect(startCalls[1].knownWindow?.end_offset).toBe(300_000);
    expect(loadingSamples.every((value) => value === false)).toBe(true);

    // 3. Tab switch away and back: keeps knownWindow, gets Unchanged, zero full refetch, zero loading flicker.
    await act(async () => { root!.render(createElement(Harness, { active: false, history: "complete" })); });
    await act(async () => { root!.render(createElement(Harness, { active: true, history: "complete" })); });
    await act(async () => { await Promise.resolve(); });
    expect(startCalls).toHaveLength(3);
    expect(startCalls[2].knownWindow?.end_offset).toBe(300_000);
    expect(loadingSamples.every((value) => value === false)).toBe(true);

    // 4. Window focus / stream reconnect triggers chat_resume -> unsupported: keeps knownWindow, gets Unchanged, no repeated chat_resume.
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => { await Promise.resolve(); });
    await act(async () => { window.dispatchEvent(new Event(TERMINAL_VIEWER_RECONNECTED_EVENT)); });
    await act(async () => { await Promise.resolve(); });
    expect(resumeCalls).toBe(1);
    expect(startCalls.length).toBeGreaterThanOrEqual(5);
    expect(startCalls.slice(3).every((call) => call.knownWindow?.end_offset === 300_000)).toBe(true);
    expect(loadingSamples.every((value) => value === false)).toBe(true);
    expect(backfillCalls).toEqual([]);

    // 5. Scroll-up fetches the next older pages one by one in strict descending order.
    await act(async () => { await latest.loadOlder(false); });
    await act(async () => { latest.revealReadRows(); });
    expect(backfillCalls).toEqual([290_000]);
    expect(latest.enrichedMessages[0].msg.id).toBe("msg-u-1400");

    await act(async () => { await latest.loadOlder(false); });
    await act(async () => { latest.revealReadRows(); });
    expect(backfillCalls).toEqual([290_000, 280_000]);
    expect(latest.enrichedMessages[0].msg.id).toBe("msg-u-1350");

    await act(async () => { await latest.loadOlder(false); });
    await act(async () => { latest.revealReadRows(); });
    expect(backfillCalls).toEqual([290_000, 280_000, 270_000]);
    expect(latest.enrichedMessages[0].msg.id).toBe("msg-u-1300");
  });

  it("defers Connecting/loading on never-opened tab switch and reconnect via DeferredLoader so fast loads never flash", async () => {
    const readyTab = {
      id: "never-opened-tab",
      pty_id: null,
      title: "Fixture",
      agent_type: "claude",
      agent_session_id: "sess-never-opened",
      session_binding_nonce: "nonce-1",
      boot_stage: "agent_ready",
      backing: { kind: "chat_backend", plugin_id: "claude", session_id: "sess-never-opened" },
    } as unknown as Tab;

    // 1. Switching into a never-opened tab while its 1-row snapshot is in flight:
    //    body enters `starting`, which renders Connecting behind DeferredPresence (waiting + aria-hidden)
    //    AND DeferredLoader (.ct-deferred-loader[data-transition-state="present"]).
    const loadingView = chatBodyView({
      snapshotReady: false,
      hasHeldWindow: false,
      hasTranscript: false,
      chatLoading: true,
      unavailable: null,
      bootView: CHAT_BODY_NONE,
    });
    expect(loadingView.kind).toBe("starting");

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(ChatSetupState, {
        visible: true,
        tab: readyTab,
        view: loadingView,
        providerName: "Claude Code",
      }));
    });

    const presence = host.querySelector(".ct-deferred-presence") as HTMLElement | null;
    expect(presence).not.toBeNull();
    expect(presence!.getAttribute("data-phase")).toBe("waiting");
    expect(presence!.style.pointerEvents).toBe("none");
    const deferredLoader = host.querySelector('.ct-deferred-loader[data-transition-state="present"]');
    expect(deferredLoader).not.toBeNull();
    expect(deferredLoader!.querySelector('[role="status"][aria-label="Connecting…"]')).not.toBeNull();

    // Fast 1-row snapshot arrives before the reveal delay -> overlay unmounts cleanly without ever revealing.
    const readyView = chatBodyView({
      snapshotReady: true,
      hasHeldWindow: true,
      hasTranscript: true,
      chatLoading: false,
      unavailable: null,
      bootView: CHAT_BODY_NONE,
    });
    expect(readyView).toEqual(CHAT_BODY_NONE);
    await act(async () => {
      root!.render(createElement(ChatSetupState, {
        visible: true,
        tab: readyTab,
        view: readyView,
        providerName: "Claude Code",
      }));
    });
    expect(host.querySelector('[data-testid="chat-setup-state"]')).toBeNull();
    expect(host.querySelector(".ct-deferred-loader")).toBeNull();

    // Genuinely slow load: once ct-presence-enter begins, aria-hidden clears so Connecting becomes visible.
    await act(async () => {
      root!.render(createElement(ChatSetupState, {
        visible: true,
        tab: readyTab,
        view: loadingView,
        providerName: "Claude Code",
      }));
    });
    const slowPresence = host.querySelector(".ct-deferred-presence") as HTMLElement;
    await act(async () => {
      const ev = new Event("animationstart", { bubbles: true });
      Object.defineProperty(ev, "animationName", { value: "ct-presence-enter" });
      slowPresence.dispatchEvent(ev);
    });
    expect(slowPresence.getAttribute("data-phase")).toBe("entering");
    expect(slowPresence.style.pointerEvents).toBe("");

    // 2. Reconnect on an already-opened tab (hasHeldWindow: true): never shows Connecting overlay,
    //    and inline channel-loading indicator is also deferred via `.ct-deferred-loader`.
    const reconnectView = chatBodyView({
      snapshotReady: false,
      hasHeldWindow: true,
      hasTranscript: true,
      chatLoading: true,
      unavailable: null,
      bootView: CHAT_BODY_NONE,
    });
    expect(reconnectView).toEqual(CHAT_BODY_NONE);

    await act(async () => {
      root!.render(createElement(AgentStateIndicator, {
        activity: tabActivity({ agent_state: { state: "idle" } }, "Idle"),
        providerName: "Claude Code",
        channelLoadingLabel: "Claude Code loading chat",
      }));
    });
    const reconnectLoader = host.querySelector('.ct-deferred-loader[data-transition-state="present"][role="status"]');
    expect(reconnectLoader).not.toBeNull();
    expect(reconnectLoader!.getAttribute("aria-label")).toBe("Claude Code loading chat");
  });

  it("38 old unresolved sends (30 agent + 8 owner): newest messages fill the tail, fresh failed owner send stays reachable with Retry, and old sends appear only when their page loads", async () => {
    const repo = new MemoryChatSendRepository();
    __setChatSendRepositoryForTest(repo);
    __setListenForTest(async () => () => {});

    const tabId = "old-unresolved-38-tab";
    const currentSession = "claude-current";
    const currentNonce = "launch-today";
    const today = BASE_MS;
    const yesterday = BASE_MS - DAY_MS;
    const tailRows = Array.from({ length: 12 }, (_, i) => turnPair("today", i, today + i * 5_000)).flat();
    const yesterdayRows = Array.from({ length: 10 }, (_, i) => turnPair("yest", i, yesterday + i * 5_000)).flat();

    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") {
        const res: ChatStartResult = {
          kind: "snapshot",
          text: "",
          subscription_id: String(args?.subscriptionId ?? "sub-38"),
          source_session_id: currentSession,
          session_binding_nonce: currentNonce,
          offset: 400_000,
          start_offset: 200_000,
          offset_kind: "bytes",
          cursor: JSON.stringify({ kind: "bytes", incarnation: "c38", offset: 400_000 }),
          messages: tailRows,
        };
        return res as T;
      }
      if (command === "chat_backfill") {
        const page: ChatBackfillResult = {
          text: "",
          source_session_id: currentSession,
          session_binding_nonce: currentNonce,
          start_offset: 0,
          end_offset: 200_000,
          offset_kind: "bytes",
          older_lost: false,
          messages: yesterdayRows,
        };
        return page as T;
      }
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [] as T;
      return {} as T;
    });

    await ensureChatSendTabHydrated(tabId);
    // 30 old unconfirmed agent messages across weeks.
    for (let i = 0; i < 30; i++) {
      const sentAtMs = today - (20 - Math.floor(i / 2)) * DAY_MS - i * 1_000;
      const wire = `<domios from="tab" label="Agent${i}">old routed update ${i}</domios>`;
      await observeDeliveryStatus({
        tab_id: tabId,
        send_id: `tx-old-agent-${i}`,
        correlationId: `old-agent-${i}`,
        state: "submit_unconfirmed",
        error: i % 3 === 0 ? "agent_turn_unanswered: ended" : null,
        ledger_id: "old-ledger",
        sequence: i + 1,
        retained_from: 1,
        system_send: { content: wire, sent_at_ms: sentAtMs },
      });
    }
    // 8 old owner sends across several earlier sessions and days (including 1 from yesterday's unloaded page of currentSession).
    for (let i = 0; i < 8; i++) {
      const isYesterdayCurrent = i === 7;
      const sentAtMs = isYesterdayCurrent ? yesterday + 4 * 5_000 + 2_500 : today - (12 - i) * DAY_MS;
      const session = isYesterdayCurrent ? currentSession : `earlier-session-${i % 3}`;
      const id = `old-owner-${i}`;
      addChatSend(tabId, {
        id,
        correlationId: id,
        content: `old owner message ${i}`,
        sentAtMs,
        echoBoundary: {
          sourceSessionId: session,
          sessionBindingNonce: `old-nonce-${i}`,
          lastRowId: isYesterdayCurrent ? "yest-a-4" : `old-prev-${i}`,
          endOffset: isYesterdayCurrent ? 50_000 : 1_000,
        },
      });
      if (i % 2 === 0) {
        failChatSendRequest(tabId, id, new Error("launch_ended_before_write"));
      } else {
        await observeDeliveryStatus({
          tab_id: tabId,
          send_id: `tx-old-owner-${i}`,
          correlationId: id,
          state: "submit_unconfirmed",
          error: null,
          ledger_id: "old-ledger",
          sequence: 100 + i,
          retained_from: 1,
        });
      }
    }
    // Also a send that failed seconds before reload / cache eviction (client clock 10 min behind, no boundary row or offset):
    // must stay visible with Retry alongside the live tail after reload, while all 38 old sends stay hidden!
    addChatSend(tabId, {
      id: "failed-before-reload-skewed",
      correlationId: "failed-before-reload-skewed",
      content: "failed right before reload",
      sentAtMs: today - 10 * 60 * 1000,
      echoBoundary: { sourceSessionId: currentSession, sessionBindingNonce: "prior-launch", lastRowId: null },
    });
    failChatSendRequest(tabId, "failed-before-reload-skewed", new Error("pty_unavailable"));
    // Persist the 38 old sends + the just-failed send and evict/reload the tab cache (clears ownedLocally, sets restored: true).
    await Promise.resolve();
    forgetChatSendsInMemory();
    await ensureChatSendTabHydrated(tabId);
    addChatSend(tabId, {
      id: "fresh-failed-now",
      correlationId: "fresh-failed-now",
      content: "fresh send that just failed",
      sentAtMs: today + 12 * 5_000,
      echoBoundary: { sourceSessionId: currentSession, sessionBindingNonce: currentNonce, lastRowId: "today-a-11", endOffset: 400_000 },
    });
    failChatSendRequest(tabId, "fresh-failed-now", new Error("pty_unavailable"));
    const retriedIds: string[] = [];
    const noop = () => {};
    const rowContext: ChatTranscriptRowContext = {
      tabId, promptAnswers: false, answeredInteractiveIds: new Set(),
      handlers: { clipFor: () => null, partsFor: () => [], selectedFor: () => false, cursorFor: () => false, joinNextFor: () => false,
        select: noop, rowMouseDown: noop, toggle: noop, range: noop, endRange: noop, quote: noop, ask: noop },
      onContentLayout: noop, resolveTabName: () => undefined, resolvePeerName: () => undefined,
      onOpenPlan: noop, resolvePlanRef: () => ({ title: "", planTitle: "", state: "loading", rawLabel: "", fullRef: "" }),
      onRerunShellCommand: noop, onStopReminder: noop, onOpenJobs: noop, onFocusTab: noop,
      onJumpToMessage: noop, onAnswerAsk: noop, deleteSend: noop,
      retrySend: (sendId: string) => { retriedIds.push(sendId); },
      forkFrom: noop, revertTo: noop,
    };

    let latest!: ReturnType<typeof useChatSession>;
    function Harness() {
      latest = useChatSession({ tabId, agentSessionId: currentSession, sessionBindingNonce: currentNonce, active: true });
      const deliverySends = readChatSends(tabId);
      return createElement("div", null, ...latest.enrichedMessages.map((entry) => {
        const deliverySend = deliverySendForRow(deliverySends, entry.msg);
        const deliveryView = deliverySend ? deliveryPresentation(deliverySend, false) : undefined;
        return createElement(ChatTranscriptRow, {
          key: entry.msg.id, entry, reports: [], asks: [], deliverySend, deliveryView,
          deliveryBehindTurn: false, selected: false, joinNext: false, selecting: false, cursor: false,
          streaming: false, latestFailedToolCall: false, forkable: false, revertible: false, context: rowContext,
        });
      }));
    }

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => { root!.render(createElement(Harness)); });
    await act(async () => { await Promise.resolve(); });

    const shownIds = latest.enrichedMessages.map(({ msg }) => msg.id);
    // All 24 newest tail rows + the skewed just-before-reload failed send + the 1 fresh failed owner send; ZERO of the 38 old unresolved sends!
    expect(shownIds).toEqual(["failed-before-reload-skewed", ...tailRows.map((r) => r.id), "fresh-failed-now"]);
    expect(canRetryChatSend(readChatSends(tabId).find((item) => item.id === "failed-before-reload-skewed")!)).toBe(true);
    expect(host.querySelector('[data-testid="chat-unresolved-sends"]')).toBeNull();
    expect(host.textContent).not.toContain("Earlier messages needing attention");

    // Delivery state of all 38 hidden sends is untouched (never confirmed).
    const allSends = readChatSends(tabId);
    for (let i = 0; i < 30; i++) {
      const s = allSends.find((item) => item.correlationId === `old-agent-${i}`)!;
      expect(deliveryState(s)).toBe("uncertain");
      expect(s.echo).toBeUndefined();
    }
    for (let i = 0; i < 8; i++) {
      const s = allSends.find((item) => item.id === `old-owner-${i}`)!;
      expect(deliveryState(s)).toBe(i % 2 === 0 ? "failed" : "uncertain");
      expect(s.echo).toBeUndefined();
    }

    // Fresh failed owner send stays reachable at the tail with working Retry!
    const freshSend = allSends.find((item) => item.id === "fresh-failed-now")!;
    expect(canRetryChatSend(freshSend)).toBe(true);
    const freshBubble = host.querySelector('[data-message-id="fresh-failed-now"]')!;
    expect(freshBubble).not.toBeNull();
    await openDeliveryActions(freshBubble);
    const menu = document.querySelector('[role="menu"][aria-label="Message actions"]')!;
    expect(menu.textContent).toMatch(/Not (?:sent|delivered)/);
    const retryBtn = [...menu.querySelectorAll("button")].find((b) => b.textContent === "Retry");
    expect(retryBtn).toBeDefined();
    await act(async () => { retryBtn!.click(); });
    expect(retriedIds).toEqual(["fresh-failed-now"]);

    // When yesterday's page loads, ONLY yesterday's own old send (`old-owner-7`) appears at its own chronological slot.
    await act(async () => { await latest.loadOlder(false); });
    await act(async () => { latest.revealReadRows(); });
    const afterIds = latest.enrichedMessages.map(({ msg }) => msg.id);
    const idxPrev = afterIds.indexOf("yest-a-4");
    const idxOld7 = afterIds.indexOf("old-owner-7");
    const idxNext = afterIds.indexOf("yest-u-5");
    expect(idxPrev).toBeGreaterThanOrEqual(0);
    expect(idxOld7).toBe(idxPrev + 1);
    expect(idxNext).toBe(idxOld7 + 1);
    expect(canEditChatSend(readChatSends(tabId).find((item) => item.id === "old-owner-7")!)).toBe(true);
    // Earlier-session sends stay hidden because their sessions are not loaded.
    for (let i = 0; i < 7; i++) expect(afterIds).not.toContain(`old-owner-${i}`);
  });

  it("failed snapshot with 38 old unresolved sends shows the error state and hides all 38 old sends while keeping a just-sent message visible", async () => {
    const repo = new MemoryChatSendRepository();
    __setChatSendRepositoryForTest(repo);
    __setListenForTest(async () => () => {});

    const tabId = "failed-snapshot-38-tab";
    const session = "claude-failed-snap";
    const nonce = "launch-fail-snap";
    const today = BASE_MS;

    __setInvokeForTest(async <T,>(command: string) => {
      if (command === "chat_start") throw new Error("Transcript store timed out");
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [] as T;
      return {} as T;
    });

    // Seed 30 old agent + 8 old owner sends and persist them, then reload so they hydrate with restored: true.
    await ensureChatSendTabHydrated(tabId);
    for (let i = 0; i < 30; i++) {
      const sentAtMs = today - (25 - Math.floor(i / 2)) * DAY_MS;
      await observeDeliveryStatus({
        tab_id: tabId, send_id: `tx-fs-agent-${i}`, correlationId: `fs-agent-${i}`,
        state: "submit_unconfirmed", error: null, ledger_id: "old-ledger", sequence: i + 1, retained_from: 1,
        system_send: { content: `<domios from="tab" label="Peer${i}">old msg ${i}</domios>`, sent_at_ms: sentAtMs },
      });
    }
    for (let i = 0; i < 8; i++) {
      const id = `fs-owner-${i}`;
      addChatSend(tabId, { id, correlationId: id, content: `weeks-old owner ${i}`, sentAtMs: today - (10 - i) * DAY_MS });
      if (i % 2 === 0) failChatSendRequest(tabId, id, new Error("launch_ended_before_write"));
      else {
        await observeDeliveryStatus({
          tab_id: tabId, send_id: `tx-fs-owner-${i}`, correlationId: id,
          state: "submit_unconfirmed", error: null, ledger_id: "old-ledger", sequence: 50 + i, retained_from: 1,
        });
      }
    }
    await Promise.resolve();
    forgetChatSendsInMemory();
    await ensureChatSendTabHydrated(tabId);

    const readyTab = {
      id: tabId, pty_id: "pty-fs", title: "FailedSnap", agent_type: "claude",
      agent_session_id: session, session_binding_nonce: nonce, boot_stage: "agent_ready",
      backing: { kind: "chat_backend", plugin_id: "claude", session_id: session },
    } as unknown as Tab;

    let latest!: ReturnType<typeof useChatSession>;
    let visibleIds: string[] = [];
    function Harness() {
      latest = useChatSession({ tabId, agentSessionId: session, sessionBindingNonce: nonce, active: true });
      const deliverySends = readChatSends(tabId);
      const undelivered = sendsOfCurrentAttempt(undeliveredSends(deliverySends), readyTab.pty_id, readyTab.session_binding_nonce);
      const preSnapshotSends = preSnapshotDeliverySends({
        hasBoundSession: true,
        attachmentState: latest.attachmentState,
        attachmentPaused: false,
        unavailable: latest.transcriptUnavailable,
        localFirstTurnSends: [],
        undelivered,
      });
      const setupView = chatBodyView({
        snapshotReady: latest.snapshotReady,
        hasHeldWindow: false,
        hasPreSnapshotSends: preSnapshotSends.length > 0,
        hasTranscript: latest.enrichedMessages.length > 0,
        chatLoading: latest.loading,
        unavailable: latest.transcriptUnavailable,
        bootView: CHAT_BODY_NONE,
        attachmentError: latest.attachmentState === "failed" ? latest.error : null,
      });
      const rendered = latest.enrichedMessages.filter(({ msg }) =>
        chatRowVisible(msg, { setupView, snapshotReady: latest.snapshotReady, hasHeldWindow: false, attachmentState: latest.attachmentState, preSnapshotSends }),
      );
      visibleIds = rendered.map(({ msg }) => msg.id);
      return createElement(
        "div",
        null,
        ...rendered.map(({ msg }) => createElement("div", { key: msg.id, "data-message-id": msg.id }, msg.content)),
        createElement(ChatSetupState, { visible: true, tab: readyTab, view: setupView, providerName: "Claude Code", onRetry: latest.retry, inLog: true }),
      );
    }

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => { root!.render(createElement(Harness)); });
    await act(async () => { await Promise.resolve(); });

    // Error state is visible and ZERO of the 38 old unresolved sends pose as the conversation!
    expect(latest.attachmentState).toBe("failed");
    expect(visibleIds).toEqual([]);
    expect(host.querySelector('[data-testid="chat-recovery-error"]')).not.toBeNull();
    expect(host.textContent).toContain("Chat didn't connect");
    expect(host.querySelectorAll("[data-message-id]").length).toBe(0);

    // Sending a fresh message right now keeps ONLY that message visible alongside the error state.
    await act(async () => {
      latest.addOptimistic("sent just now while offline", "just-now-send");
    });
    expect(visibleIds).toEqual(["just-now-send"]);
    expect(host.querySelector('[data-message-id="just-now-send"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="chat-recovery-error"]')).not.toBeNull();
  });

  it("3 really queued sends + 38 old unresolved sends: the 3 queued stay visible at the tail and counted on Stop (running, stopped, compacting, after reload), none of the 38 does", async () => {
    const repo = new MemoryChatSendRepository();
    __setChatSendRepositoryForTest(repo);
    __setListenForTest(async () => () => {});

    const tabId = "queued-3-plus-38-tab";
    const session = "claude-queued-3";
    const nonce = "launch-q3";
    const today = BASE_MS;
    const tailRows = Array.from({ length: 8 }, (_, i) => turnPair("live", i, today + i * 5_000)).flat();
    const compactingTailRows: NormalizedChatMessage[] = [
      ...tailRows,
      {
        id: "cmp-boundary-live",
        type: "system",
        systemSubtype: "compact_boundary",
        timelineMarker: { kind: "context_compaction" },
        content: "Context compacted",
        sourceSessionId: session,
        timestamp: new Date(today + 9 * 5_000).toISOString(),
      },
    ];
    let useCompactedRows = false;

    const queuedStatuses = Array.from({ length: 3 }, (_, i) => ({
      tab_id: tabId,
      send_id: `tx-held-${i}`,
      correlationId: `queued-live-${i}`,
      state: "held" as const,
      pending_reason: "held_active_turn",
      error: null,
      ledger_id: "live-ledger",
      sequence: i + 1,
      retained_from: 1,
    }));

    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") {
        const res: ChatStartResult = {
          kind: "snapshot",
          text: "",
          subscription_id: String(args?.subscriptionId ?? "sub-q3"),
          source_session_id: session,
          session_binding_nonce: nonce,
          offset: 300_000,
          start_offset: 150_000,
          offset_kind: "bytes",
          cursor: JSON.stringify({ kind: "bytes", incarnation: "q3", offset: 300_000 }),
          messages: useCompactedRows ? compactingTailRows : tailRows,
        };
        return res as T;
      }
      if (command === "chat_send_status") return queuedStatuses as T;
      if (command === "chat_send_dismissals") return [] as T;
      return {} as T;
    });

    // Seed 38 old unresolved sends + 3 really queued sends, persist, and reload (simulating window reload).
    await ensureChatSendTabHydrated(tabId);
    for (let i = 0; i < 30; i++) {
      const sentAtMs = today - (20 - Math.floor(i / 2)) * DAY_MS;
      await observeDeliveryStatus({
        tab_id: tabId, send_id: `tx-q38-agent-${i}`, correlationId: `q38-agent-${i}`,
        state: "submit_unconfirmed", error: null, ledger_id: "old-ledger", sequence: i + 1, retained_from: 1,
        system_send: { content: `<domios from="tab" label="Bot${i}">old ${i}</domios>`, sent_at_ms: sentAtMs },
      });
    }
    for (let i = 0; i < 8; i++) {
      const id = `q38-owner-${i}`;
      addChatSend(tabId, {
        id, correlationId: id, content: `old owner ${i}`, sentAtMs: today - (9 - i) * DAY_MS,
        echoBoundary: { sourceSessionId: i < 4 ? "earlier-session" : session, sessionBindingNonce: "old-nonce", lastRowId: `old-row-${i}`, endOffset: 10_000 },
      });
      if (i % 2 === 0) failChatSendRequest(tabId, id, new Error("launch_ended_before_write"));
      else {
        await observeDeliveryStatus({
          tab_id: tabId, send_id: `tx-q38-owner-${i}`, correlationId: id,
          state: "submit_unconfirmed", error: null, ledger_id: "old-ledger", sequence: 60 + i, retained_from: 1,
        });
      }
    }
    for (let i = 0; i < 3; i++) {
      const id = `queued-live-${i}`;
      addChatSend(tabId, {
        id, correlationId: id, content: `queued message ${i}`, sentAtMs: today + 10 * 5_000 + i * 1_000,
        echoBoundary: { sourceSessionId: session, sessionBindingNonce: nonce, lastRowId: "live-a-7", endOffset: 300_000 },
      });
      await observeDeliveryStatus(queuedStatuses[i]);
    }
    await Promise.resolve();
    forgetChatSendsInMemory();
    await ensureChatSendTabHydrated(tabId);

    const ledger: HostSendLedger = new Map(queuedStatuses.map((s) => [s.send_id, { state: s.state }]));
    const restoredSends: readonly DeliverySend[] = readChatSends(tabId);
    expect(restoredSends.every((s) => s.restored === true)).toBe(true);

    // Counted on Stop in running, stopped/idle, and waiting states: always 3, never any of the 38 old sends!
    for (const activityKind of ["working", "idle", "waiting-on-user"] as const) {
      const counted = restoredSends.filter((s) => isWaitingSend(s, ledger, activityKind)).map((s) => s.id);
      expect(counted).toEqual(["queued-live-0", "queued-live-1", "queued-live-2"]);
    }

    let latest!: ReturnType<typeof useChatSession>;
    function Harness({ queueSendsBehindTurn }: { queueSendsBehindTurn: boolean }) {
      latest = useChatSession({ tabId, agentSessionId: session, sessionBindingNonce: nonce, active: true, queueSendsBehindTurn });
      return createElement("div", null, latest.enrichedMessages.length);
    }

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    // 1. Running chat after reload: the 3 queued sends sit at the tail; ZERO of the 38 old sends appear.
    await act(async () => { root!.render(createElement(Harness, { queueSendsBehindTurn: true })); });
    await act(async () => { await Promise.resolve(); });
    expect(latest.enrichedMessages.slice(-3).map(({ msg }) => msg.id)).toEqual(["queued-live-0", "queued-live-1", "queued-live-2"]);
    expect(latest.enrichedMessages.map(({ msg }) => msg.id)).toEqual([...tailRows.map((r) => r.id), "queued-live-0", "queued-live-1", "queued-live-2"]);

    // 2. Stopped/idle chat after reload: the 3 held sends stay visible at the tail; ZERO of the 38 old sends appear.
    await act(async () => { root!.render(createElement(Harness, { queueSendsBehindTurn: false })); });
    await act(async () => { await Promise.resolve(); });
    expect(latest.enrichedMessages.slice(-3).map(({ msg }) => msg.id)).toEqual(["queued-live-0", "queued-live-1", "queued-live-2"]);
    expect(latest.enrichedMessages.some(({ msg }) => msg.id.startsWith("q38-"))).toBe(false);

    // 3. Compacting chat after reload: the 3 held sends stay visible at the tail after the compaction boundary; ZERO of the 38 old sends appear.
    useCompactedRows = true;
    clearTranscriptWindows();
    await act(async () => { root!.unmount(); });
    root = createRoot(host);
    await act(async () => { root!.render(createElement(Harness, { queueSendsBehindTurn: true })); });
    await act(async () => { await Promise.resolve(); });
    expect(latest.enrichedMessages.slice(-3).map(({ msg }) => msg.id)).toEqual(["queued-live-0", "queued-live-1", "queued-live-2"]);
    expect(latest.enrichedMessages.some(({ msg }) => msg.id.startsWith("q38-"))).toBe(false);
  });
});
