import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { HostTranscriptRow } from "@codeterm/chat-core";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { setEventStreamId } from "../../lib/eventStreamReady";
import {
  addChatSend,
  __setChatSendRepositoryForTest,
  ensureChatSendTabHydrated,
  failChatSendRequest,
  forgetChatSendsInMemory,
  observeChatSendDismissal,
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
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";
import { clearHostChatPictures } from "./hostChatPictures";
import {
  hostBackfillPage,
  hostPage,
  hostRow,
  hostStartChanges,
  hostStartPage,
} from "./hostTranscript.testSupport";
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
import { UndeliveredHistory } from "./UndeliveredHistory";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_MS = 1_796_000_000_000;

let root: Root | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  clearHostChatPictures();
  setEventStreamId(null);
  forgetChatSendsInMemory();
  __setChatSendRepositoryForTest(null);
  __setInvokeForTest(null);
  __setListenForTest(null);
  document.body.replaceChildren();
});

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function turnPair(
  prefix: string,
  index: number,
  atMs: number,
  baseSeq: number,
  extraUser: Partial<Omit<HostTranscriptRow, "id" | "seq" | "content">> & { id?: string; content?: string } = {},
): HostTranscriptRow[] {
  const { id, content, ...rest } = extraUser;
  return [
    hostRow(id ?? `${prefix}-u-${index}`, baseSeq + index * 2, content ?? `${prefix} question ${index}`, {
      type: "user",
      timestamp: new Date(atMs).toISOString(),
      ...rest,
    }),
    hostRow(`${prefix}-a-${index}`, baseSeq + index * 2 + 1, `${prefix} answer ${index}`, {
      type: "assistant",
      timestamp: new Date(atMs + 1_000).toISOString(),
    }),
  ];
}

