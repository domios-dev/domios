import { act, useMemo, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { NormalizedChatMessage, TimelineItem } from "@codeterm/chat-core";
import { CHAT_PAGE_SIZE, CHAT_READING_SIZE, revealEarlierMessages, revealNewerMessages } from "./chatPagingModel";
import {
  chatWindowAnchorIdentity,
  chatWindowProjection,
  resolveChatWindowAnchors,
  timelineItemKey,
} from "./chatWindow";
import {
  chatViewportModeAfterScroll,
  clearPersistedChatScrollState,
  setPersistedChatScrollState,
} from "./chatViewport";
import { isChatScrollReady } from "./chatScrollReadiness";
import {
  clearTranscriptWindows,
  commitTranscriptBatch,
  flushTranscriptWindow,
  readTranscriptWindow,
  setTranscriptAnchor,
  useTranscriptWindow,
} from "./transcriptStore";
import { useChatWindowView } from "./useChatWindowView";
import { useChatScroll, type UseChatScrollResult } from "./useChatScroll";
import { useMountedChatWindow } from "./useMountedChatWindow";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function timelineItems(count: number, offset = 0): TimelineItem[] {
  return Array.from({ length: count }, (_, index) => ({
    kind: "message" as const,
    message: { id: `m-${index + offset}`, type: "assistant" as const, content: `body-${index + offset}` },
  }));
}

describe("chat window arrival decision model", () => {
  it("renders newly appended rows at bottom even when a stale end anchor lingers", () => {
    const initial = timelineItems(120);
    const arrival = [...initial, ...timelineItems(3, 120)];
    const anchors = resolveChatWindowAnchors({
      items: arrival,
      anchorKey: "m-119",
      followTail: true,
      startIdentity: chatWindowAnchorIdentity(initial, "m-20"),
      endIdentity: chatWindowAnchorIdentity(initial, "m-119"),
    });
    expect(anchors).toEqual({ endAnchorKey: null, startAnchorKey: null });
    const projection = chatWindowProjection(arrival, anchors.endAnchorKey, CHAT_PAGE_SIZE, anchors.startAnchorKey);
    expect(projection.newerCount).toBe(0);
    expect(projection.items.slice(-3).map(timelineItemKey)).toEqual(["m-120", "m-121", "m-122"]);
  });

  it("renders newly appended rows slightly off bottom both within and past the follow threshold", () => {
    const atBottom = { scrollHeight: 1000, clientHeight: 400, scrollTop: 600 };
    const withinThreshold = chatViewportModeAfterScroll("pinned", atBottom, { ...atBottom, scrollTop: 599.5 });
    expect(withinThreshold).toBe("pinned");
    const pastThreshold = chatViewportModeAfterScroll("pinned", atBottom, { ...atBottom, scrollTop: 598.5 });
    expect(pastThreshold).toBe("detached");

    const initial = timelineItems(120);
    const startIdentity = chatWindowAnchorIdentity(initial, "m-20");
    const arrival = [...initial, ...timelineItems(2, 120)];

    for (const mode of [withinThreshold, pastThreshold] as const) {
      const anchors = resolveChatWindowAnchors({
        items: arrival,
        anchorKey: null,
        followTail: mode === "pinned",
        startIdentity,
        endIdentity: null,
      });
      const projection = chatWindowProjection(arrival, anchors.endAnchorKey, CHAT_PAGE_SIZE, anchors.startAnchorKey);
      expect(projection.newerCount).toBe(0);
      expect(projection.items.slice(-2).map(timelineItemKey)).toEqual(["m-120", "m-121"]);
      if (mode === "detached") {
        expect(timelineItemKey(projection.items[0])).toBe("m-20");
      }
    }
  });

  it("renders newly appended rows while scrolled up without evicting the reader's top row", () => {
    const initial = timelineItems(150);
    const startIdentity = chatWindowAnchorIdentity(initial, "m-50");
    const arrival = [...initial, ...timelineItems(5, 150)];
    const anchors = resolveChatWindowAnchors({
      items: arrival,
      anchorKey: null,
      followTail: false,
      startIdentity,
      endIdentity: null,
    });
    expect(anchors).toEqual({ endAnchorKey: null, startAnchorKey: "m-50" });
    const projection = chatWindowProjection(arrival, anchors.endAnchorKey, CHAT_PAGE_SIZE, anchors.startAnchorKey);
    expect(projection.newerCount).toBe(0);
    expect(timelineItemKey(projection.items[0])).toBe("m-50");
    expect(projection.items.slice(-5).map(timelineItemKey)).toEqual(["m-150", "m-151", "m-152", "m-153", "m-154"]);
  });

  it("keeps arrivals live after paging older within the reading cap and unfreezes once deep history catches up", () => {
    const list = timelineItems(400);
    const firstOlder = revealEarlierMessages(list, null, CHAT_PAGE_SIZE);
    expect(firstOlder.anchor).toBeNull();
    expect(firstOlder.size).toBe(200);

    const secondOlder = revealEarlierMessages(list, firstOlder.anchor, firstOlder.size);
    expect(secondOlder.anchor).toBeNull();
    expect(secondOlder.size).toBe(CHAT_READING_SIZE);

    const withArrival = [...list, ...timelineItems(2, 400)];
    const startIdentity = chatWindowAnchorIdentity(list, "m-100");
    const stillLive = resolveChatWindowAnchors({
      items: withArrival,
      anchorKey: secondOlder.anchor,
      followTail: false,
      startIdentity,
      endIdentity: null,
    });
    const projected = chatWindowProjection(withArrival, stillLive.endAnchorKey, secondOlder.size, stillLive.startAnchorKey);
    expect(projected.newerCount).toBe(0);
    expect(projected.items.slice(-2).map(timelineItemKey)).toEqual(["m-400", "m-401"]);

    // Paging beyond the reading cap uses an explicit end anchor; catching back up to the tail clears it.
    const thirdOlder = revealEarlierMessages(list, secondOlder.anchor, secondOlder.size);
    expect(thirdOlder.anchor).toBe("m-299");
    const caughtUp = revealNewerMessages(list, thirdOlder.anchor, thirdOlder.size)!;
    expect(caughtUp.anchor).toBeNull();
  });

  it("keeps arriving rows projected during initial readiness regardless of scroll readiness gating", () => {
    expect(isChatScrollReady("detached", true, 20)).toBe(false);
    expect(isChatScrollReady("pinned", true, 20)).toBe(true);
    const initial = timelineItems(20);
    const arrival = [...initial, ...timelineItems(2, 20)];
    const anchors = resolveChatWindowAnchors({
      items: arrival,
      anchorKey: null,
      followTail: false,
      startIdentity: chatWindowAnchorIdentity(initial, "m-0"),
      endIdentity: null,
    });
    const projection = chatWindowProjection(arrival, anchors.endAnchorKey, CHAT_PAGE_SIZE, anchors.startAnchorKey);
    expect(projection.newerCount).toBe(0);
    expect(projection.items.slice(-2).map(timelineItemKey)).toEqual(["m-20", "m-21"]);
  });
});

const SESSION = "arrivals-tab:session";
const AUTHORITY = { sourceSessionId: "session", sessionBindingNonce: "nonce" };
const ROW_HEIGHT = 60;
const VIEWPORT = 420;

class InertResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function makeMessages(count: number, offset = 0): NormalizedChatMessage[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `m-${index + offset}`,
    sourceMessageId: `s-${index + offset}`,
    type: "assistant" as const,
    content: `msg-${index + offset}`,
    timestamp: String(10_000 + index + offset),
    seq: index + offset,
  }));
}

