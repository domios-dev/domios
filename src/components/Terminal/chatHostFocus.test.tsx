import { act, useMemo, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HOST_LOADED_ROW_LIMIT,
  reduceToolEvents,
  type HostTranscriptRow,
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
import { clearPersistedChatScrollState } from "./chatViewport";
import { addChatSend, forgetChatSendsInMemory } from "./chatSendStore";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeToolRunRows(from: number, count: number, seqStart: number): HostTranscriptRow[] {
  const out: HostTranscriptRow[] = [];
  let seq = seqStart;
  for (let i = from; i < from + count; i++) {
    out.push({
      id: `call-${i}`,
      seq: seq++,
      type: "tool_call",
      content: "",
      toolId: `t-${i}`,
      toolName: "Read",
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
    const mid: HostTranscriptRow = { id: "mid-1", seq: 210, type: "assistant", content: "between runs" };
    const runB = makeToolRunRows(105, 105, 211);
    const tail: HostTranscriptRow = { id: "tail-1", seq: 421, type: "assistant", content: "final reply" };
    const hostRows: HostTranscriptRow[] = [...runA, mid, ...runB, tail];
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
    const plain: HostTranscriptRow[] = Array.from({ length: 40 }, (_, i) => ({
      id: `m-${i}`,
      seq: 420 + i,
      type: "assistant",
      content: `msg ${i}`,
    }));
    const hostRows: HostTranscriptRow[] = [...topRun, ...secondRun, ...plain];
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
    expect(host.querySelector(`[data-message-id="${tailRowId}"]`)).not.toBeNull();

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
    expect(host.querySelector(`[data-message-id="${tailRowId}"]`)).not.toBeNull();
    expect(Math.abs(scroller().scrollTop - (beforeTop - 120))).toBeLessThanOrEqual(2);
  });

  it("keeps the shown row id when an older page extends a 105-call folded tool run at the top edge", async () => {
    const olderPart = makeToolRunRows(0, 50, 0);
    const loadedPart = makeToolRunRows(50, 55, 100);
    const tailMessages: HostTranscriptRow[] = Array.from({ length: 40 }, (_, i) => ({
      id: `tail-${i}`,
      seq: 210 + i,
      type: "assistant",
      content: `reply ${i}`,
    }));
    const all: HostTranscriptRow[] = [...olderPart, ...loadedPart, ...tailMessages];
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
});
