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
import { deliveryState } from "./chatDeliveryModel";
import { chatSendRetention } from "./chatSendDurableModel";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";
import { clearTranscriptWindows } from "./transcriptStore";
import type { ChatBackfillResult, ChatStartResult, KnownChatWindow } from "./chatSessionAuthority";
import type { ChatResumeResult } from "./chatResume";
import { TERMINAL_VIEWER_RECONNECTED_EVENT } from "../../lib/terminalViewerEvents";
import { DetachedUnresolvedSends } from "./DetachedUnresolvedSends";
import type { ChatTranscriptRowContext } from "./ChatTranscriptRow";
import { ChatSetupState } from "./ChatSetupState";
import { CHAT_BODY_NONE, chatBodyView } from "./chatBodyVisibility";
import { AgentStateIndicator } from "./AgentStateIndicator";
import { tabActivity } from "../../lib/tabActivity";
import type { Tab } from "../../lib/types";
import { useChatSession } from "./useChatSession";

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
    const day1 = BASE_MS - 3 * DAY_MS;
    const day2 = BASE_MS - 2 * DAY_MS;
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
    // Proven zero-write failed send from an unloaded earlier epoch: must keep Retry accessible in detachedUnresolvedEntries!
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
      return createElement(
        "div",
        null,
        createElement("div", { "data-testid": "timeline-count" }, latest.enrichedMessages.length),
        createElement(DetachedUnresolvedSends, {
          entries: latest.detachedUnresolvedEntries,
          deliverySends: readChatSends(tabId),
          claimedSendIds: [],
          rowContext,
        }),
      );
    }

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => { root!.render(createElement(Harness)); });
    await act(async () => { await Promise.resolve(); });

    // 1. Initial load fetches ONLY the last page: 0 backfill, 0 history_page, 0 leaked older user bubbles in timeline.
    expect(backfillCalls).toEqual([]);
    expect(historyPageCalls).toEqual([]);
    expect(latest.enrichedMessages).toHaveLength(100);
    const renderedIds = latest.enrichedMessages.map(({ msg }) => msg.id);
    expect(renderedIds).not.toContain("old-e3-unconfirmed");
    expect(renderedIds).not.toContain("old-codex-unconfirmed");
    expect(renderedIds).not.toContain("old-codex-failed");
    expect(renderedIds).not.toContain("old-codex-dismissed");
    expect(latest.allMessages.some((msg) => msg.id === "old-e3-unconfirmed" || msg.id === "old-codex-unconfirmed" || msg.id === "old-codex-failed")).toBe(false);

    // P1-3: Proven failed send from unloaded earlier epoch stays accessible with Retry in the dedicated unresolved region!
    const unresolvedRegion = host.querySelector('[data-testid="chat-unresolved-sends"]')!;
    expect(unresolvedRegion).not.toBeNull();
    const failedBubble = unresolvedRegion.querySelector('[data-message-id="old-codex-failed"]')!;
    expect(failedBubble).not.toBeNull();
    const trigger = failedBubble.querySelector<HTMLButtonElement>('[role="status"] button')!;
    expect(trigger).not.toBeNull();
    await act(async () => { trigger.click(); });
    const retryBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === "Retry");
    expect(retryBtn).toBeDefined();
    await act(async () => { retryBtn!.click(); });
    expect(retriedIds).toEqual(["old-codex-failed"]);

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
    }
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
    expect(presence!.getAttribute("aria-hidden")).toBe("true");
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
    expect(slowPresence.getAttribute("aria-hidden")).toBeNull();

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
});