let host: HTMLElement;
let root: Root;
let viewApi: ReturnType<typeof useChatWindowView>;
let scrollApi: UseChatScrollResult;
let followTail = { current: true };
let frames = new Map<number, FrameRequestCallback>();

function extent(el: HTMLElement): number {
  if (el.dataset.height) return Number(el.dataset.height);
  if (el.style.height) return Number.parseFloat(el.style.height) || 0;
  return Math.max(Number.parseFloat(el.style.minHeight) || 0,
    Array.from(el.children).reduce((sum, child) => sum + extent(child as HTMLElement), 0));
}

function offset(el: HTMLElement): number {
  const parent = el.parentElement;
  if (!parent || parent.dataset.testid === "scroller") return 0;
  let top = offset(parent);
  for (const sibling of Array.from(parent.children)) {
    if (sibling === el) break;
    top += extent(sibling as HTMLElement);
  }
  return top + (Number.parseFloat(el.style.transform.slice(11)) || 0);
}

function WiredHarness({ active, loading }: { active: boolean; loading: boolean }) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const { transcript, anchorKey } = useTranscriptWindow(SESSION, active, true);
  viewApi = useChatWindowView({
    tabId: "arrivals-tab",
    windowKey: SESSION,
    transcript,
    anchorKey,
    followTailRef: followTail,
    loadOlderPage: async () => null,
  });
  const mounted = useMountedChatWindow({
    rows: viewApi.enrichedMessages,
    scrollRef,
    active,
    followTailRef: followTail,
    sessionKey: SESSION,
  });
  const contentVersion = useMemo(
    () => ({ rows: viewApi.enrichedMessages, start: mounted.range.start, end: mounted.range.end, revision: mounted.revision }),
    [viewApi.enrichedMessages, mounted.range.start, mounted.range.end, mounted.revision],
  );
  scrollApi = useChatScroll({
    scrollRef,
    sessionKey: SESSION,
    active,
    loading,
    messageCount: viewApi.enrichedMessages.length,
    contentVersion,
    prependVersion: viewApi.enrichedMessages[0]?.msg.id ?? null,
    followTailRef: followTail,
    reconcileDetachedLayout: mounted.reconcileDetachedLayout, applyViewportIntent: mounted.applyViewportIntent, readMountedAnchor: mounted.readContentAnchor, finishLayoutGesture: mounted.finishLayoutGesture,
    onViewportChange: mounted.syncViewport,
    onModeChange: (mode) => viewApi.setHistoryReading(mode === "detached"),
    newerCount: viewApi.newerMessageCount,
    onNewerEdge: viewApi.revealNewer,
  });
  return (
    <div
      data-testid="scroller"
      ref={(el) => {
        scrollRef.current = el;
        if (!el || Object.prototype.hasOwnProperty.call(el, "scrollHeight")) return;
        let top = 0;
        const max = () => Math.max(0, extent(el) - VIEWPORT);
        Object.defineProperties(el, {
          clientHeight: { configurable: true, get: () => VIEWPORT },
          scrollHeight: { configurable: true, get: () => Math.max(VIEWPORT, extent(el)) },
          scrollTop: {
            configurable: true,
            get: () => Math.min(top, max()),
            set: (value: number) => { top = Math.max(0, Math.min(value, max())); },
          },
        });
      }}
      onScroll={scrollApi.handleScroll}
    >
      <div ref={mounted.extentGuardRef}><div ref={mounted.contentRef}>
        <div ref={mounted.topSpacerRef} />
        <div ref={mounted.rowsRef}>
          {viewApi.enrichedMessages.slice(mounted.range.start, mounted.range.end).map(({ msg }, index) => (
            <div key={msg.id} data-chat-window-row={msg.id} data-height={ROW_HEIGHT}>
              <div
                data-message-id={msg.id}
                data-source-message-id={msg.sourceMessageId ?? msg.id}
                data-source-message-ordinal={mounted.identities[mounted.range.start + index].ordinal}
              >
                {msg.content}
              </div>
            </div>
          ))}
        </div>
        <div ref={mounted.bottomSpacerRef} />
      </div></div>
    </div>
  );
}

