import { act, useMemo, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMountedChatWindow } from "./useMountedChatWindow";
import { useChatScroll, type UseChatScrollResult } from "./useChatScroll";
import { clearPersistedChatScrollState } from "./chatViewport";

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

type Row = { msg: { id: string; sourceMessageId: string }; height: number };

let rows: Row[];
let followTail = { current: true };
let userScrolling = { current: false };
let host: HTMLElement;
let root: Root;
let scrollApi: UseChatScrollResult;
let frames: Map<number, FrameRequestCallback>;
let nativeTop = 0;
let writtenValues: number[] = [];

function extent(element: HTMLElement): number {
  if (element.dataset.height) return Number(element.dataset.height);
  if (element.style.height) return Number.parseFloat(element.style.height) || 0;
  const padding = Number.parseFloat(element.style.paddingBottom) || 0;
  return Math.max(
    Number.parseFloat(element.style.minHeight) || 0,
    padding + Array.from(element.children).reduce((sum, child) => sum + extent(child as HTMLElement), 0),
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
  return Math.max(0, Math.round(extent(element)) - VIEWPORT_HEIGHT);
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
            {rows.slice(mountApi.range.start, mountApi.range.end).map(({ msg, height }) => (
              <div key={msg.id} data-chat-window-row={msg.id}>
                <div data-message-id={msg.id} data-source-message-id={msg.sourceMessageId} data-height={height}>
                  {msg.id}
                </div>
              </div>
            ))}
          </div>
          <div ref={mountApi.bottomSpacerRef} />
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
  nativeTop = 0;
  writtenValues = [];
  frames = new Map();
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
      scroller().dispatchEvent(new Event("touchstart", { bubbles: true }));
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

  it("keeps tail following when an upward wheel gesture settles without moving the transcript", async () => {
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

    expect(followTail.current).toBe(true);
    expect(scroller().scrollTop).toBeGreaterThan(startTop);
    expect(scroller().scrollHeight - scroller().clientHeight - scroller().scrollTop).toBe(0);
  });
});
