import { act, useMemo, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HOST_LOADED_ROW_LIMIT,
  HOST_MAX_LOADED_ROWS,
  reduceToolEvents,
  type NormalizedChatMessage,
} from "@codeterm/chat-core";
import { resolveHostFocusRange } from "./chatHostFocus";
import { topRowVersion } from "./chatPagingModel";
import type { MountedEnrichRange } from "./chatViewportEnrichment";
import { ChatHistoryTopSentinel, isAutoFillLoadSource } from "./ChatHistoryTopSentinel";
import { HoldWhileHidden } from "./HoldWhileHidden";
import { MountedHostSource } from "./mountedHostSource.testSupport";
import { useChatSession } from "./useChatSession";
import { useMountedChatWindow } from "./useMountedChatWindow";
import { useChatScroll } from "./useChatScroll";
import { clearPersistedChatScrollState, setChatScrollGestureHold } from "./chatViewport";
import { addChatSend, forgetChatSendsInMemory } from "./chatSendStore";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type FixtureRow = NormalizedChatMessage & { seq: number };

function makeToolRunRows(from: number, count: number, seqStart: number, toolName = "Read"): FixtureRow[] {
  const out: FixtureRow[] = [];
  let seq = seqStart;
  for (let i = from; i < from + count; i++) {
    out.push({
      id: `call-${i}`,
      seq: seq++,
      type: "tool_call",
      content: "",
      toolId: `t-${i}`,
      toolName,
      toolKind: "read",
      toolSummary: `read ${i}`,
      toolStatus: "completed",
    });
    out.push({
      id: `res-${i}`,
      seq: seq++,
      type: "tool_result",
      content: "",
      toolId: `t-${i}`,
      toolKind: "read",
      toolDetail: "ok",
    });
  }
  return out;
}

describe("resolveHostFocusRange", () => {
  it("keeps a wide mounted span >= 300 source rows whole and resolves an optimistic tail send to the nearest loaded source row", () => {
    const runA = makeToolRunRows(0, 105, 0);
    const mid: FixtureRow = { id: "mid-1", seq: 210, type: "assistant", content: "between runs" };
    const runB = makeToolRunRows(105, 105, 211);
    const tail: FixtureRow = { id: "tail-1", seq: 421, type: "assistant", content: "final reply" };
    const hostRows: FixtureRow[] = [...runA, mid, ...runB, tail];
    const index = new Map(hostRows.map((r, i) => [r.id, i]));
    const queued: NormalizedChatMessage = { id: "opt-queued", type: "user", content: "queued follow-up" };
    const items = reduceToolEvents([...hostRows.map((r) => ({ ...r, sourceMessageId: r.id })), queued], undefined, true);
    const entries = items.map((item) => ({
      msg: item.kind === "message" ? item.message : item.event.message,
      item,
    }));

    const resolved = resolveHostFocusRange({
      entries,
      rows: hostRows,
      index,
      startKey: "call-0",
      endKey: "opt-queued",
      atTail: true,
    });
    expect(resolved).not.toBeNull();
    expect(resolved!.first).toBe("call-0");
    expect(resolved!.last).toBe("tail-1");
    expect(index.get(resolved!.last)! - index.get(resolved!.first)!).toBeGreaterThanOrEqual(420);
  });

  it("protects a 105-call folded run at the top edge via visible-row margin even when > 240 source rows above the mounted slice", () => {
    const topRun = makeToolRunRows(0, 105, 0);
    const secondRun = makeToolRunRows(105, 105, 210);
    const plain: FixtureRow[] = Array.from({ length: 40 }, (_, i) => ({
      id: `m-${i}`,
      seq: 420 + i,
      type: "assistant",
      content: `msg ${i}`,
    }));
    const hostRows: FixtureRow[] = [...topRun, ...secondRun, ...plain];
    const index = new Map(hostRows.map((r, i) => [r.id, i]));
    const items = reduceToolEvents(hostRows.map((r) => ({ ...r, sourceMessageId: r.id })), undefined, true);
    const entries = items.map((item) => ({
      msg: item.kind === "message" ? item.message : item.event.message,
      item,
    }));

    const resolved = resolveHostFocusRange({
      entries,
      rows: hostRows,
      index,
      startKey: "m-20",
      endKey: "m-39",
      atTail: true,
    });
    expect(resolved).not.toBeNull();
    expect(resolved!.first).toBe("m-20");
    expect(resolved!.last).toBe("m-39");
    expect(resolved!.keepFirst).toBe("call-0");
  });
});