function scroller(): HTMLDivElement {
  return host.querySelector<HTMLDivElement>('[data-testid="scroller"]')!;
}

async function flushFrames(): Promise<void> {
  await act(async () => {
    const callbacks = Array.from(frames.values());
    frames.clear();
    for (const callback of callbacks) callback(0);
  });
}

function seed(count: number): void {
  commitTranscriptBatch(SESSION, {
    kind: "snapshot",
    authority: AUTHORITY,
    range: { start: 0, end: count * 100 },
    rows: makeMessages(count, 0),
  });
}

function append(from: number, count: number): void {
  commitTranscriptBatch(SESSION, {
    kind: "delta",
    authority: AUTHORITY,
    range: { start: from * 100, end: (from + count) * 100 },
    rows: makeMessages(count, from),
  });
  // Prose pacing can defer publication past the fixture's single mocked animation frame.
  flushTranscriptWindow(SESSION);
}

let rectDescriptor: PropertyDescriptor | undefined;
let offsetDescriptor: PropertyDescriptor | undefined;

beforeAll(() => {
  rectDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "getBoundingClientRect");
  offsetDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetTop");
  Object.defineProperty(HTMLElement.prototype, "offsetTop", {
    configurable: true,
    get(this: HTMLElement) { return offset(this); },
  });
  Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", {
    configurable: true,
    value(this: HTMLElement) {
      const el = scroller();
      const top = this === el ? 0 : offset(this) - el.scrollTop;
      const height = this === el ? VIEWPORT : extent(this);
      return { top, bottom: top + height, height, left: 0, right: 800, width: 800, x: 0, y: top, toJSON: () => ({}) };
    },
  });
});

afterAll(() => {
  if (rectDescriptor) Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", rectDescriptor);
  if (offsetDescriptor) Object.defineProperty(HTMLElement.prototype, "offsetTop", offsetDescriptor);
});

beforeEach(() => {
  clearTranscriptWindows();
  clearPersistedChatScrollState(SESSION);
  followTail = { current: true };
  frames = new Map();
  let nextFrame = 0;
  vi.stubGlobal("ResizeObserver", InertResizeObserver);
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => { frames.set(++nextFrame, cb); return nextFrame; });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => { frames.delete(id); });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearTranscriptWindows();
  clearPersistedChatScrollState(SESSION);
});

