import { act, useMemo, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMountedChatWindow } from "./useMountedChatWindow";
import { useChatScroll, type UseChatScrollResult } from "./useChatScroll";
import { clearPersistedChatScrollState, writeChatScrollPosition } from "./chatViewport";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const SESSION = "wheel-detach-wiring";
const VIEWPORT_HEIGHT = 756;

class RecordingResizeObserver {
  static instances = new Set<RecordingResizeObserver>();
  readonly targets = new Set<Element>();
  constructor(private readonly callback: ResizeObserverCallback) { RecordingResizeObserver.instances.add(this); }
  observe(target: Element): void { this.targets.add(target); }
  unobserve(target: Element): void { this.targets.delete(target); }
  disconnect(): void { this.targets.clear(); RecordingResizeObserver.instances.delete(this); }
  deliver(target: Element): void {
    if (!this.targets.has(target)) return;
    const height = extent(target as HTMLElement);
    this.callback([{
      target,
      borderBoxSize: [{ blockSize: height, inlineSize: 800 }],
      contentBoxSize: [{ blockSize: height, inlineSize: 800 }],
      devicePixelContentBoxSize: [{ blockSize: height, inlineSize: 800 }],
      contentRect: target.getBoundingClientRect(),
    } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
  }
}

type Row = { msg: { id: string; sourceMessageId: string }; height: number; unsent?: boolean };

let rows: Row[];
let trailingHistory: { height: number; marginBottom: number } | null = null;
let followTail = { current: true };
let userScrolling = { current: false };
let host: HTMLElement;
let root: Root;
let scrollApi: UseChatScrollResult;
let frames: Map<number, FrameRequestCallback>;
let nativeTop = 0;
let nativeEndOffset = 0;
let writtenValues: number[] = [];

function collapsedMarginBottom(element: HTMLElement): number {
  if (element.dataset.marginBottom) return Number(element.dataset.marginBottom) || 0;
  const padding = Number.parseFloat(element.style.paddingBottom) || 0;
  const minHeight = Number.parseFloat(element.style.minHeight) || 0;
  if (element.dataset.testid === "scroller" || element.style.display === "flow-root" || padding > 0 || minHeight > 0) return 0;
  const last = element.lastElementChild as HTMLElement | null;
  return last ? collapsedMarginBottom(last) : 0;
}

function extent(element: HTMLElement): number {
  if (element.dataset.height) return Number(element.dataset.height);
  if (element.style.height) return Number.parseFloat(element.style.height) || 0;
  const padding = Number.parseFloat(element.style.paddingBottom) || 0;
  const minHeight = Number.parseFloat(element.style.minHeight) || 0;
  const children = Array.from(element.children) as HTMLElement[];
  const last = children[children.length - 1];
  const containsMargin = element.dataset.testid === "scroller"
    || element.style.display === "flow-root"
    || padding > 0
    || minHeight > 0;
  const tailMargin = containsMargin && last ? collapsedMarginBottom(last) : 0;
  return Math.max(
    minHeight,
    padding + children.reduce((sum, child) => sum + extent(child), 0) + tailMargin,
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

function maxTop(element: HTMLElement): number {
  return Math.max(0, Math.round(extent(element)) - VIEWPORT_HEIGHT + nativeEndOffset);
}

function attachGeometry(element: HTMLDivElement): void {
  if (Object.prototype.hasOwnProperty.call(element, "scrollHeight")) return;
  Object.defineProperties(element, {
    onscrollend: { configurable: true, value: null },
    clientHeight: { configurable: true, get: () => VIEWPORT_HEIGHT },
    scrollHeight: { configurable: true, get: () => Math.max(Math.round(extent(element)), VIEWPORT_HEIGHT) },
    scrollTop: {
      configurable: true,
      get: () => Math.min(nativeTop, maxTop(element)),
      set: (value: number) => {
        writtenValues.push(value);
        nativeTop = Math.max(0, Math.min(value, maxTop(element)));
      },
    },
  });
}

function Harness() {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const mountApi = useMountedChatWindow({
    rows,
    scrollRef,
    active: true,
    followTailRef: followTail,
    sessionKey: SESSION,
    userScrollingRef: userScrolling,
  });
  const contentVersion = useMemo(
    () => ({ rows, start: mountApi.range.start, end: mountApi.range.end, revision: mountApi.revision }),
    [rows, mountApi.range.start, mountApi.range.end, mountApi.revision],
  );
  scrollApi = useChatScroll({
    scrollRef,
    contentRef: mountApi.contentRef,
    sessionKey: SESSION,
    active: true,
    loading: false,
    userScrollingRef: userScrolling,
    reconcileDetachedLayout: mountApi.reconcileDetachedLayout,
    applyViewportIntent: mountApi.applyViewportIntent,
    readMountedAnchor: mountApi.readContentAnchor,
    finishLayoutGesture: mountApi.finishLayoutGesture,
    onViewportChange: mountApi.syncViewport,
    onJumpToTop: mountApi.jumpToTop,
    onJumpToLatest: mountApi.jumpToTail,
    messageCount: rows.length,
    contentVersion,
    prependVersion: rows[0]?.msg.id,
    followTailRef: followTail,
  });
  return (
    <div
      data-testid="scroller"
      tabIndex={-1}
      ref={(element) => {
        scrollRef.current = element;
        if (element) attachGeometry(element);
      }}
      onScroll={scrollApi.handleScroll}
    >
      <div ref={mountApi.extentGuardRef}>
        <div ref={mountApi.contentRef} data-testid="content">
          <div ref={mountApi.topSpacerRef} />
          <div ref={mountApi.rowsRef}>
            {rows.slice(mountApi.range.start, mountApi.range.end).map(({ msg, height, unsent }) => (
              <div key={msg.id} data-chat-window-row={msg.id} data-chat-unsent={unsent ? "" : undefined}>
                <div data-message-id={msg.id} data-source-message-id={msg.sourceMessageId} data-height={height}>
                  {msg.id}
                </div>
              </div>
            ))}
          </div>
          <div ref={mountApi.bottomSpacerRef} />
          {trailingHistory && (
            <div
              data-testid="chat-unresolved-sends"
              data-height={trailingHistory.height}
              data-margin-bottom={trailingHistory.marginBottom}
            >
              Delivered · 1 message
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function scroller(): HTMLDivElement {
  return host.querySelector('[data-testid="scroller"]')!;
}

function content(): HTMLElement {
  return host.querySelector('[data-testid="content"]')!;
}

function rowElement(id: string): HTMLElement | null {
  return host.querySelector(`[data-message-id="${id}"]`);
}

function sendTouch(type: "touchstart" | "touchmove" | "touchend", y = 100, target: HTMLElement = scroller(), x = 100): void {
  const event = new Event(type, { bubbles: true });
  Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [{ identifier: 1, clientY: y, clientX: x }] });
  target.dispatchEvent(event);
}

async function flushFrames() {
  await act(async () => {
    while (frames.size > 0) {
      const callbacks = Array.from(frames.values());
      frames.clear();
      callbacks.forEach((callback) => callback(0));
    }
  });
}

async function deliverResize(...targets: Element[]) {
  await act(async () => {
    for (const target of targets) {
      for (const observer of Array.from(RecordingResizeObserver.instances)) {
        observer.deliver(target);
      }
    }
  });
  await flushFrames();
}

function makeRows(count: number, height = 160): Row[] {
  return Array.from({ length: count }, (_, index) => {
    const id = `stress-row-${String(index).padStart(3, "0")}`;
    return { msg: { id, sourceMessageId: id }, height };
  });
}

beforeEach(() => {
  rows = makeRows(220, 160);
  trailingHistory = null;
  nativeTop = 0;
  nativeEndOffset = 0;
  writtenValues = [];
  frames = new Map();
  vi.spyOn(performance, "now").mockReturnValue(0);
  let nextFrame = 0;
  vi.stubGlobal("ResizeObserver", RecordingResizeObserver);
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    frames.delete(id);
  });
  followTail = { current: true };
  userScrolling = { current: false };
  clearPersistedChatScrollState(SESSION);
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
    return offset(this);
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const top = this === scroller() ? 0 : offset(this) - scroller().scrollTop;
    const height = this === scroller() ? VIEWPORT_HEIGHT : extent(this);
    return { top, bottom: top + height, height, left: 0, right: 1000, width: 1000, x: 0, y: top, toJSON: () => ({}) };
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  RecordingResizeObserver.instances.clear();
  clearPersistedChatScrollState(SESSION);
});

describe("chat wheel detach from pinned tail", () => {
  it("detaches on passive compositor wheel-up after Home then End without snapping back to bottom", async () => {
    await act(async () => root.render(<Harness />));
    scroller().focus();

    await act(async () => {
      scroller().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, code: "Home" }));
    });
    expect(scroller().scrollTop).toBe(0);
    expect(followTail.current).toBe(false);

    await act(async () => {
      scroller().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, code: "End" }));
      scroller().dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    await flushFrames();
    const endTop = scroller().scrollTop;
    expect(endTop).toBeGreaterThan(2000);
    expect(scroller().scrollHeight - scroller().clientHeight - endTop).toBe(0);
    expect(followTail.current).toBe(true);

    // Chromium compositor-thread passive wheel lowers scrollTop before the passive wheel listener runs,
    // then dispatches native scroll and scrollend.
    writtenValues = [];
    const step = 514;
    await act(async () => {
      nativeTop = endTop - step;
      scroller().dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -step }));
      scroller().dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    await flushFrames();
    await act(async () => {
      scroller().dispatchEvent(new Event("scrollend"));
    });

    expect(followTail.current).toBe(false);
    expect(scroller().scrollTop).toBe(endTop - step);
    expect(writtenValues).toEqual([]);

    // Follow-up wheel-up strokes continue moving up through history instead of stalling.
    for (let stroke = 2; stroke <= 6; stroke += 1) {
      const before = scroller().scrollTop;
      await act(async () => {
        nativeTop = Math.max(0, before - step);
        scroller().dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -step }));
        scroller().dispatchEvent(new Event("scroll", { bubbles: false }));
      });
      await flushFrames();
      await act(async () => {
        scroller().dispatchEvent(new Event("scrollend"));
      });
      expect(scroller().scrollTop).toBeLessThan(before);
    }
  });

  it("detaches on passive compositor wheel-up from initial pinned load (no End key)", async () => {
    await act(async () => root.render(<Harness />));
    await act(async () => {
      scroller().dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    await flushFrames();

    const startTop = scroller().scrollTop;
    expect(startTop).toBeGreaterThan(2000);
    expect(scroller().scrollHeight - scroller().clientHeight - startTop).toBe(0);
    expect(followTail.current).toBe(true);

    writtenValues = [];
    const step = 514;
    await act(async () => {
      nativeTop = startTop - step;
      scroller().dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -step }));
      scroller().dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    await flushFrames();
    await act(async () => {
      scroller().dispatchEvent(new Event("scrollend"));
    });

    expect(followTail.current).toBe(false);
    expect(scroller().scrollTop).toBe(startTop - step);
    expect(writtenValues).toEqual([]);
  });

  it("detaches when wheel-up and native scroll coincide with onScroll layout reconcile above the viewport", async () => {
    await act(async () => root.render(<Harness />));
    await act(async () => {
      scroller().dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    await flushFrames();
    const startTop = scroller().scrollTop;
    expect(followTail.current).toBe(true);

    const aboveRow = scroller().querySelector<HTMLElement>("[data-chat-window-row] [data-message-id]")!;
    expect(aboveRow).not.toBeNull();
    writtenValues = [];
    const step = 514;

    await act(async () => {
      // Wheel up, lower scrollTop, and grow an above-viewport row before native scroll triggers onScroll reconcile.
      scroller().dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -step }));
      nativeTop = startTop - step;
      aboveRow.dataset.height = "460";
      scroller().dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    await flushFrames();
    await act(async () => {
      scroller().dispatchEvent(new Event("scrollend"));
    });
    await deliverResize(aboveRow.parentElement!, content());

    expect(followTail.current).toBe(false);
    expect(scroller().scrollTop).toBeLessThan(startTop);
  });

  it("detaches on touch drag and PageUp away from bottom even when tail repair runs on release", async () => {
    await act(async () => root.render(<Harness />));
    await act(async () => {
      scroller().dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    await flushFrames();
    const startTop = scroller().scrollTop;
    expect(followTail.current).toBe(true);

    // Touch drag: compositor lowers scrollTop before touchstart/scroll; tail repair on touchend/scrollend must detach.
    writtenValues = [];
    await act(async () => {
      nativeTop = startTop - 400;
      sendTouch("touchstart");
      sendTouch("touchmove", 101);
      scrollApi.handleContentLayout();
    });
    await deliverResize(content());
    await act(async () => {
      scroller().dispatchEvent(new Event("touchend", { bubbles: true }));
      scroller().dispatchEvent(new Event("scrollend"));
    });

    expect(followTail.current).toBe(false);
    expect(scroller().scrollTop).toBe(startTop - 400);
    expect(writtenValues).toEqual([]);

    // Re-pin via scrollToBottom, then verify PageUp detaches before any tail repair can run.
    await act(async () => {
      scrollApi.scrollToBottom();
      scroller().dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    await flushFrames();
    const repinnedTop = scroller().scrollTop;
    expect(followTail.current).toBe(true);

    writtenValues = [];
    scroller().focus();
    await act(async () => {
      nativeTop = repinnedTop - 500;
      scroller().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, code: "PageUp" }));
      scroller().dispatchEvent(new Event("scroll", { bubbles: false }));
      scroller().dispatchEvent(new Event("scrollend"));
    });
    await deliverResize(content());

    expect(followTail.current).toBe(false);
    expect(scroller().scrollTop).toBe(repinnedTop - 500);
    expect(writtenValues).toEqual([]);
  });

  it("still pins to bottom when content grows while pinned without user upward scroll", async () => {
    await act(async () => root.render(<Harness />));
    await act(async () => {
      scroller().dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    await flushFrames();
    const startTop = scroller().scrollTop;
    expect(followTail.current).toBe(true);

    const lastRow = rowElement("stress-row-219")!;
    expect(lastRow).not.toBeNull();
    lastRow.dataset.height = "460";
    await deliverResize(lastRow.parentElement!, content());

    expect(followTail.current).toBe(true);
    expect(scroller().scrollTop).toBeGreaterThan(startTop);
    expect(scroller().scrollHeight - scroller().clientHeight - scroller().scrollTop).toBe(0);
  });

  it("keeps reading intent when an accepted upward wheel settles before native movement", async () => {
    await act(async () => root.render(<Harness />));
    await act(async () => {
      scroller().dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    await flushFrames();
    const startTop = scroller().scrollTop;
    expect(followTail.current).toBe(true);

    // Wheel fires while scrollTop remains at the bottom, content grows during ownership, then scrollend fires unmoved.
    const lastRow = rowElement("stress-row-219")!;
    expect(lastRow).not.toBeNull();
    await act(async () => {
      scroller().dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -30 }));
      lastRow.dataset.height = "360";
      scrollApi.handleContentLayout();
    });
    expect(scroller().scrollTop).toBe(startTop);

    await act(async () => {
      scroller().dispatchEvent(new Event("scrollend"));
    });
    await flushFrames();

    expect(followTail.current).toBe(false);
    expect(scroller().scrollTop).toBe(startTop);
    expect(scrollApi.showScrollDown).toBe(true);
  });

  it.each([2 / 3, 0.5])("holds the same row through 50 released %spx steps and streaming growth", async (step) => {
    rows = makeRows(4, 400);
    nativeEndOffset = 1;
    await act(async () => root.render(<Harness />));
    await act(async () => scroller().dispatchEvent(new Event("scroll")));
    await flushFrames();
    const endTop = scroller().scrollTop;
    const anchor = rowElement("stress-row-002")!;
    const anchorY = anchor.getBoundingClientRect().top;
    expect(scroller().scrollHeight - scroller().clientHeight - endTop).toBe(-1);
    writtenValues = [];

    for (let stroke = 1; stroke <= 50; stroke += 1) {
      await act(async () => {
        if (stroke % 2 === 0) nativeTop -= step;
        scroller().dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -step }));
        if (stroke % 2 !== 0) nativeTop -= step;
        scroller().dispatchEvent(new Event("scroll"));
        scroller().dispatchEvent(new Event("scrollend"));
      });
      const last = rowElement("stress-row-003")!;
      last.dataset.height = String(400 + stroke * 34);
      await deliverResize(last.parentElement!, content());
      expect(followTail.current).toBe(false);
      expect(scrollApi.showScrollDown).toBe(true);
      expect(endTop - scroller().scrollTop).toBeCloseTo(step * stroke, 7);
      expect(anchor.getBoundingClientRect().top - anchorY).toBeCloseTo(step * stroke, 7);
      expect(writtenValues).toEqual([]);
    }

    await act(async () => {
      scroller().dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 10000 }));
      nativeTop = maxTop(scroller());
      scroller().dispatchEvent(new Event("scroll"));
      scroller().dispatchEvent(new Event("scrollend"));
    });
    expect(followTail.current).toBe(true);
    expect(scrollApi.showScrollDown).toBe(false);
  });

  it("detaches on the first half-pixel touch motion and retains intent during the fling", async () => {
    rows = makeRows(4, 400);
    await act(async () => root.render(<Harness />));
    await act(async () => scroller().dispatchEvent(new Event("scroll")));
    await flushFrames();
    const endTop = scroller().scrollTop;
    writtenValues = [];
    await act(async () => {
      sendTouch("touchstart");
      sendTouch("touchmove", 100.5);
      nativeTop -= 0.5;
      scroller().dispatchEvent(new Event("scroll"));
    });
    expect(followTail.current).toBe(false);
    await act(async () => {
      scroller().dispatchEvent(new Event("touchend", { bubbles: true }));
      nativeTop -= 0.5;
      scroller().dispatchEvent(new Event("scroll"));
      scroller().dispatchEvent(new Event("scrollend"));
    });
    await flushFrames();
    expect(followTail.current).toBe(false);
    expect(scroller().scrollTop).toBe(endTop - 1);
    expect(writtenValues).toEqual([]);
    expect(scrollApi.showScrollDown).toBe(true);
  });

  it.each([0, -0.67, -1, 0.333, 0.667])("reattaches on an own half-pixel return inside the rounded tail band, initial gap %s", async (gap) => {
    rows = makeRows(4, 400);
    nativeEndOffset = -gap;
    await act(async () => root.render(<Harness />));
    await act(async () => scroller().dispatchEvent(new Event("scroll")));
    await flushFrames();
    const endTop = scroller().scrollTop;
    for (const snap of [0.3, 0.668]) {
      await act(async () => {
        scroller().dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -0.5 }));
        nativeTop -= 0.5;
        scroller().dispatchEvent(new Event("scroll"));
        scroller().dispatchEvent(new Event("scrollend"));
      });
      expect(followTail.current).toBe(false);
      expect(scrollApi.showScrollDown).toBe(true);
      await act(async () => {
        scroller().dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 0.5 }));
        nativeTop = endTop;
        scroller().dispatchEvent(new Event("scroll"));
        nativeTop -= snap;
        scroller().dispatchEvent(new Event("scroll"));
        scroller().dispatchEvent(new Event("scrollend"));
      });
      expect(followTail.current).toBe(true);
      expect(scrollApi.showScrollDown).toBe(false);
    }
  });

  it("does not detach for a programmatic -0.3px adjustment during a stationary touch", async () => {
    rows = makeRows(4, 400);
    await act(async () => root.render(<Harness />));
    await act(async () => scroller().dispatchEvent(new Event("scroll")));
    await flushFrames();
    await act(async () => {
      scroller().dispatchEvent(new Event("touchstart", { bubbles: true }));
      writeChatScrollPosition(scroller(), scroller().scrollTop - 0.3);
      scroller().dispatchEvent(new Event("scroll"));
      scroller().dispatchEvent(new Event("touchend", { bubbles: true }));
      scroller().dispatchEvent(new Event("scrollend"));
    });
    await flushFrames();
    expect(followTail.current).toBe(true);
    expect(scrollApi.showScrollDown).toBe(false);
  });

  it.each([false, true])("keeps following a rounded 37px clamp with a resting finger, down=%s", async (down) => {
    rows = makeRows(4, 2439);
    nativeEndOffset = 1;
    await act(async () => root.render(<Harness />));
    await act(async () => scroller().dispatchEvent(new Event("scroll")));
    await flushFrames();
    expect(scroller().scrollTop).toBe(9001);
    writtenValues = [];
    await act(async () => {
      sendTouch("touchstart");
      if (down) sendTouch("touchmove", 99.5);
      rowElement("stress-row-003")!.dataset.height = "2402";
      content().parentElement!.style.minHeight = "9719px";
      scroller().dispatchEvent(new Event("scroll"));
    });
    expect(scroller().scrollTop).toBe(8964);
    expect(followTail.current).toBe(true);
    expect(writtenValues).toEqual([]);
    await act(async () => {
      sendTouch("touchend");
      scroller().dispatchEvent(new Event("scrollend"));
    });
    await flushFrames();
    expect(scroller().scrollTop).toBe(8964);
    expect(followTail.current).toBe(true);
    expect(writtenValues).toEqual([]);
  });

  it.each([0.3, 0.668])("keeps following a delayed %spx browser snap with a resting or downward finger", async (snap) => {
    rows = makeRows(4, 9414.5);
    await act(async () => root.render(<Harness />));
    await act(async () => scroller().dispatchEvent(new Event("scroll")));
    await flushFrames();
    for (const down of [false, true]) {
      await act(async () => {
        sendTouch("touchstart");
        if (down) sendTouch("touchmove", 99.5);
        expect(writeChatScrollPosition(scroller(), 36903)).toBe(36902);
        scroller().dispatchEvent(new Event("scroll"));
        nativeTop = 36902 - snap;
        scroller().dispatchEvent(new Event("scroll"));
      });
      expect(followTail.current).toBe(true);
      await act(async () => {
        sendTouch("touchend");
        scroller().dispatchEvent(new Event("scrollend"));
      });
      expect(followTail.current).toBe(true);
    }
  });

  it.each([0.3, 0.668])("keeps genuine half-pixel upward touch evidence through a same-frame write and %spx snap", async (snap) => {
    rows = makeRows(4, 9414.5);
    await act(async () => root.render(<Harness />));
    await act(async () => scroller().dispatchEvent(new Event("scroll")));
    await flushFrames();
    await act(async () => {
      sendTouch("touchstart");
      sendTouch("touchmove", 100.5);
      writeChatScrollPosition(scroller(), 36903);
      nativeTop = 36902 - 0.5 - snap;
      scroller().dispatchEvent(new Event("scroll"));
    });
    expect(followTail.current).toBe(false);
    await act(async () => {
      sendTouch("touchend");
      scroller().dispatchEvent(new Event("scrollend"));
    });
    expect(followTail.current).toBe(false);
  });

  it("does not retain an impossible upward wheel as evidence across a later tail write and snap", async () => {
    rows = makeRows(1, 400);
    await act(async () => root.render(<Harness />));
    await act(async () => scroller().dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1 })));
    expect(followTail.current).toBe(true);
    rows = makeRows(4, 9414.5);
    await act(async () => root.render(<Harness />));
    await act(async () => {
      writeChatScrollPosition(scroller(), 36903);
      scroller().dispatchEvent(new Event("scroll"));
      nativeTop = 36901.332;
      scroller().dispatchEvent(new Event("scroll"));
      scroller().dispatchEvent(new Event("scrollend"));
    });
    expect(followTail.current).toBe(true);
  });

  it("keeps a downward touch return joined after a long hold and a snap beyond the rounding band", async () => {
    rows = makeRows(4, 400);
    nativeEndOffset = -0.667;
    await act(async () => root.render(<Harness />));
    await act(async () => scroller().dispatchEvent(new Event("scroll")));
    await flushFrames();
    const endTop = scroller().scrollTop;
    await act(async () => {
      sendTouch("touchstart");
      sendTouch("touchmove", 100.5);
      nativeTop -= 0.5;
      scroller().dispatchEvent(new Event("scroll"));
      sendTouch("touchmove", 100);
      nativeTop = endTop;
      scroller().dispatchEvent(new Event("scroll"));
      nativeTop -= 0.668;
      scroller().dispatchEvent(new Event("scroll"));
      vi.mocked(performance.now).mockReturnValue(500);
      sendTouch("touchend");
      scroller().dispatchEvent(new Event("scrollend"));
    });
    expect(followTail.current).toBe(true);
    expect(scrollApi.showScrollDown).toBe(false);
  });

  it.each(["tap", "horizontal", "button", "non-scrolling part", "second finger"])("keeps following during %s touch movement without native movement", async (scenario) => {
    rows = makeRows(4, 400);
    await act(async () => root.render(<Harness />));
    await act(async () => scroller().dispatchEvent(new Event("scroll")));
    await flushFrames();
    const endTop = scroller().scrollTop;
    const target = scenario === "button" ? document.createElement("button") : rowElement("stress-row-003")!;
    if (scenario === "button") rowElement("stress-row-003")!.append(target);
    writtenValues = [];
    await act(async () => {
      sendTouch("touchstart", 100, target);
      if (scenario === "second finger") {
        const second = new Event("touchstart", { bubbles: true });
        Object.defineProperty(second, "touches", { value: [{ identifier: 1, clientY: 100 }, { identifier: 2, clientY: 101 }] });
        target.dispatchEvent(second);
      }
      sendTouch("touchmove", scenario === "non-scrolling part" ? 130 : 101, target, scenario === "horizontal" ? 130 : 100);
    });
    expect(followTail.current).toBe(true);
    expect(scrollApi.showScrollDown).toBe(false);
    await act(async () => {
      sendTouch("touchend", 101, target);
      scroller().dispatchEvent(new Event("scrollend"));
    });
    await flushFrames();
    expect(followTail.current).toBe(true);
    expect(scroller().scrollTop).toBe(endTop);
    expect(writtenValues).toEqual([]);
  });

  it.each([0.3, 0.668])("keeps following after a text-selection pointer move and a delayed %spx snap", async (snap) => {
    rows = makeRows(4, 9414);
    await act(async () => root.render(<Harness />));
    await act(async () => scroller().dispatchEvent(new Event("scroll")));
    await flushFrames();
    expect(scroller().scrollTop).toBe(36900);
    const text = rowElement("stress-row-003")!;
    await act(async () => {
      text.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, buttons: 1, pointerType: "mouse", clientX: 100, clientY: 300 }));
      text.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, buttons: 1, pointerType: "mouse", clientX: 100, clientY: 299 }));
      text.dataset.height = "9416";
      expect(writeChatScrollPosition(scroller(), 36903)).toBe(36902);
      scroller().dispatchEvent(new Event("scroll"));
      nativeTop = 36902 - snap;
      scroller().dispatchEvent(new Event("scroll"));
    });
    expect(followTail.current).toBe(true);
    await act(async () => {
      text.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerType: "mouse" }));
      scroller().dispatchEvent(new Event("scrollend"));
    });
    expect(followTail.current).toBe(true);
    expect(scrollApi.showScrollDown).toBe(false);
  });

  it.each([0.333, 0.667])("keeps following through one post-release snap from resting gap %s", async (gap) => {
    rows = makeRows(4, 400);
    nativeEndOffset = -gap;
    await act(async () => root.render(<Harness />));
    await act(async () => scroller().dispatchEvent(new Event("scroll")));
    await flushFrames();
    const endTop = scroller().scrollTop;
    await act(async () => {
      scroller().dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -2 }));
      nativeTop -= 2;
      scroller().dispatchEvent(new Event("scroll"));
      scroller().dispatchEvent(new Event("scrollend"));
    });
    expect(followTail.current).toBe(false);
    await act(async () => {
      scroller().dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 2 }));
      nativeTop = endTop;
      scroller().dispatchEvent(new Event("scroll"));
      scroller().dispatchEvent(new Event("scrollend"));
    });
    expect(followTail.current).toBe(true);
    writtenValues = [];
    await act(async () => {
      nativeTop -= 0.668;
      scroller().dispatchEvent(new Event("scroll"));
    });
    await flushFrames();
    expect(followTail.current).toBe(true);
    expect(scrollApi.showScrollDown).toBe(false);
    expect(scroller().scrollTop).toBeCloseTo(endTop - 0.668, 8);
    expect(writtenValues).toEqual([]);
  });

  it.each([false, true].flatMap(selection => [0.25, 0.5, 0.667].map(step => ({ selection, step }))))("accumulates $step px native steps without writes, selection=$selection", async ({ selection, step }) => {
    rows = makeRows(4, 400);
    nativeEndOffset = -0.667;
    await act(async () => root.render(<Harness />));
    await act(async () => scroller().dispatchEvent(new Event("scroll")));
    await flushFrames();
    const endTop = scroller().scrollTop;
    const text = rowElement("stress-row-003")!;
    writtenValues = [];
    if (selection) await act(async () => {
      text.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, buttons: 1, pointerType: "mouse", clientX: 100, clientY: 300 }));
      text.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, buttons: 1, pointerType: "mouse", clientX: 100, clientY: 299 }));
    });
    for (let stroke = 1; stroke <= 8; stroke += 1) {
      await act(async () => {
        nativeTop -= step;
        scroller().dispatchEvent(new Event("scroll"));
      });
      await flushFrames();
      expect(followTail.current).toBe(step * stroke < 1);
      expect(scrollApi.showScrollDown).toBe(step * stroke >= 1);
      expect(scroller().scrollTop).toBeCloseTo(endTop - step * stroke, 8);
      expect(writtenValues).toEqual([]);
    }
  });

  it("keeps following after old-row eviction passively clamps the mounted end without a write", async () => {
    rows = makeRows(4, 400);
    await act(async () => root.render(<Harness />));
    await act(async () => scroller().dispatchEvent(new Event("scroll")));
    await flushFrames();
    expect(scroller().scrollTop).toBe(844);
    writtenValues = [];

    rowElement("stress-row-000")!.dataset.height = "0";
    content().parentElement!.style.minHeight = "1200px";
    nativeTop = scroller().scrollTop;
    expect(nativeTop).toBe(444);
    rows = rows.slice(1);
    await act(async () => root.render(<Harness />));
    await flushFrames();
    expect(rowElement("stress-row-000")).toBeNull();
    expect(scroller().scrollTop).toBe(444);
    expect(writtenValues).toEqual([]);

    await act(async () => scroller().dispatchEvent(new Event("scroll")));
    await flushFrames();
    expect(followTail.current).toBe(true);
    expect(scrollApi.showScrollDown).toBe(false);
    expect(scroller().scrollTop).toBe(444);
    expect(writtenValues).toEqual([]);
  });

  it("does not shake back and forth at the end when a trailing history row has a collapsing bottom margin", async () => {
    rows = makeRows(4, 400);
    trailingHistory = { height: 32.3333, marginBottom: 16 };
    await act(async () => root.render(<Harness />));
    await act(async () => scroller().dispatchEvent(new Event("scroll")));
    await flushFrames();

    expect(followTail.current).toBe(true);

    writtenValues = [];
    const positions: number[] = [scroller().scrollTop];
    for (let frame = 0; frame < 3; frame += 1) {
      await act(async () => {
        scroller().dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 60 }));
        nativeTop = Math.min(maxTop(scroller()), scroller().scrollTop + 20);
        positions.push(scroller().scrollTop);
        scroller().dispatchEvent(new Event("scroll"));
      });
      await flushFrames();
      positions.push(scroller().scrollTop);
    }
    await act(async () => scroller().dispatchEvent(new Event("scrollend")));
    await flushFrames();

    for (let index = 1; index < positions.length; index += 1) {
      expect(positions[index]).toBeGreaterThanOrEqual(positions[index - 1]);
    }
    expect(writtenValues).toEqual([]);
    expect(followTail.current).toBe(true);
    expect(scroller().scrollHeight - scroller().clientHeight - scroller().scrollTop).toBeLessThanOrEqual(1);
  });

  it("scrolls monotonically down to re-pin at the end with an unsent tail row and trailing history margin", async () => {
    rows = [
      ...makeRows(3, 400),
      { msg: { id: "phantom-tail", sourceMessageId: "phantom-tail" }, height: 400, unsent: true },
    ];
    trailingHistory = { height: 32.3333, marginBottom: 16 };
    await act(async () => root.render(<Harness />));
    await act(async () => scroller().dispatchEvent(new Event("scroll")));
    await flushFrames();

    await act(async () => {
      scroller().dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -40 }));
      nativeTop = Math.max(0, scroller().scrollTop - 40);
      scroller().dispatchEvent(new Event("scroll"));
    });
    await flushFrames();
    await act(async () => scroller().dispatchEvent(new Event("scrollend")));
    await flushFrames();
    expect(followTail.current).toBe(false);

    writtenValues = [];
    const trace: number[] = [scroller().scrollTop];
    await act(async () => {
      scroller().dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 60 }));
    });
    for (let frame = 0; frame < 6; frame += 1) {
      await act(async () => {
        nativeTop = Math.min(maxTop(scroller()), scroller().scrollTop + 10);
        trace.push(scroller().scrollTop);
        scroller().dispatchEvent(new Event("scroll"));
      });
      await flushFrames();
      trace.push(scroller().scrollTop);
    }
    await act(async () => scroller().dispatchEvent(new Event("scrollend")));
    await flushFrames();

    for (let index = 1; index < trace.length; index += 1) {
      expect(trace[index]).toBeGreaterThanOrEqual(trace[index - 1]);
    }
    expect(writtenValues).toEqual([]);
    expect(followTail.current).toBe(true);
    expect(scroller().scrollHeight - scroller().clientHeight - scroller().scrollTop).toBeLessThanOrEqual(1);
  });
});