describe("first upward scroll and 105-call edge paging integration", () => {
  const TAB = "focus-paging-tab";
  const VIEWPORT = 500;
  let host: HTMLElement;
  let root: Root;
  let source: MountedHostSource;
  let frames: Map<number, FrameRequestCallback>;

  function extent(element: HTMLElement): number {
    if (element.dataset.height) return Number(element.dataset.height);
    if (element.style.height) return Number.parseFloat(element.style.height) || 0;
    return Math.max(
      Number.parseFloat(element.style.minHeight) || 0,
      Array.from(element.children).reduce((sum, child) => sum + extent(child as HTMLElement), 0),
    );
  }

  function offset(element: HTMLElement): number {
    const parent = element.parentElement;
    if (!parent || parent.dataset.testid === "scroller") return 0;
    let top = offset(parent);
    for (const sibling of Array.from(parent.children)) {
      if (sibling === element) break;
      top += extent(sibling as HTMLElement);
    }
    return top + (Number.parseFloat(element.style.transform.slice(11)) || 0);
  }

  beforeEach(() => {
    forgetChatSendsInMemory();
    clearPersistedChatScrollState(TAB);
    clearPersistedChatScrollState(JSON.stringify([TAB, "mounted-host-visit"]));
    frames = new Map();
    let nextFrame = 0;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      frames.set(++nextFrame, cb);
      return nextFrame;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      frames.delete(id);
    });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    source = new MountedHostSource(TAB);
    source.install();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    source.close();
    host.remove();
    vi.restoreAllMocks();
    forgetChatSendsInMemory();
    clearPersistedChatScrollState(TAB);
    clearPersistedChatScrollState(JSON.stringify([TAB, "mounted-host-visit"]));
  });

  it("does zero page loads and keeps the same row in view on the first small scroll up from 780 loaded rows with a queued message at the end", async () => {
    const total = HOST_LOADED_ROW_LIMIT + 220;
    const all: NormalizedChatMessage[] = Array.from({ length: total }, (_, i) => ({
      id: `m-${i}`,
      type: "assistant",
      content: `message ${i}`,
    }));
    source.seed(all, 0, total);
    let olderLoads = 0;
    source.older = async (before) => {
      olderLoads += 1;
      const end = Math.max(0, Math.round(before));
      const start = Math.max(0, end - 200);
      return source.history(all.slice(start, end), start, end);
    };
    addChatSend(TAB, {
      id: "opt-queued",
      correlationId: "opt-queued",
      content: "queued user message",
      sentAtMs: 1_700_000_000_000,
    });

    const followTail = { current: true };
    let view!: ReturnType<typeof useChatSession>;
    let mountApi!: ReturnType<typeof useMountedChatWindow>;

    function Harness() {
      const scrollRef = useRef<HTMLDivElement | null>(null);
      const userScrollingRef = useRef(false);
      const mountedRangeKeysRef = useRef<MountedEnrichRange | null>(null);
      view = useChatSession({
        tabId: TAB,
        agentSessionId: "sess-1",
        sessionBindingNonce: "nonce-1",
        followTailRef: followTail,
        mountedRangeKeysRef,
      });
      const prependVersion = useMemo(() => topRowVersion(view.enrichedMessages[0]?.item), [view.enrichedMessages[0]?.item]);
      mountApi = useMountedChatWindow({
        rows: view.enrichedMessages,
        scrollRef,
        active: true,
        followTailRef: followTail,
        sessionKey: view.displaySessionKey,
        prependVersion,
        userScrollingRef,
        mountedRangeKeysRef,
      });
      const contentVersion = useMemo(
        () => ({ rows: view.enrichedMessages, start: mountApi.range.start, end: mountApi.range.end, revision: mountApi.revision }),
        [view.enrichedMessages, mountApi.range.start, mountApi.range.end, mountApi.revision],
      );
      const scrollApi = useChatScroll({
        scrollRef,
        contentRef: mountApi.contentRef,
        sessionKey: view.displaySessionKey,
        active: true,
        loading: false,
        messageCount: view.enrichedMessages.length,
        contentVersion,
        prependVersion,
        followTailRef: followTail,
        userScrollingRef,
        onViewportChange: mountApi.syncViewport,
        reconcileDetachedLayout: mountApi.reconcileDetachedLayout,
        applyViewportIntent: mountApi.applyViewportIntent,
        readMountedAnchor: mountApi.readContentAnchor,
        finishLayoutGesture: mountApi.finishLayoutGesture,
        onModeChange: (mode) => view.setHistoryReading(mode === "detached"),
        newerCount: view.hasNewerMessages ? 1 : 0,
        onNewerEdge: view.revealNewer,
      });
      return (
        <div
          data-testid="scroller"
          tabIndex={-1}
          ref={(element) => {
            scrollRef.current = element;
            if (!element || Object.prototype.hasOwnProperty.call(element, "scrollHeight")) return;
            let top = 0;
            const max = () => Math.max(0, extent(element) - VIEWPORT);
            Object.defineProperties(element, {
              clientHeight: { configurable: true, get: () => VIEWPORT },
              scrollHeight: { configurable: true, get: () => extent(element) },
              scrollTop: {
                configurable: true,
                get: () => Math.min(top, max()),
                set: (value: number) => { top = Math.max(0, Math.min(value, max())); },
              },
            });
          }}
          onScroll={scrollApi.handleScroll}
        >
          <div ref={mountApi.extentGuardRef}>
            <div ref={mountApi.contentRef}>
              <ChatHistoryTopSentinel
                scrollRef={scrollRef}
                active
                railsVisible
                hasMore={view.hasHiddenOlder || view.canBackfillOlder}
                loading={view.backfillLoading}
                stalled={false}
                resting={view.olderResting}
                followTailRef={followTail}
                userScrollingRef={userScrollingRef}
                gestureOwned={scrollApi.gestureOwned}
                onReadUp={view.resumeOlder}
                onLoadOlder={(src) => view.loadOlder(isAutoFillLoadSource(src, followTail.current)) !== false}
                olderMessageLabel="Load previous"
                sessionKey={TAB}
                createObserver={() => ({ observe() {}, disconnect() {} })}
              />
              <div ref={mountApi.topSpacerRef} />
              <div ref={mountApi.rowsRef}>
                <HoldWhileHidden visible>
                  {view.enrichedMessages.slice(mountApi.range.start, mountApi.range.end).map(({ msg }, i) => (
                    <div key={msg.id} data-chat-window-row={msg.id} data-height={100}>
                      <div
                        data-message-id={msg.id}
                        data-source-message-id={msg.sourceMessageId ?? msg.id}
                        data-source-message-ordinal={mountApi.identities[mountApi.range.start + i].ordinal}
                      >
                        {msg.id}
                      </div>
                    </div>
                  ))}
                </HoldWhileHidden>
              </div>
              <div ref={mountApi.bottomSpacerRef} />
            </div>
          </div>
        </div>
      );
    }

    const scroller = () => host.querySelector<HTMLDivElement>('[data-testid="scroller"]')!;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const s = scroller();
      const top = !s || this === s ? 0 : offset(this) - s.scrollTop;
      return { top, bottom: top + extent(this), height: extent(this), left: 0, right: 800, width: 800, x: 0, y: top, toJSON: () => ({}) };
    });

    await act(async () => { root.render(<Harness />); });
    expect(view.committedRows.length).toBe(HOST_LOADED_ROW_LIMIT);
    expect(view.allMessages[view.allMessages.length - 1]?.id).toBe("opt-queued");
    expect(olderLoads).toBe(0);

    const beforeTop = scroller().scrollTop;
    expect(beforeTop).toBeGreaterThan(10_000);
    const tailRowId = `m-${total - 1}`;
    const tailRowBefore = host.querySelector<HTMLElement>(`[data-chat-window-row="${tailRowId}"]`);
    expect(tailRowBefore).not.toBeNull();
    const beforeTailRowTop = tailRowBefore!.getBoundingClientRect().top;

    await act(async () => {
      scroller().dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -120 }));
      scroller().scrollTop = beforeTop - 120;
      scroller().dispatchEvent(new Event("scroll", { bubbles: true }));
      const cbs = Array.from(frames.values());
      frames.clear();
      cbs.forEach((cb) => cb(0));
      scroller().dispatchEvent(new Event("scrollend"));
    });

    expect(olderLoads).toBe(0);
    expect(followTail.current).toBe(false);
    expect(view.hasNewerMessages).toBe(false);
    const tailRowAfter = host.querySelector<HTMLElement>(`[data-chat-window-row="${tailRowId}"]`);
    expect(tailRowAfter).not.toBeNull();
    // Newly mounted 100px rows above fold their -40px estimate correction into scrollTop on scrollend,
    // so the visible row itself (not raw scrollTop) moves by the exact 120px wheel step.
    expect(Math.abs(tailRowAfter!.getBoundingClientRect().top - (beforeTailRowTop + 120))).toBeLessThanOrEqual(2);
  });

  it("keeps the shown row id when an older page extends a 105-call folded tool run at the top edge", async () => {
    const olderPart = makeToolRunRows(0, 50, 0);
    const loadedPart = makeToolRunRows(50, 55, 100);
    const tailMessages: FixtureRow[] = Array.from({ length: 40 }, (_, i) => ({
      id: `tail-${i}`,
      seq: 210 + i,
      type: "assistant",
      content: `reply ${i}`,
    }));
    const all: FixtureRow[] = [...olderPart, ...loadedPart, ...tailMessages];
    source.seed(all.slice(100), 100, all.length);
    source.older = async () => source.history(olderPart, 0, 100);

    const followTail = { current: false };
    let view!: ReturnType<typeof useChatSession>;
    let sentinelDeliver: ((intersecting: boolean) => void) | null = null;

    function EdgeHarness() {
      const scrollRef = useRef<HTMLDivElement | null>(null);
      const mountedRangeKeysRef = useRef<MountedEnrichRange | null>(null);
      view = useChatSession({
        tabId: TAB,
        agentSessionId: "sess-edge",
        sessionBindingNonce: "nonce-edge",
        followTailRef: followTail,
        mountedRangeKeysRef,
      });
      mountedRangeKeysRef.current = {
        key: view.displaySessionKey,
        startKey: view.enrichedMessages[0]?.msg.sourceMessageId ?? view.enrichedMessages[0]?.msg.id ?? null,
        endKey: view.enrichedMessages[view.enrichedMessages.length - 1]?.msg.sourceMessageId ?? null,
        atTail: true,
      };
      return (
        <div ref={scrollRef}>
          <ChatHistoryTopSentinel
            scrollRef={scrollRef}
            active
            railsVisible
            hasMore={view.canBackfillOlder}
            loading={view.backfillLoading}
            stalled={false}
            followTailRef={followTail}
            olderMessageLabel="Load previous"
            sessionKey={TAB}
            onLoadOlder={(src) => view.loadOlder(isAutoFillLoadSource(src, followTail.current)) !== false}
            createObserver={(cb) => {
              sentinelDeliver = cb;
              return { observe() {}, disconnect() { if (sentinelDeliver === cb) sentinelDeliver = null; } };
            }}
          />
        </div>
      );
    }

    await act(async () => { root.render(<EdgeHarness />); });
    expect(view.enrichedMessages[0]?.msg.id).toBe("call-50");
    expect(view.enrichedMessages[0]?.item?.kind === "tool" && view.enrichedMessages[0].item.event.toolRun?.members.length).toBe(55);

    await act(async () => { sentinelDeliver?.(true); });
    expect(view.enrichedMessages[0]?.msg.id).toBe("call-50");
    expect(view.enrichedMessages[0]?.item?.kind === "tool" && view.enrichedMessages[0].item.event.toolRun?.members.length).toBe(105);
    expect(view.committedRows[0]?.id).toBe("call-0");
    expect(view.committedRows[view.committedRows.length - 1]?.id).toBe("tail-39");
  });

  it("opening fill passes the 780 source-row guard without discarding loaded pages and rests cleanly at HOST_MAX_LOADED_ROWS", async () => {
    const groups: FixtureRow[] = [];
    for (let g = 0; g < 12; g++) {
      groups.push(...makeToolRunRows(g * 100, 100, g * 200, g % 2 === 0 ? "Read" : "Grep"));
    }
    // 2400 source rows = 12 folded 32px visible rows. Start with the tail 780 source rows (~4 visible rows = 128px < 3 * 500px).
    source.seed(groups.slice(groups.length - HOST_LOADED_ROW_LIMIT), groups.length - HOST_LOADED_ROW_LIMIT, groups.length);
    let olderLoads = 0;
    source.older = async (before) => {
      olderLoads += 1;
      const end = Math.max(0, Math.round(before));
      const start = Math.max(0, end - 200);
      return source.history(groups.slice(start, end), start, end);
    };

    const followTail = { current: true };
    let view!: ReturnType<typeof useChatSession>;
    let mountApi!: ReturnType<typeof useMountedChatWindow>;

    function OpeningFillHarness() {
      const scrollRef = useRef<HTMLDivElement | null>(null);
      const userScrollingRef = useRef(false);
      const mountedRangeKeysRef = useRef<MountedEnrichRange | null>(null);
      view = useChatSession({
        tabId: TAB,
        agentSessionId: "sess-fill",
        sessionBindingNonce: "nonce-fill",
        followTailRef: followTail,
        mountedRangeKeysRef,
      });
      const prependVersion = useMemo(() => topRowVersion(view.enrichedMessages[0]?.item), [view.enrichedMessages[0]?.item]);
      mountApi = useMountedChatWindow({
        rows: view.enrichedMessages,
        scrollRef,
        active: true,
        followTailRef: followTail,
        sessionKey: view.displaySessionKey,
        prependVersion,
        userScrollingRef,
        mountedRangeKeysRef,
      });
      const attachScroller = useMemo(() => (element: HTMLDivElement | null) => {
        scrollRef.current = element;
        if (!element || Object.prototype.hasOwnProperty.call(element, "scrollHeight")) return;
        let top = 0;
        const max = () => Math.max(0, extent(element) - VIEWPORT);
        Object.defineProperties(element, {
          clientHeight: { configurable: true, get: () => VIEWPORT },
          scrollHeight: { configurable: true, get: () => extent(element) },
          scrollTop: {
            configurable: true,
            get: () => Math.min(top, max()),
            set: (value: number) => { top = Math.max(0, Math.min(value, max())); },
          },
        });
      }, []);
      return (
        <div data-testid="scroller" ref={attachScroller}>
          <div ref={mountApi.extentGuardRef}>
            <div ref={mountApi.contentRef}>
              <ChatHistoryTopSentinel
                scrollRef={scrollRef}
                active
                railsVisible
                hasMore={view.hasHiddenOlder || view.canBackfillOlder}
                loading={view.backfillLoading}
                fillExhausted={view.initialFillExhausted}
                stalled={false}
                resting={view.olderResting}
                followTailRef={followTail}
                userScrollingRef={userScrollingRef}
                onReadUp={view.resumeOlder}
                onLoadOlder={(src) => view.loadOlder(isAutoFillLoadSource(src, followTail.current)) !== false}
                olderMessageLabel="Load previous"
                sessionKey={TAB}
                createObserver={() => ({ observe() {}, disconnect() {} })}
              />
              <div ref={mountApi.topSpacerRef} />
              <div ref={mountApi.rowsRef}>
                <HoldWhileHidden visible>
                  {view.enrichedMessages.slice(mountApi.range.start, mountApi.range.end).map(({ msg }, i) => (
                    <div key={msg.id} data-chat-window-row={msg.id} data-height={32}>
                      <div
                        data-message-id={msg.id}
                        data-source-message-id={msg.sourceMessageId ?? msg.id}
                        data-source-message-ordinal={mountApi.identities[mountApi.range.start + i].ordinal}
                      >
                        {msg.id}
                      </div>
                    </div>
                  ))}
                </HoldWhileHidden>
              </div>
              <div ref={mountApi.bottomSpacerRef} />
            </div>
          </div>
        </div>
      );
    }

    const scroller = () => host.querySelector<HTMLDivElement>('[data-testid="scroller"]')!;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const s = scroller();
      const top = !s || this === s ? 0 : offset(this) - s.scrollTop;
      return { top, bottom: top + extent(this), height: extent(this), left: 0, right: 800, width: 800, x: 0, y: top, toJSON: () => ({}) };
    });

    await act(async () => { root.render(<OpeningFillHarness />); });
    for (let tick = 0; tick < 20; tick++) {
      await act(async () => { await Promise.resolve(); });
    }

    expect(olderLoads).toBe(7);
    expect(view.committedRows.length).toBe(HOST_MAX_LOADED_ROWS);
    expect(view.committedRows[view.committedRows.length - 1]?.id).toBe("res-1199");
    expect(view.hasNewerMessages).toBe(false);
    expect(view.olderResting).toBe(true);
    expect(view.initialFillExhausted).toBe(true);
    // Settled at the ceiling: extra ticks do not trigger endless loads.
    for (let tick = 0; tick < 4; tick++) {
      await act(async () => { await Promise.resolve(); });
    }
    expect(olderLoads).toBe(7);
  });

  it("keeps the streamed answer loaded and mounted across 541 + 133 + 100 + 100 older loads and live appends when only the answer and a queued row are mounted", async () => {
    const totalHistory = 900;
    const all: FixtureRow[] = Array.from({ length: totalHistory }, (_, i) => ({
      id: `m-${i}`,
      seq: i,
      type: i === totalHistory - 1 ? "assistant" : i % 2 === 0 ? "user" : "assistant",
      content: `row ${i}`,
    }));
    const answerId = `m-${totalHistory - 1}`;
    // 541 initial loaded source rows (indices 359..899), plus an unsent queued user message at the tail.
    const initialStart = totalHistory - 541;
    source.seed(all.slice(initialStart), initialStart, totalHistory);
    // 541 + 133 = 674, + 100 = 774, + 100 = 874 (crosses HOST_LOADED_ROW_LIMIT = 780).
    const pageSizes = [133, 100, 100];
    let pageCursor = initialStart;
    source.older = async () => {
      const size = pageSizes.shift() ?? 0;
      const end = pageCursor;
      const start = Math.max(0, end - size);
      pageCursor = start;
      return source.history(all.slice(start, end), start, end);
    };
    addChatSend(TAB, {
      id: "opt-queued",
      correlationId: "opt-queued",
      content: "queued while streaming",
      sentAtMs: 1_700_000_000_000,
    });

    const followTail = { current: false };
    let view!: ReturnType<typeof useChatSession>;
    const published: Array<{ loaded: number; hasAnswerCommitted: boolean; hasAnswerEnriched: boolean; hasQueued: boolean }> = [];

    function OwnerJumpHarness() {
      const mountedRangeKeysRef = useRef<MountedEnrichRange | null>(null);
      view = useChatSession({
        tabId: TAB,
        agentSessionId: "sess-owner-jump",
        sessionBindingNonce: "nonce-owner-jump",
        followTailRef: followTail,
        mountedRangeKeysRef,
      });
      // Only the last streamed answer and the unsent queued row are mounted on screen.
      mountedRangeKeysRef.current = {
        key: view.displaySessionKey,
        startKey: answerId,
        endKey: "opt-queued",
        atTail: true,
      };
      if (view.committedRows.length > 0) {
        published.push({
          loaded: view.committedRows.length,
          hasAnswerCommitted: view.committedRows.some((row) => row.id === answerId),
          hasAnswerEnriched: view.enrichedMessages.some(({ msg }) => msg.id === answerId),
          hasQueued: view.enrichedMessages.some(({ msg }) => msg.id === "opt-queued"),
        });
      }
      return null;
    }

    const settle = async () => {
      for (let t = 0; t < 4; t++) {
        const cbs = Array.from(frames.values());
        frames.clear();
        cbs.forEach((cb) => cb(0));
        await Promise.resolve();
      }
    };

    await act(async () => { root.render(<OwnerJumpHarness />); });
    expect(view.committedRows.length).toBe(541);

    // Streaming append before page 1.
    await act(async () => {
      source.upsert([{ id: answerId, seq: totalHistory - 1, type: "assistant", content: "streaming chunk 1" }]);
      await settle();
    });

    // Older page 1: +133 rows (541 -> 674).
    await act(async () => {
      expect(view.loadOlder(false)).toBe(true);
      await settle();
    });
    expect(view.committedRows.length).toBe(674);

    // In-place streaming appends on the mounted answer between page 1 and page 2.
    for (let step = 0; step < 3; step++) {
      await act(async () => {
        source.upsert([{ id: answerId, seq: totalHistory - 1, type: "assistant", content: `streaming chunk ${step + 2}` }]);
        await settle();
      });
    }

    // Older page 2: +100 rows (674 -> 774).
    await act(async () => {
      expect(view.loadOlder(false)).toBe(true);
      await settle();
    });
    expect(view.committedRows.length).toBe(774);

    // Streaming append between page 2 and page 3, then page 3: +100 rows (774 -> 874 > HOST_LOADED_ROW_LIMIT).
    // Previously crossing 780 dropped the tail (674 -> 374) and removed the answer on screen.
    await act(async () => {
      source.upsert([{ id: answerId, seq: totalHistory - 1, type: "assistant", content: "streaming chunk 5" }]);
      await settle();
    });
    await act(async () => {
      expect(view.loadOlder(false)).toBe(true);
      await settle();
    });

    // Final streaming append after crossing the limit.
    await act(async () => {
      source.upsert([{ id: answerId, seq: totalHistory - 1, type: "assistant", content: "streaming final" }]);
      await settle();
    });

    expect(published.length).toBeGreaterThan(0);
    for (const [index, snap] of published.entries()) {
      expect(snap.hasAnswerCommitted, `state #${index} (loaded=${snap.loaded}) dropped ${answerId}`).toBe(true);
      expect(snap.hasAnswerEnriched, `state #${index} unmounted ${answerId}`).toBe(true);
      expect(snap.hasQueued, `state #${index} lost queued row`).toBe(true);
    }
    expect(view.committedRows.length).toBe(874);
    expect(view.committedRows[view.committedRows.length - 1]?.content).toBe("streaming final");
    expect(view.hasNewerMessages).toBe(false);
  });

  it("continuous 120-notch upward gesture from a freshly opened 3000-row mixed chat travels >= 97% with no wall, no blank frame, and at most one fold per page", async () => {
    const LONG_VIEWPORT = 800;
    const all: FixtureRow[] = [];
    const proseHeights = new Map<string, number>();
    let seq = 0;
    let callIdx = 0;
    // Build 3000 source rows of mixed folded tool runs (16 source rows -> 1 32px row) and mixed prose (40..280px).
    while (all.length < 3000) {
      if (all.length + 16 <= 3000) {
        const toolName = (callIdx / 8) % 2 === 0 ? "Read" : "Grep";
        all.push(...makeToolRunRows(callIdx, 8, seq, toolName));
        callIdx += 8;
        seq += 16;
      }
      for (const h of [48, 110, 260]) {
        if (all.length >= 3000) break;
        const id = `prose-${seq}`;
        all.push({ id, seq, type: "assistant", content: `reply ${seq}` });
        proseHeights.set(id, h);
        seq += 1;
      }
    }
    // Freshly opened with only the tail 30 source rows (~1 screen).
    source.seed(all.slice(all.length - 30), all.length - 30, all.length);
    let olderLoads = 0;
    source.older = async (before) => {
      olderLoads += 1;
      const end = Math.max(0, Math.round(before));
      const start = Math.max(0, end - 200);
      return source.history(all.slice(start, end), start, end);
    };

    const followTail = { current: true };
    const userScrollingRef = { current: false };
    let view!: ReturnType<typeof useChatSession>;
    let mountApi!: ReturnType<typeof useMountedChatWindow>;
    let top = 0;
    let testStepping = false;
    let foldWrites = 0;
    const observers = new Set<(intersecting: boolean) => void>();

    function ContinuousHarness() {
      const scrollRef = useRef<HTMLDivElement | null>(null);
      const mountedRangeKeysRef = useRef<MountedEnrichRange | null>(null);
      view = useChatSession({
        tabId: TAB,
        agentSessionId: "sess-cont",
        sessionBindingNonce: "nonce-cont",
        followTailRef: followTail,
        mountedRangeKeysRef,
      });
      const prependVersion = useMemo(() => topRowVersion(view.enrichedMessages[0]?.item), [view.enrichedMessages[0]?.item]);
      mountApi = useMountedChatWindow({
        rows: view.enrichedMessages,
        scrollRef,
        active: true,
        followTailRef: followTail,
        sessionKey: view.displaySessionKey,
        prependVersion,
        userScrollingRef,
        mountedRangeKeysRef,
      });
      const scroll = useChatScroll({
        scrollRef,
        contentRef: mountApi.contentRef,
        sessionKey: view.displaySessionKey,
        active: true,
        loading: false,
        messageCount: view.enrichedMessages.length,
        contentVersion: `${view.enrichedMessages.length}:${mountApi.range.start}:${mountApi.range.end}:${mountApi.revision}`,
        prependVersion,
        followTailRef: followTail,
        userScrollingRef,
        reconcileDetachedLayout: mountApi.reconcileDetachedLayout,
        applyViewportIntent: mountApi.applyViewportIntent,
        readMountedAnchor: mountApi.readContentAnchor,
        finishLayoutGesture: mountApi.finishLayoutGesture,
      });
      const attachScroller = useMemo(() => (element: HTMLDivElement | null) => {
        scrollRef.current = element;
        if (!element || Object.prototype.hasOwnProperty.call(element, "scrollHeight")) return;
        const max = () => Math.max(0, extent(element) - LONG_VIEWPORT);
        Object.defineProperties(element, {
          onscrollend: { configurable: true, writable: true, value: null },
          clientHeight: { configurable: true, get: () => LONG_VIEWPORT },
          scrollHeight: { configurable: true, get: () => extent(element) },
          scrollTop: {
            configurable: true,
            get: () => Math.min(top, max()),
            set: (value: number) => {
              const clamped = Math.max(0, Math.min(value, max()));
              if (!testStepping && userScrollingRef.current && clamped !== top) foldWrites += 1;
              top = clamped;
            },
          },
        });
      }, []);
      return (
        <div data-testid="scroller" ref={attachScroller} onScroll={scroll.handleScroll}>
          <div ref={mountApi.extentGuardRef}>
            <div ref={mountApi.contentRef}>
              <ChatHistoryTopSentinel
                scrollRef={scrollRef}
                active
                railsVisible
                hasMore={view.hasHiddenOlder || view.canBackfillOlder}
                loading={view.backfillLoading}
                fillExhausted={view.initialFillExhausted}
                stalled={false}
                resting={view.olderResting}
                followTailRef={followTail}
                userScrollingRef={userScrollingRef}
                gestureOwned={scroll.gestureOwned}
                onReadUp={view.resumeOlder}
                onLoadOlder={(src) => view.loadOlder(isAutoFillLoadSource(src, followTail.current)) !== false}
                olderMessageLabel="Load previous"
                sessionKey={TAB}
                createObserver={(cb) => {
                  observers.add(cb);
                  return {
                    observe() {
                      const s = host.querySelector<HTMLDivElement>('[data-testid="scroller"]');
                      if (s) cb(s.scrollTop <= LONG_VIEWPORT * 2);
                    },
                    disconnect() { observers.delete(cb); },
                  };
                }}
              />
              <div ref={mountApi.topSpacerRef} />
              <div ref={mountApi.rowsRef}>
                <HoldWhileHidden visible>
                  {view.enrichedMessages.slice(mountApi.range.start, mountApi.range.end).map(({ msg }, i) => (
                    <div key={msg.id} data-chat-window-row={msg.id} data-height={proseHeights.get(msg.id) ?? 32}>
                      <div
                        data-message-id={msg.id}
                        data-source-message-id={msg.sourceMessageId ?? msg.id}
                        data-source-message-ordinal={mountApi.identities[mountApi.range.start + i].ordinal}
                      >
                        {msg.id}
                      </div>
                    </div>
                  ))}
                </HoldWhileHidden>
              </div>
              <div ref={mountApi.bottomSpacerRef} />
            </div>
          </div>
        </div>
      );
    }

    const scroller = () => host.querySelector<HTMLDivElement>('[data-testid="scroller"]')!;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const s = scroller();
      const rectTop = !s || this === s ? 0 : offset(this) - s.scrollTop;
      return { top: rectTop, bottom: rectTop + extent(this), height: extent(this), left: 0, right: 800, width: 800, x: 0, y: rectTop, toJSON: () => ({}) };
    });

    const flush = async () => {
      for (let i = 0; i < 4; i++) {
        await act(async () => {
          const cbs = Array.from(frames.values());
          frames.clear();
          cbs.forEach((cb) => cb(0));
          await Promise.resolve();
        });
      }
    };

    await act(async () => { root.render(<ContinuousHarness />); });
    await flush();
    const loadsAfterOpen = olderLoads;
    expect(scroller().scrollHeight).toBeGreaterThanOrEqual(LONG_VIEWPORT * 3);

    // 120 continuous upward wheel notches (100px each = 12,000px asked) without scrollend until the end.
    const NOTCHES = 120;
    const STEP = 100;
    let totalTraveled = 0;
    let maxFrameRatio = 0;
    let maxReversal = 0;
    let blankFrames = 0;

    await act(async () => {
      scroller().dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -STEP }));
    });
    for (let notch = 0; notch < NOTCHES; notch++) {
      const mountedBefore = Array.from(host.querySelectorAll<HTMLElement>("[data-chat-window-row]"));
      const anchor = mountedBefore.find((row) => {
        const r = row.getBoundingClientRect();
        return r.top >= 0 && r.top < LONG_VIEWPORT - STEP;
      }) ?? mountedBefore.find((row) => {
        const r = row.getBoundingClientRect();
        return r.bottom > 0 && r.top < LONG_VIEWPORT;
      });
      expect(anchor, `blank before notch ${notch}`).toBeTruthy();
      const anchorId = anchor!.dataset.chatWindowRow!;
      const beforeAnchorTop = anchor!.getBoundingClientRect().top;

      await act(async () => {
        scroller().dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -STEP }));
        testStepping = true;
        top = Math.max(0, scroller().scrollTop - STEP);
        testStepping = false;
        scroller().dispatchEvent(new Event("scroll", { bubbles: true }));
        const cbs = Array.from(frames.values());
        frames.clear();
        cbs.forEach((cb) => cb(0));
        const near = scroller().scrollTop <= LONG_VIEWPORT * 2;
        for (const cb of [...observers]) cb(near);
        await Promise.resolve();
      });
      await act(async () => { await Promise.resolve(); });

      const afterAnchor = host.querySelector<HTMLElement>(`[data-chat-window-row="${anchorId}"]`);
      expect(afterAnchor, `anchor ${anchorId} disappeared at notch ${notch}`).not.toBeNull();
      const moved = afterAnchor!.getBoundingClientRect().top - beforeAnchorTop;
      if (moved < 0) maxReversal = Math.max(maxReversal, -moved);
      maxFrameRatio = Math.max(maxFrameRatio, moved / STEP);
      totalTraveled += moved;

      const visibleNow = Array.from(host.querySelectorAll<HTMLElement>("[data-chat-window-row]")).filter((row) => {
        const r = row.getBoundingClientRect();
        return r.bottom > 0 && r.top < LONG_VIEWPORT;
      });
      if (visibleNow.length === 0) blankFrames += 1;
    }

    expect(userScrollingRef.current).toBe(true);
    const pagesDuringGesture = olderLoads - loadsAfterOpen;
    expect(pagesDuringGesture).toBeGreaterThanOrEqual(2);
    expect(totalTraveled).toBeGreaterThanOrEqual(NOTCHES * STEP * 0.97);
    expect(maxReversal).toBeLessThanOrEqual(2);
    expect(maxFrameRatio).toBeLessThanOrEqual(1.5);
    expect(blankFrames).toBe(0);
    expect(foldWrites).toBeLessThanOrEqual(pagesDuringGesture);

    // End of gesture folds cleanly without moving the visible row.
    const visibleEnd = Array.from(host.querySelectorAll<HTMLElement>("[data-chat-window-row]")).find((row) => {
      const r = row.getBoundingClientRect();
      return r.top >= 0 && r.top < LONG_VIEWPORT;
    })!;
    const endId = visibleEnd.dataset.chatWindowRow!;
    const beforeEndTop = visibleEnd.getBoundingClientRect().top;
    await act(async () => { scroller().dispatchEvent(new Event("scrollend")); });
    await flush();
    expect(Math.abs(host.querySelector<HTMLElement>(`[data-chat-window-row="${endId}"]`)!.getBoundingClientRect().top - beforeEndTop)).toBeLessThanOrEqual(2);
  });

  it("folds immediately when a page arrives at scrollTop 0, holds scrollTop untouched during scrollbar drag, and recovers from a post-fold compositor revert", async () => {
    const all: FixtureRow[] = Array.from({ length: 460 }, (_, i) => ({
      id: `p-${i}`,
      seq: i,
      type: "assistant",
      content: `msg ${i}`,
    }));
    // Seed rows 400..459 (60 rows * 100px = 6000px).
    source.seed(all.slice(400), 400, all.length);
    let resolvePage: (() => void) | null = null;
    source.older = async (before) => {
      const end = Math.max(0, Math.round(before));
      const start = Math.max(0, end - 200);
      await new Promise<void>((resolve) => { resolvePage = resolve; });
      return source.history(all.slice(start, end), start, end);
    };

    const followTail = { current: false };
    const userScrollingRef = { current: true };
    let view!: ReturnType<typeof useChatSession>;
    let mountApi!: ReturnType<typeof useMountedChatWindow>;
    let top = 0;
    let testStepping = false;
    let scrollWrites = 0;

    function EdgeCasesHarness() {
      const scrollRef = useRef<HTMLDivElement | null>(null);
      const mountedRangeKeysRef = useRef<MountedEnrichRange | null>(null);
      view = useChatSession({
        tabId: TAB,
        agentSessionId: "sess-edge2",
        sessionBindingNonce: "nonce-edge2",
        followTailRef: followTail,
        mountedRangeKeysRef,
      });
      const prependVersion = useMemo(() => topRowVersion(view.enrichedMessages[0]?.item), [view.enrichedMessages[0]?.item]);
      mountApi = useMountedChatWindow({
        rows: view.enrichedMessages,
        scrollRef,
        active: true,
        followTailRef: followTail,
        sessionKey: view.displaySessionKey,
        prependVersion,
        userScrollingRef,
        mountedRangeKeysRef,
      });
      const attachScroller = useMemo(() => (element: HTMLDivElement | null) => {
        scrollRef.current = element;
        if (!element || Object.prototype.hasOwnProperty.call(element, "scrollHeight")) return;
        const max = () => Math.max(0, extent(element) - VIEWPORT);
        Object.defineProperties(element, {
          clientHeight: { configurable: true, get: () => VIEWPORT },
          scrollHeight: { configurable: true, get: () => extent(element) },
          scrollTop: {
            configurable: true,
            get: () => Math.min(top, max()),
            set: (value: number) => {
              const clamped = Math.max(0, Math.min(value, max()));
              if (!testStepping && clamped !== top) scrollWrites += 1;
              top = clamped;
            },
          },
        });
      }, []);
      return (
        <div data-testid="scroller" ref={attachScroller}>
          <div ref={mountApi.extentGuardRef}>
            <div ref={mountApi.contentRef}>
              <div ref={mountApi.topSpacerRef} />
              <div ref={mountApi.rowsRef}>
                <HoldWhileHidden visible>
                  {view.enrichedMessages.slice(mountApi.range.start, mountApi.range.end).map(({ msg }, i) => (
                    <div key={msg.id} data-chat-window-row={msg.id} data-height={100}>
                      <div
                        data-message-id={msg.id}
                        data-source-message-id={msg.sourceMessageId ?? msg.id}
                        data-source-message-ordinal={mountApi.identities[mountApi.range.start + i].ordinal}
                      >
                        {msg.id}
                      </div>
                    </div>
                  ))}
                </HoldWhileHidden>
              </div>
              <div ref={mountApi.bottomSpacerRef} />
            </div>
          </div>
        </div>
      );
    }

    const scroller = () => host.querySelector<HTMLDivElement>('[data-testid="scroller"]')!;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const s = scroller();
      const rectTop = !s || this === s ? 0 : offset(this) - s.scrollTop;
      return { top: rectTop, bottom: rectTop + extent(this), height: extent(this), left: 0, right: 800, width: 800, x: 0, y: rectTop, toJSON: () => ({}) };
    });

    await act(async () => { root.render(<EdgeCasesHarness />); });
    // Position at scrollTop 0 (row p-400 at top 0), detached, then begin an active upward gesture.
    followTail.current = false;
    userScrollingRef.current = false;
    await act(async () => {
      mountApi.jumpToTop(false);
      mountApi.applyViewportIntent({ kind: "start" });
    });
    userScrollingRef.current = true;
    expect(scroller().scrollTop).toBe(0);
    expect(host.querySelector<HTMLElement>('[data-chat-window-row="p-400"]')!.getBoundingClientRect().top).toBe(0);

    // 1. Page arrives while at scrollTop 0 (active gesture, no scrollend): folds immediately so headroom opens at once.
    const settle = async () => { for (let t = 0; t < 4; t++) await Promise.resolve(); };
    scrollWrites = 0;
    await act(async () => { view.loadOlder(false); await settle(); });
    await act(async () => { resolvePage?.(); resolvePage = null; await settle(); });
    expect(scrollWrites).toBe(1);
    const writtenAfterFold = scroller().scrollTop;
    expect(writtenAfterFold).toBeGreaterThanOrEqual(20_000);
    expect(host.querySelector<HTMLElement>('[data-chat-window-row="p-400"]')!.getBoundingClientRect().top).toBe(0);

    // 2. Simulate an engine whose old scroll animation snaps scrollTop back to 0 on the next frame:
    //    verifyPendingFold catches the revert and restores writtenAfterFold without a 20,000px fly-away.
    testStepping = true; top = 0; testStepping = false;
    await act(async () => { scroller().dispatchEvent(new Event("scroll")); });
    expect(scroller().scrollTop).toBe(writtenAfterFold);
    expect(host.querySelector<HTMLElement>('[data-chat-window-row="p-400"]')!.getBoundingClientRect().top).toBe(0);

    // Second consecutive snap-back stops fighting scrollTop and absorbs back into drift until rest.
    testStepping = true; top = 0; testStepping = false;
    await act(async () => { scroller().dispatchEvent(new Event("scroll")); });
    expect(scroller().scrollTop).toBe(0);
    expect(host.querySelector<HTMLElement>('[data-chat-window-row="p-400"]')!.getBoundingClientRect().top).toBe(0);

    userScrollingRef.current = false;
    await act(async () => { mountApi.finishLayoutGesture(); });
    expect(scroller().scrollTop).toBeGreaterThanOrEqual(20_000);
    expect(host.querySelector<HTMLElement>('[data-chat-window-row="p-400"]')!.getBoundingClientRect().top).toBe(0);

    // 3. Page arrives while scrollbar thumb is dragged near the top: zero scrollTop writes under the pointer; folds on release.
    await act(async () => { mountApi.applyViewportIntent({ kind: "position", top: 100 }); });
    userScrollingRef.current = true;
    setChatScrollGestureHold(scroller(), { touching: false, scrollbarDrag: true });
    const dragAnchor = host.querySelector<HTMLElement>('[data-chat-window-row="p-201"]')!;
    const beforeDragTop = dragAnchor.getBoundingClientRect().top;
    scrollWrites = 0;
    await act(async () => { view.loadOlder(false); await settle(); });
    await act(async () => { resolvePage?.(); resolvePage = null; await settle(); });
    expect(scrollWrites).toBe(0);
    expect(scroller().scrollTop).toBe(100);
    expect(host.querySelector<HTMLElement>('[data-chat-window-row="p-201"]')!.getBoundingClientRect().top).toBe(beforeDragTop);

    // Releasing the thumb folds cleanly in one write while holding the visible row steady.
    setChatScrollGestureHold(scroller(), { touching: false, scrollbarDrag: false });
    userScrollingRef.current = false;
    await act(async () => { mountApi.finishLayoutGesture(); });
    expect(scrollWrites).toBe(1);
    expect(host.querySelector<HTMLElement>('[data-chat-window-row="p-201"]')!.getBoundingClientRect().top).toBe(beforeDragTop);
  });
});