describe("wired chat arrivals without pressing jump-to-latest", () => {
  it("renders arrivals at bottom and clears a stale transcript anchor automatically", async () => {
    seed(120);
    setTranscriptAnchor(SESSION, "m-119");
    await act(async () => root.render(<WiredHarness active loading={false} />));
    await flushFrames();

    await act(async () => { append(120, 2); });
    await flushFrames();

    expect(viewApi.newerMessageCount).toBe(0);
    expect(readTranscriptWindow(SESSION).anchorKey).toBeNull();
    expect(viewApi.enrichedMessages.slice(-2).map((entry) => entry.msg.id)).toEqual(["m-120", "m-121"]);
    expect(host.querySelector('[data-message-id="m-121"]')).not.toBeNull();
    expect(followTail.current).toBe(true);
    expect(scroller().scrollTop).toBe(scroller().scrollHeight - VIEWPORT);
  });

  it("renders arrivals when slightly off bottom (within and just past threshold) without jumping detached views", async () => {
    seed(30);
    await act(async () => root.render(<WiredHarness active loading={false} />));
    await flushFrames();
    const el = scroller();

    // Within follow threshold (< 1px): stays pinned and follows new messages.
    el.scrollTop = el.scrollHeight - VIEWPORT - 0.5;
    await act(async () => scrollApi.handleScroll({ currentTarget: el } as never));
    await act(async () => { append(30, 1); });
    await flushFrames();
    expect(followTail.current).toBe(true);
    expect(viewApi.newerMessageCount).toBe(0);
    expect(host.querySelector('[data-message-id="m-30"]')).not.toBeNull();
    expect(el.scrollTop).toBe(el.scrollHeight - VIEWPORT);

    // Just past follow threshold (1.5px): detaches with no jump, yet renders arriving rows immediately.
    const detachedTop = el.scrollHeight - VIEWPORT - 1.5;
    el.scrollTop = detachedTop;
    await act(async () => scrollApi.handleScroll({ currentTarget: el } as never));
    expect(followTail.current).toBe(false);

    await act(async () => { append(31, 2); });
    await flushFrames();
    expect(followTail.current).toBe(false);
    expect(viewApi.newerMessageCount).toBe(0);
    expect(viewApi.enrichedMessages.slice(-2).map((entry) => entry.msg.id)).toEqual(["m-31", "m-32"]);
    expect(host.querySelector('[data-message-id="m-32"]')).not.toBeNull();
    expect(el.scrollTop).toBe(detachedTop);
  });

  it("renders arrivals while scrolled up without moving the reader's position", async () => {
    seed(140);
    await act(async () => root.render(<WiredHarness active loading={false} />));
    await flushFrames();
    const el = scroller();

    el.scrollTop = 1200;
    await act(async () => scrollApi.handleScroll({ currentTarget: el } as never));
    await flushFrames();
    expect(followTail.current).toBe(false);
    const readerTop = el.scrollTop;
    const firstRowBefore = viewApi.enrichedMessages[0].msg.id;

    await act(async () => { append(140, 3); });
    await flushFrames();

    expect(followTail.current).toBe(false);
    expect(viewApi.newerMessageCount).toBe(0);
    expect(viewApi.enrichedMessages[0].msg.id).toBe(firstRowBefore);
    expect(viewApi.enrichedMessages.slice(-3).map((entry) => entry.msg.id)).toEqual(["m-140", "m-141", "m-142"]);
    expect(el.scrollTop).toBe(readerTop);
    expect(scrollApi.showScrollDown).toBe(true);
  });

  it("renders arrivals during initial loading and after a hidden tab becomes visible", async () => {
    seed(40);
    setPersistedChatScrollState(SESSION, {
      mode: "detached",
      scrollTop: 600,
      anchor: { key: "s-10", ordinal: 0, offset: 0 },
    });

    // Arriving during initial readiness (loading=true) on a detached restored tab:
    await act(async () => root.render(<WiredHarness active loading />));
    await act(async () => { append(40, 2); });
    await flushFrames();
    expect(viewApi.newerMessageCount).toBe(0);
    expect(viewApi.enrichedMessages.slice(-2).map((entry) => entry.msg.id)).toEqual(["m-40", "m-41"]);

    await act(async () => root.render(<WiredHarness active loading={false} />));
    await flushFrames();
    expect(followTail.current).toBe(false);
    const restoredTop = scroller().scrollTop;

    // Arriving while the tab is hidden (active=false), then becoming visible again:
    await act(async () => root.render(<WiredHarness active={false} loading={false} />));
    await act(async () => { append(42, 2); });
    await flushFrames();

    await act(async () => root.render(<WiredHarness active loading={false} />));
    await flushFrames();
    expect(viewApi.newerMessageCount).toBe(0);
    expect(viewApi.enrichedMessages.slice(-2).map((entry) => entry.msg.id)).toEqual(["m-42", "m-43"]);
    expect(scroller().scrollTop).toBe(restoredTop);
    expect(followTail.current).toBe(false);
  });
});