describe("multi-epoch paged chat history and retained bubbles", () => {
  it("loads one bounded tail page on open, never duplicates canonical sends, preserves dismissals, and pages across epochs in order without teleporting", async () => {
    setEventStreamId("fixture-stream");
    __setChatSendRepositoryForTest(new MemoryChatSendRepository());
    __setListenForTest(async () => () => {});

    const tabId = "multi-epoch-tab";
    const currentSession = "claude-epoch-3";
    const currentNonce = "launch-now";
    const epoch = "multi-epoch-host-visit";
    const day1 = BASE_MS - 5 * DAY_MS;
    const day2 = BASE_MS - 3 * DAY_MS;
    const day3Old = BASE_MS - DAY_MS;
    const today = BASE_MS;

    // One host-ordered list across archived and current visits:
    // acp (0..59) -> codex (60..159) -> epoch3 page 1 (160..319) -> epoch3 page 2 (320..479).
    const acpRows: HostTranscriptRow[] = Array.from({ length: 30 }, (_, i) => [
      hostRow(`provider-session:0:0000000000000000:acp-u-${i}`, i * 2, `acp question ${i}`, {
        sourceSessionId: "acp-epoch-1",
        type: "user",
        timestamp: new Date(day1 + i * 5_000).toISOString(),
      }),
      hostRow(`provider-session:0:0000000000000000:acp-a-${i}`, i * 2 + 1, `acp answer ${i}`, {
        sourceSessionId: "acp-epoch-1",
        type: "assistant",
        timestamp: new Date(day1 + i * 5_000 + 1_000).toISOString(),
      }),
    ]).flat();

    const codexRows: HostTranscriptRow[] = Array.from({ length: 50 }, (_, i) => [
      hostRow(
        i === 12 ? "old-codex-failed" : `provider-session:1:1111111111111111:codex-u-${i}`,
        60 + i * 2,
        i === 12 ? "failed codex prompt" : `codex question ${i}`,
        {
          sourceSessionId: "codex-epoch-2",
          type: "user",
          timestamp: new Date(day2 + i * 5_000).toISOString(),
        },
      ),
      hostRow(`provider-session:1:1111111111111111:codex-a-${i}`, 60 + i * 2 + 1, `codex answer ${i}`, {
        sourceSessionId: "codex-epoch-2",
        type: "assistant",
        timestamp: new Date(day2 + i * 5_000 + 1_000).toISOString(),
      }),
    ]).flat();

    const epoch3Page1 = Array.from({ length: 80 }, (_, i) =>
      turnPair("e3-p1", i, day3Old + i * 5_000, 160, i === 20 ? { id: "tx-e3-del", content: "yesterday prompt" } : {}),
    ).flat();
    const epoch3Page2 = Array.from({ length: 80 }, (_, i) => turnPair("e3-p2", i, today + i * 5_000, 320)).flat();

    const backfillCalls: string[] = [];

    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") {
        return hostStartPage(args?.subscriptionId, hostPage(epoch3Page2, {
          epoch,
          revision: 1,
          start: 320,
          end: 480,
          older: "available",
        })) as T;
      }
      if (command === "chat_page") {
        const beforeId = (args?.target as { kind?: string; id?: string } | undefined)?.id ?? "";
        backfillCalls.push(beforeId);
        if (beforeId === epoch3Page2[0].id) {
          return hostBackfillPage(hostPage(epoch3Page1, { epoch, revision: 1, start: 160, end: 320, older: "available" })) as T;
        }
        if (beforeId === epoch3Page1[0].id) {
          return hostBackfillPage(hostPage(codexRows, { epoch, revision: 1, start: 60, end: 160, older: "available" })) as T;
        }
        if (beforeId === codexRows[0].id) {
          return hostBackfillPage(hostPage(acpRows, { epoch, revision: 1, start: 0, end: 60, older: "complete" })) as T;
        }
        return hostBackfillPage(hostPage([], { epoch, revision: 1, start: 0, end: 0, older: "complete" })) as T;
      }
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [] as T;
      return {} as T;
    });

    await ensureChatSendTabHydrated(tabId);
    // Delivered receipt for an older page row: must never appear ahead of its page.
    addChatSend(tabId, {
      id: "old-e3-delivered",
      correlationId: "old-e3-delivered",
      content: "yesterday prompt",
      sentAtMs: day3Old + 20 * 5_000 - 400,
    });
    await observeDeliveryStatus({
      tab_id: tabId,
      send_id: "tx-e3-del",
      correlationId: "old-e3-delivered",
      state: "delivered",
      error: null,
      ledger_id: "ledger-old",
      sequence: 1,
      retained_from: 1,
    });
    // Failed send whose canonical host row sits in codex-epoch-2: W1 binds its Retry action onto that row.
    addChatSend(tabId, {
      id: "old-codex-failed",
      correlationId: "old-codex-failed",
      content: "failed codex prompt",
      sentAtMs: day2 + 12 * 5_000,
    });
    failChatSendRequest(tabId, "old-codex-failed", new Error("launch_degraded_before_write"));
    // Dismissed receipt: never projects a tail bubble.
    addChatSend(tabId, {
      id: "old-codex-dismissed",
      correlationId: "old-codex-dismissed",
      content: "dismissed codex prompt",
      sentAtMs: day2 + 15 * 5_000 - 200,
      dismissed: true,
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
    await flush();

    // 1. Initial load fetches ONLY the tail page: 0 backfill calls, no delivered/dismissed bubbles ahead of their page.
    expect(backfillCalls).toEqual([]);
    const renderedIds = latest.enrichedMessages.map(({ msg }) => msg.id);
    expect(renderedIds).not.toContain("old-e3-delivered");
    expect(renderedIds).not.toContain("tx-e3-del");
    expect(renderedIds).not.toContain("old-codex-dismissed");
    expect(host.querySelector('[data-testid="chat-unresolved-sends"]')).toBeNull();
    expect(host.textContent).not.toContain("Earlier messages needing attention");

    // 2. Page into epoch 3 page 1 -> codex epoch 2 -> acp epoch 1 in strict descending order.
    await act(async () => { latest.loadOlder(false); });
    await flush();
    expect(backfillCalls).toEqual([epoch3Page2[0].id]);
    expect(latest.backfillNotice).toBeNull();
    expect(latest.allMessages.filter((msg) => msg.id === "tx-e3-del")).toHaveLength(1);

    await act(async () => { latest.loadOlder(false); });
    await flush();
    expect(backfillCalls).toEqual([epoch3Page2[0].id, epoch3Page1[0].id]);
    // Once codex-epoch-2 loads, `old-codex-failed` carries its failed delivery state and working Retry at its exact slot (W1).
    const codexIds = latest.enrichedMessages.map(({ msg }) => msg.id);
    expect(codexIds.filter((id) => id === "old-codex-failed")).toHaveLength(1);
    const failedIdx = codexIds.indexOf("old-codex-failed");
    const prevIdx = codexIds.indexOf("provider-session:1:1111111111111111:codex-a-11");
    expect(failedIdx).toBe(prevIdx + 1);
    const failedBubble = host.querySelector('[data-message-id="old-codex-failed"]')!;
    expect(failedBubble).not.toBeNull();
    await openDeliveryActions(failedBubble);
    const menu = document.querySelector('[role="menu"][aria-label="Message actions"]')!;
    expect(menu.textContent).toContain("Not delivered: the agent did not start.");
    const retryBtn = [...menu.querySelectorAll("button")].find((b) => b.textContent === "Retry");
    expect(retryBtn).toBeDefined();
    await act(async () => { retryBtn!.click(); });
    expect(retriedIds).toEqual(["old-codex-failed"]);

    await act(async () => { latest.loadOlder(false); });
    await flush();
    expect(backfillCalls).toEqual([epoch3Page2[0].id, epoch3Page1[0].id, codexRows[0].id]);
    const visibleAfterArchive = latest.enrichedMessages.map(({ msg }) => msg.id);
    expect(visibleAfterArchive[0]).toBe("provider-session:0:0000000000000000:acp-u-0");
    expect(latest.canBackfillOlder).toBe(false);
  });

  it("thousands-of-messages fixture: initial open loads one bounded page, reopen/switch/reconnect never refetches full history or flickers loading, and scroll-up pages in order", async () => {
    setEventStreamId("fixture-stream");
    __setChatSendRepositoryForTest(new MemoryChatSendRepository());
    __setListenForTest(async () => () => {});

    const tabId = "thousands-tab";
    const session = "runtime-stored-session";
    const nonce = "launch-3k";
    const epoch = "rt-3k";
    const TOTAL_PAGES = 30; // 30 * 100 = 3,000 messages
    const PAGE_ROWS = 100;
    const allPages: HostTranscriptRow[][] = Array.from({ length: TOTAL_PAGES }, (_, pageIndex) =>
      Array.from({ length: PAGE_ROWS / 2 }, (_, pairIndex) => {
        const turn = pageIndex * (PAGE_ROWS / 2) + pairIndex;
        return turnPair("msg", turn, BASE_MS + turn * 2_000, 0);
      }).flat(),
    );

    const startCalls: Array<{ knownCut: { epoch: string; revision: number } | undefined }> = [];
    const backfillCalls: string[] = [];

    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") {
        const known = args?.knownCut as { epoch: string; revision: number } | undefined;
        startCalls.push({ knownCut: known });
        if (known && known.epoch === epoch && known.revision === 1) {
          return hostStartChanges(args?.subscriptionId, epoch, 1, []) as T;
        }
        return hostStartPage(args?.subscriptionId, hostPage(allPages[TOTAL_PAGES - 1], {
          epoch,
          revision: 1,
          start: (TOTAL_PAGES - 1) * PAGE_ROWS,
          end: TOTAL_PAGES * PAGE_ROWS,
          older: "available",
        })) as T;
      }
      if (command === "chat_page") {
        const beforeId = (args?.target as { kind?: string; id?: string } | undefined)?.id ?? "";
        backfillCalls.push(beforeId);
        const currentIndex = allPages.findIndex((rows) => rows[0]?.id === beforeId);
        const pageIndex = Math.max(0, currentIndex - 1);
        return hostBackfillPage(hostPage(allPages[pageIndex], {
          epoch,
          revision: 1,
          start: pageIndex * PAGE_ROWS,
          end: (pageIndex + 1) * PAGE_ROWS,
          older: pageIndex > 0 ? "available" : "complete",
        })) as T;
      }
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [] as T;
      return {} as T;
    });

    const heldWindowSamples: boolean[] = [];
    let latest!: ReturnType<typeof useChatSession>;
    function Harness({ active }: { active: boolean }) {
      latest = useChatSession({
        tabId,
        agentSessionId: session,
        sessionBindingNonce: nonce,
        active,
        retainAttachment: true,
      });
      heldWindowSamples.push(latest.hasHeldWindow);
      return createElement("div", null, latest.enrichedMessages.length);
    }

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    // 1. Initial open: fetches ONLY 1 bounded page (100 of 3,000 messages), 0 backfill calls.
    await act(async () => { root!.render(createElement(Harness, { active: true })); });
    await flush();
    expect(startCalls).toHaveLength(1);
    expect(startCalls[0].knownCut).toBeUndefined();
    expect(backfillCalls).toEqual([]);
    expect(latest.enrichedMessages).toHaveLength(100);
    expect(latest.enrichedMessages[0].msg.id).toBe("msg-u-1450");
    expect(latest.enrichedMessages[99].msg.id).toBe("msg-a-1499");

    // Clear samples after initial mount so we prove held content stays visible on switch/focus/reconnect.
    heldWindowSamples.length = 0;

    // 2. Tab switch away and back: sends knownCut, gets 0 changes, zero full refetch, held rows stay visible.
    await act(async () => { root!.render(createElement(Harness, { active: false })); });
    await act(async () => { root!.render(createElement(Harness, { active: true })); });
    await flush();
    expect(startCalls).toHaveLength(2);
    expect(startCalls[1].knownCut).toEqual({ epoch, revision: 1 });
    expect(heldWindowSamples.every((value) => value === true)).toBe(true);

    // 3. Window focus and stream reconnect keep held rows visible with zero backfill calls.
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
      window.dispatchEvent(new Event("focus"));
    });
    await flush();
    await act(async () => { window.dispatchEvent(new Event(TERMINAL_VIEWER_RECONNECTED_EVENT)); });
    await flush();
    expect(startCalls.length).toBeGreaterThanOrEqual(3);
    expect(startCalls[2].knownCut).toEqual({ epoch, revision: 1 });
    expect(heldWindowSamples.every((value) => value === true)).toBe(true);
    expect(backfillCalls).toEqual([]);

    // 4. Scroll-up fetches the next older pages one by one in strict descending order.
    await act(async () => { latest.loadOlder(false); });
    await flush();
    expect(backfillCalls).toEqual(["msg-u-1450"]);
    expect(latest.enrichedMessages[0].msg.id).toBe("msg-u-1400");

    await act(async () => { latest.loadOlder(false); });
    await flush();
    expect(backfillCalls).toEqual(["msg-u-1450", "msg-u-1400"]);
    expect(latest.enrichedMessages[0].msg.id).toBe("msg-u-1350");

    await act(async () => { latest.loadOlder(false); });
    await flush();
    expect(backfillCalls).toEqual(["msg-u-1450", "msg-u-1400", "msg-u-1350"]);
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

  it("38 old unresolved sends occupy one closed line, fresh own failure stays visible, and older pages never dump outcomes into the tail", async () => {
    setEventStreamId("fixture-stream");
    const repo = new MemoryChatSendRepository();
    __setChatSendRepositoryForTest(repo);
    __setListenForTest(async () => () => {});

    const tabId = "old-unresolved-38-tab";
    const currentSession = "claude-current";
    const currentNonce = "launch-today";
    const epoch = "c38";
    const today = BASE_MS;
    const yesterday = BASE_MS - DAY_MS;
    const tailRows = Array.from({ length: 12 }, (_, i) => turnPair("today", i, today + i * 5_000, 100)).flat();
    const yesterdayRows = Array.from({ length: 10 }, (_, i) => turnPair("yest", i, yesterday + i * 5_000, 0,
      i === 4 ? { id: "tx-old-owner-7" } : {})).flat();

    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") {
        return hostStartPage(args?.subscriptionId, hostPage(tailRows, {
          epoch,
          revision: 1,
          start: 100,
          end: 124,
          older: "available",
        })) as T;
      }
      if (command === "chat_backfill" || command === "chat_page") {
        return hostBackfillPage(hostPage(yesterdayRows, {
          epoch,
          revision: 1,
          start: 0,
          end: 100,
          older: "complete",
        })) as T;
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
    // Legacy owner receipts lack original binding metadata; their outcomes stay reachable in this tab's disclosure.
    for (let i = 0; i < 8; i++) {
      const isYesterdayCurrent = i === 7;
      const sentAtMs = isYesterdayCurrent ? yesterday + 4 * 5_000 + 2_500 : today - (12 - i) * DAY_MS;
      const id = `old-owner-${i}`;
      addChatSend(tabId, {
        id,
        correlationId: id,
        content: `old owner message ${i}`,
        sentAtMs,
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
    // A historical delivered receipt must never reappear below the host list after reload.
    addChatSend(tabId, {
      id: "old-delivered-hist",
      correlationId: "old-delivered-hist",
      content: "already delivered yesterday",
      sentAtMs: yesterday,
    });
    await observeDeliveryStatus({
      tab_id: tabId,
      send_id: "tx-old-delivered-hist",
      correlationId: "old-delivered-hist",
      state: "delivered",
      error: null,
      ledger_id: "old-ledger",
      sequence: 150,
      retained_from: 1,
    });
    // Also a send that failed seconds before reload / cache eviction (client clock 10 min behind, no boundary row or offset).
    addChatSend(tabId, {
      id: "failed-before-reload-skewed",
      correlationId: "failed-before-reload-skewed",
      content: "failed right before reload",
      sentAtMs: today - 10 * 60 * 1000,
      echoBoundary: { sourceSessionId: currentSession, sessionBindingNonce: currentNonce, lastRowId: null },
    });
    failChatSendRequest(tabId, "failed-before-reload-skewed", new Error("pty_unavailable"));
    // Persist receipts and evict/reload the tab cache (clears ownedLocally, sets restored: true).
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
      }), latest.unresolvedHistory?.length ? createElement(UndeliveredHistory,
        { sends: latest.unresolvedHistory, context: rowContext, key: "unresolved" }) : null);
    }

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => { root!.render(createElement(Harness)); });
    await flush();

    const expectedUndeliveredIds = [
      ...Array.from({ length: 30 }, (_, i) => `tx-old-agent-${i}`),
      ...Array.from({ length: 8 }, (_, i) => (i % 2 === 0 ? `old-owner-${i}` : `tx-old-owner-${i}`)),
      "failed-before-reload-skewed",
      "fresh-failed-now",
    ];
    const shownIds = latest.enrichedMessages.map(({ msg }) => msg.id);
    // Historical outcomes have one closed home; only this window's fresh failure is a normal tail bubble.
    expect(shownIds.slice(0, tailRows.length)).toEqual(tailRows.map((r) => r.id));
    expect(new Set(shownIds).size).toBe(shownIds.length);
    expect(shownIds.slice(tailRows.length)).toEqual(["fresh-failed-now"]);
    expect(new Set(latest.unresolvedHistory?.map(send => send.status?.send_id ?? send.id)))
      .toEqual(new Set(expectedUndeliveredIds.filter(id => id !== "fresh-failed-now")));
    expect(shownIds).not.toContain("old-delivered-hist");
    expect(shownIds).not.toContain("tx-old-delivered-hist");
    expect(canRetryChatSend(readChatSends(tabId).find((item) => item.id === "failed-before-reload-skewed")!)).toBe(true);
    expect(host.querySelectorAll('[data-testid="chat-unresolved-sends"]')).toHaveLength(1);
    const disclosure = host.querySelector<HTMLElement>('[data-testid="chat-unresolved-sends"] summary')!;
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector('[data-message-id="old-owner-0"]')).toBeNull();
    expect(host.textContent).not.toContain("Earlier messages needing attention");

    // Delivery state of all 38 old undelivered sends is untouched (never falsely confirmed).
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

    await act(async () => disclosure.click());
    for (let index = 0; index < 8; index++) {
      const id = index % 2 === 0 ? `old-owner-${index}` : `tx-old-owner-${index}`;
      expect(host.querySelector(`[data-source-message-id="${id}"]`)).not.toBeNull();
    }
    const oldFailure = host.querySelector('[data-source-message-id="old-owner-0"]')!;
    await openDeliveryActions(oldFailure);
    const oldRetry = [...document.querySelectorAll('[role="menu"][aria-label="Message actions"] button')].find(button => button.textContent === "Retry");
    expect(oldRetry).toBeDefined();
    await act(async () => (oldRetry as HTMLElement).click());
    expect(retriedIds).toEqual(["fresh-failed-now", "old-owner-0"]);
    await act(async () => disclosure.click());

    // Dismissing an undelivered receipt hides it immediately and permanently across older-page loads.
    const dismissedTarget = allSends.find((item) => item.id === "old-owner-0")!;
    await act(async () => {
      observeChatSendDismissal(tabId, { send_id: dismissedTarget.id, send: dismissedTarget });
    });
    expect(latest.enrichedMessages.map(({ msg }) => msg.id)).not.toContain("old-owner-0");
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");

    // Loading yesterday's page prepends yesterdayRows in exact host order before tailRows; remaining undelivered stay once below the list.
    await act(async () => { latest.loadOlder(false); });
    await flush();
    const afterIds = latest.enrichedMessages.map(({ msg }) => msg.id);
    const hostRowIds = [...yesterdayRows.map((r) => r.id), ...tailRows.map((r) => r.id)];
    expect(afterIds.slice(0, hostRowIds.length)).toEqual(hostRowIds);
    expect(new Set(afterIds).size).toBe(afterIds.length);
    expect(afterIds.slice(hostRowIds.length)).toEqual(["fresh-failed-now"]);
    expect(new Set(latest.unresolvedHistory?.map(send => send.status?.send_id ?? send.id))).toEqual(
      new Set(expectedUndeliveredIds.filter(id => !["old-owner-0", "tx-old-owner-7", "fresh-failed-now"].includes(id))));
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    expect(afterIds).not.toContain("old-owner-0");
    expect(afterIds).not.toContain("tx-old-delivered-hist");
    expect(canEditChatSend(readChatSends(tabId).find((item) => item.id === "old-owner-7")!)).toBe(true);
  });

  it("failed snapshot with 38 old unresolved sends shows the error state and hides all 38 old sends while keeping a just-sent message visible", async () => {
    setEventStreamId("fixture-stream");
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
    await flush();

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

  it("3 really queued sends + 38 old unresolved sends: only the 3 queued are counted on Stop, while undelivered records stay once below the list (running, stopped, compacting, after reload) and delivered never reappear", async () => {
    setEventStreamId("fixture-stream");
    const repo = new MemoryChatSendRepository();
    __setChatSendRepositoryForTest(repo);
    __setListenForTest(async () => () => {});

    const tabId = "queued-3-plus-38-tab";
    const session = "claude-queued-3";
    const nonce = "launch-q3";
    const epoch = "q3";
    const today = BASE_MS;
    const tailRows = Array.from({ length: 8 }, (_, i) => turnPair("live", i, today + i * 5_000, 100)).flat();
    const compactingTailRows: HostTranscriptRow[] = [
      ...tailRows,
      hostRow("cmp-boundary-live", 116, "Context compacted", {
        type: "system",
        systemSubtype: "compact_boundary",
        timelineMarker: { kind: "context_compaction" },
        sourceSessionId: session,
        timestamp: new Date(today + 9 * 5_000).toISOString(),
      }),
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
        const rows = useCompactedRows ? compactingTailRows : tailRows;
        return hostStartPage(args?.subscriptionId, hostPage(rows, {
          epoch,
          revision: 1,
          start: 100,
          end: 100 + rows.length,
          older: "available",
        })) as T;
      }
      if (command === "chat_send_status") return queuedStatuses as T;
      if (command === "chat_send_dismissals") return [] as T;
      return {} as T;
    });

    // Seed 38 old unresolved sends + 1 historical delivered receipt + 3 really queued sends, persist, and reload.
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
      });
      if (i % 2 === 0) failChatSendRequest(tabId, id, new Error("launch_ended_before_write"));
      else {
        await observeDeliveryStatus({
          tab_id: tabId, send_id: `tx-q38-owner-${i}`, correlationId: id,
          state: "submit_unconfirmed", error: null, ledger_id: "old-ledger", sequence: 60 + i, retained_from: 1,
        });
      }
    }
    addChatSend(tabId, { id: "q38-delivered", correlationId: "q38-delivered", content: "old delivered", sentAtMs: today - 2 * DAY_MS });
    await observeDeliveryStatus({
      tab_id: tabId, send_id: "tx-q38-delivered", correlationId: "q38-delivered",
      state: "delivered", error: null, ledger_id: "old-ledger", sequence: 90, retained_from: 1,
    });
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

    const expectedTailIds = [
      ...Array.from({ length: 30 }, (_, i) => `tx-q38-agent-${i}`),
      ...Array.from({ length: 8 }, (_, i) => (i % 2 === 0 ? `q38-owner-${i}` : `tx-q38-owner-${i}`)),
      "tx-held-0",
      "tx-held-1",
      "tx-held-2",
    ];
    const expectHostThenTailOnce = (hostRows: readonly HostTranscriptRow[]) => {
      const ids = latest.enrichedMessages.map(({ msg }) => msg.id);
      expect(ids.slice(0, hostRows.length)).toEqual(hostRows.map((r) => r.id));
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.slice(hostRows.length)).toEqual(["tx-held-0", "tx-held-1", "tx-held-2"]);
      expect(new Set(latest.unresolvedHistory?.map(send => send.status?.send_id ?? send.id)))
        .toEqual(new Set(expectedTailIds.filter(id => !id.startsWith("tx-held-"))));
      expect(ids.slice(-3)).toEqual(["tx-held-0", "tx-held-1", "tx-held-2"]);
      expect(ids).not.toContain("q38-delivered");
      expect(ids).not.toContain("tx-q38-delivered");
    };

    let latest!: ReturnType<typeof useChatSession>;
    function Harness({ queueSendsBehindTurn }: { queueSendsBehindTurn: boolean }) {
      latest = useChatSession({ tabId, agentSessionId: session, sessionBindingNonce: nonce, active: true, queueSendsBehindTurn });
      return createElement("div", null, latest.enrichedMessages.length);
    }

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    // 1. Running chat after reload: host rows first, undelivered once below, 3 queued at the tail.
    await act(async () => { root!.render(createElement(Harness, { queueSendsBehindTurn: true })); });
    await flush();
    expectHostThenTailOnce(tailRows);

    // 2. Stopped/idle chat after reload: same exact host rows + undelivered once + 3 queued at the tail.
    await act(async () => { root!.render(createElement(Harness, { queueSendsBehindTurn: false })); });
    await flush();
    expectHostThenTailOnce(tailRows);

    // 3. Compacting chat after reload: compaction boundary stays in host rows, undelivered once below, 3 queued at the tail.
    useCompactedRows = true;
    clearHostChatPictures();
    await act(async () => { root!.unmount(); });
    root = createRoot(host);
    await act(async () => { root!.render(createElement(Harness, { queueSendsBehindTurn: true })); });
    await flush();
    expectHostThenTailOnce(compactingTailRows);
  });
});
