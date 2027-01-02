import { act, useLayoutEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lockPendingChatImage } from "@codeterm/chat-ui";
import { chatNativeScrollTop } from "./chatViewport";
import { quietChatRowEstimate, useMountedChatWindow } from "./useMountedChatWindow";
import type { ToolEvent } from "@codeterm/chat-core";

it("estimates folded correspondence at the shared desktop and touch row heights", () => {
  expect(quietChatRowEstimate({ msg: { id: "opaque", inboundKind: "tab" } }, false)).toBe(32);
  expect(quietChatRowEstimate({ msg: { id: "opaque", inboundKind: "mesh" } }, true)).toBe(44);
  expect(quietChatRowEstimate({ msg: { id: "prose" } }, false)).toBeUndefined();
  const event: ToolEvent = { id: "summary", kind: "edit", phase: "call", status: "success", summary: "", fileChangeSummary: true,
    message: { id: "summary", type: "tool_call", content: "" } };
  for (const quietEvent of [event, { ...event, fileChangeSummary: false, agents: { agents: [], messages: [] } }]) {
    const row = { msg: { id: quietEvent.id }, item: { kind: "tool" as const, event: quietEvent } };
    expect(quietChatRowEstimate(row, false)).toBe(32);
    expect(quietChatRowEstimate(row, true)).toBe(44);
  }
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let viewportHeight = 300;
const rows = Array.from({ length: 60 }, (_, index) => ({ msg: { id: `m${index}` } }));
const heights = new Map(rows.map(({ msg }) => [msg.id, 100]));
const imageExtraHeights = new Map<string, number>();
const rowImages = new Map<string, string>();
const unsentIds = new Set<string>();
let host: HTMLElement;
let root: Root;
let api: ReturnType<typeof useMountedChatWindow>;
let scroller: HTMLDivElement | null = null;
let scrollTop = 3000;
let writes = 0;
let floorScrollTop = false;
let integerResizeObserver = false;
const userScrolling = { current: true };
const followTailRef = { current: false };

function extent(element: Element): number {
  const html = element as HTMLElement;
  if (html.tagName === "IMG") {
    if (html.dataset.chatImgPending === "pending") return Number.parseFloat(html.style.height) || 0;
    const rowId = html.closest<HTMLElement>("[data-chat-window-row]")?.dataset.chatWindowRow;
    return rowId ? (imageExtraHeights.get(rowId) ?? 0) : 0;
  }
  if (html.dataset.chatWindowRow) {
    const id = html.dataset.chatWindowRow;
    const base = heights.get(id) ?? 0;
    const img = html.querySelector<HTMLImageElement>("img");
    if (!img) return base;
    // Mirrors Blink: while data-chat-img-pending="pending" locks style.height, IHDR bytes cannot expand the row;
    // once unlocked on load (or reserved via cached aspect-ratio), the image contributes its decoded height.
    return base + extent(img);
  }
  if (html.style.height) return Number.parseFloat(html.style.height) || 0;
  return Math.max(Number.parseFloat(html.style.minHeight) || 0,
    Array.from(element.children).reduce((sum, child) => sum + extent(child), 0));
}

function contentTop(element: Element): number {
  const parent = element.parentElement;
  if (!parent || element === scroller) return 0;
  let top = contentTop(parent);
  for (const sibling of Array.from(parent.children)) {
    if (sibling === element) break;
    top += extent(sibling);
  }
  return top + Number(element instanceof HTMLElement ? element.style.transform.match(/translateY\((-?[\d.]+)px\)/)?.[1] ?? 0 : 0);
}

let observers: FakeResizeObserver[] = [];
let observeCalls = new Map<Element, number>();
class FakeResizeObserver {
  private readonly targets = new Set<Element>();
  constructor(private readonly callback: ResizeObserverCallback) { observers.push(this); }
  observe(target: Element) { this.targets.add(target); observeCalls.set(target, (observeCalls.get(target) ?? 0) + 1); }
  unobserve(target: Element) { this.targets.delete(target); }
  disconnect() { this.targets.clear(); }
  deliver(changed: readonly Element[]) {
    const entries = changed.filter((target) => this.targets.has(target))
      .map((target) => {
        const height = extent(target);
        return { target, borderBoxSize: [{ blockSize: integerResizeObserver ? Math.round(height) : height, inlineSize: 0 }] };
      });
    if (entries.length) this.callback(entries as unknown as ResizeObserverEntry[], this as unknown as ResizeObserver);
  }
}
let frames: FrameRequestCallback[] = [];
const scrollTo = (top: number) => act(async () => {
  scrollTop = Math.max(0, Math.min(top, extent(scroller!) - viewportHeight));
  scroller!.dispatchEvent(new Event("scroll"));
  const callbacks = frames.splice(0);
  for (const callback of callbacks) callback(0);
});
// The browser reports a resized row after layout and before paint.
const resize = (...changed: Element[]) => act(() => { for (const observer of observers) observer.deliver(changed); });

// Unframed DOM media exercises viewport correction independently of fixed preview frames.
function DynamicImage({ src, alt }: { src: string | undefined; alt: string }) {
  const image = useRef<HTMLImageElement>(null);
  useLayoutEffect(() => { if (image.current) lockPendingChatImage(image.current); }, [src]);
  return <img ref={image} src={src} alt={alt} />;
}

function Harness({ list = rows, prefixHeight = 0 }: { list?: typeof rows; prefixHeight?: number }) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  api = useMountedChatWindow({ rows: list, scrollRef, active: true, followTailRef, sessionKey: "drift",
    prependVersion: list[0]?.msg.id, userScrollingRef: userScrolling });
  return <div ref={(element) => {
    scrollRef.current = element;
    scroller = element;
    if (!element || Object.prototype.hasOwnProperty.call(element, "scrollTop")) return;
    Object.defineProperties(element, {
      clientHeight: { configurable: true, get: () => viewportHeight },
      scrollHeight: { configurable: true, get: () => Math.max(viewportHeight, extent(element)) },
      scrollTop: { configurable: true, get: () => {
        scrollTop = Math.max(0, Math.min(scrollTop, extent(element) - viewportHeight));
        return scrollTop;
      }, set: (value: number) => {
        writes++;
        const applied = floorScrollTop ? Math.floor(value) : value;
        scrollTop = Math.max(0, Math.min(applied, extent(element) - viewportHeight));
      } },
    });
  }}>
    <div ref={api.extentGuardRef}><div ref={api.contentRef} data-testid="natural-content">
    {prefixHeight > 0 && <div data-testid="prefix" style={{ height: prefixHeight }} />}
    <div ref={api.topSpacerRef} data-testid="spacer" />
    <div ref={api.rowsRef}>
    {list.slice(api.range.start, api.range.end).map(({ msg }) => (
      <div key={msg.id} data-chat-window-row={msg.id} data-chat-unsent={unsentIds.has(msg.id) ? "" : undefined}>
        {rowImages.has(msg.id) && <DynamicImage src={rowImages.get(msg.id)} alt={msg.id} />}
      </div>
    ))}
    </div>
    <div ref={api.bottomSpacerRef} />
    </div></div>
  </div>;
}

const spacer = () => host.querySelector<HTMLElement>('[data-testid="spacer"]')!;
const mountedRows = () => Array.from(host.querySelectorAll<HTMLElement>("[data-chat-window-row]"));

let onRectRead: ((element: HTMLElement) => void) | null = null;
beforeEach(() => {
  viewportHeight = 300;
  scrollTop = 3000;
  writes = 0;
  floorScrollTop = false;
  integerResizeObserver = false;
  onRectRead = null;
  userScrolling.current = true;
  for (const { msg } of rows) heights.set(msg.id, 100);
  imageExtraHeights.clear();
  rowImages.clear();
  unsentIds.clear();
  observers = [];
  observeCalls = new Map();
  frames = [];
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => { frames.push(callback); return frames.length; });
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    onRectRead?.(this);
    const top = this === scroller ? 0 : contentTop(this) - (scroller?.scrollTop ?? scrollTop);
    const height = this === scroller ? viewportHeight : extent(this);
    return { top, bottom: top + height, height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("useMountedChatWindow spacer drift", () => {
  it("replays frame 4494 through a native step and a shrinking commit", async () => {
    viewportHeight = 1200;
    userScrolling.current = false;
    const list = ["before", "long-666", "after"].map(id => ({ msg: { id } }));
    heights.set("before", 147);
    heights.set("long-666", 79.94);
    heights.set("after", 375.06);
    await act(async () => root.render(<Harness list={list} prefixHeight={1871} />));
    followTailRef.current = false;
    await scrollTo(1273);
    const row = mountedRows().find(element => element.dataset.chatWindowRow === "long-666")!;
    expect(row.getBoundingClientRect().top).toBe(745);
    const before = chatNativeScrollTop(scroller!);

    userScrolling.current = true;
    await act(async () => {
      scrollTop = 1224;
      scroller!.dispatchEvent(new Event("scroll"));
      root.render(<Harness list={list} prefixHeight={1170} />);
    });
    const naturalContent = host.querySelector<HTMLElement>('[data-testid="natural-content"]')!;
    expect(extent(naturalContent) - viewportHeight).toBeLessThan(1224);
    expect(chatNativeScrollTop(scroller!) - before).toBe(-49);
    expect(row.getBoundingClientRect().top).toBe(794);
  });

  it("drops the temporary extent as soon as the real bottom contracts", async () => {
    viewportHeight = 500;
    userScrolling.current = false;
    const list = ["before", "after"].map(id => ({ msg: { id } }));
    heights.set("before", 900);
    heights.set("after", 500);
    await act(async () => root.render(<Harness list={list} />));
    followTailRef.current = false;
    await scrollTo(850);
    const nativeTop = chatNativeScrollTop(scroller!);

    heights.set("after", 350);
    resize(mountedRows()[1]);
    expect(scroller!.scrollHeight).toBe(1250);
    expect(scroller!.scrollTop).toBe(750);
    expect(chatNativeScrollTop(scroller!)).toBe(nativeTop);

    act(() => { api.finishLayoutGesture(); });
    expect(scroller!.scrollHeight).toBe(1250);
    expect(scroller!.scrollTop).toBe(750);
  });

  it("keeps a selection in place when its row spans both viewport edges", async () => {
    userScrolling.current = false;
    const list = [{ msg: { id: "tall" } }];
    heights.set("tall", 1000);
    await act(async () => root.render(<Harness list={list} />));
    followTailRef.current = false;
    await scrollTo(200);
    writes = 0;

    act(() => { api.applyViewportIntent({ kind: "reveal", element: mountedRows()[0], alignment: "nearest" }); });
    expect(scroller!.scrollTop).toBe(200);
    expect(writes).toBe(0);
  });

  it("preserves an overscan row when the only visible row is replaced by a prepend", async () => {
    const list = ["before", "retained", "after"].map(id => ({ msg: { id } }));
    heights.set("before", 800);
    heights.set("retained", 100);
    heights.set("after", 400);
    heights.set("older", 1100);
    userScrolling.current = false;
    await act(async () => root.render(<Harness list={list} />));
    followTailRef.current = false;
    await scrollTo(200);
    const retained = mountedRows().find(element => element.dataset.chatWindowRow === "retained")!;
    const before = retained.getBoundingClientRect().top;
    expect(before).toBeGreaterThan(viewportHeight);

    userScrolling.current = true;
    await act(async () => root.render(<Harness list={[{ msg: { id: "older" } }, ...list.slice(1)]} />));
    expect(retained.isConnected).toBe(true);
    expect(retained.getBoundingClientRect().top).toBe(before);
  });

  it("holds the shared row when a top-spacer correction exceeds an upward touch frame", async () => {
    heights.set("m0", 500);
    userScrolling.current = false;
    await act(async () => root.render(<Harness prefixHeight={103} />));
    followTailRef.current = false;
    await scrollTo(409);
    const leading = mountedRows().find(row => row.dataset.chatWindowRow === "m0")!;
    const anchor = mountedRows().find(row => row.dataset.chatWindowRow === "m1")!;
    const before = anchor.getBoundingClientRect().top;
    expect(api.range.top).toBe(0);
    expect(before).toBe(194);

    userScrolling.current = true;
    writes = 0;
    heights.set("m0", 36);
    resize(leading);
    expect(Number.parseFloat(spacer().style.height)).toBe(464);
    expect(anchor.getBoundingClientRect().top).toBe(before);

    await scrollTo(370);
    expect(anchor.getBoundingClientRect().top).toBe(before + 39);
    expect(scroller!.scrollTop).toBe(1);
    expect(writes).toBe(1);
  });

  it("compensates a shrinking prefix before a scroll frame can replace the visible anchor", async () => {
    userScrolling.current = false;
    await act(async () => root.render(<Harness prefixHeight={656} />));
    followTailRef.current = false;
    await scrollTo(3000);
    const anchor = mountedRows().find(row => row.getBoundingClientRect().top <= 0 && row.getBoundingClientRect().bottom > 0)!;
    const before = anchor.getBoundingClientRect().top;
    const prefix = host.querySelector<HTMLElement>('[data-testid="prefix"]')!;
    userScrolling.current = true;
    writes = 0;
    prefix.style.height = "0px";
    await scrollTo(2955);
    expect(anchor.isConnected).toBe(true);
    expect(anchor.getBoundingClientRect().top).toBe(before + 45);
    resize(prefix);
    expect(anchor.getBoundingClientRect().top).toBe(before + 45);
    expect(writes).toBe(0);
  });

  it("holds a growing row beyond spacer exhaustion without touching native scrollTop", async () => {
    userScrolling.current = false;
    await act(async () => root.render(<Harness />));
    const [, second] = mountedRows();
    followTailRef.current = false;
    await scrollTo(contentTop(second) + 10);
    const measured = mountedRows();
    const anchor = measured.find(row => row.getBoundingClientRect().top <= 0 && row.getBoundingClientRect().bottom > 0)!;
    const changed = measured[0];
    expect(changed).not.toBe(anchor);
    const anchorId = anchor.dataset.chatWindowRow;
    const before = anchor.getBoundingClientRect().top;
    const base = api.range.top;
    userScrolling.current = true;
    heights.set(changed.dataset.chatWindowRow!, 100 + base + 500);
    await act(async () => root.render(<Harness />));
    resize(changed);
    expect(writes).toBe(0);
    expect(Number.parseFloat(spacer().style.height)).toBe(0);
    const retained = host.querySelector<HTMLElement>(`[data-chat-window-row="${anchorId}"]`)!;
    expect(retained.getBoundingClientRect().top).toBe(before);
    userScrolling.current = false;
    act(() => api.finishLayoutGesture());
    expect(retained.getBoundingClientRect().top).toBe(before);
    expect(writes).toBe(1);
    const topAfterLayout = scrollTop;
    act(() => api.finishLayoutGesture());
    expect(scrollTop).toBe(topAfterLayout);
  });
  it("holds the viewport through a mid-gesture shift above it and releases it as a scroll delta", async () => {
    userScrolling.current = false;
    await act(async () => root.render(<Harness />));
    const [, second] = mountedRows();
    followTailRef.current = false;
    await scrollTo(contentTop(second) + 10);
    expect(Number.parseFloat(spacer().style.height)).toBe(api.range.top);
    const [first] = mountedRows();
    expect(first.getBoundingClientRect().bottom).toBeLessThanOrEqual(0);
    const anchor = mountedRows().find(row => row.getBoundingClientRect().top <= 0 && row.getBoundingClientRect().bottom > 0)!;
    const before = anchor.getBoundingClientRect().top;

    userScrolling.current = true;
    heights.set(first.dataset.chatWindowRow!, 40);
    await act(async () => root.render(<Harness />));
    resize(first);
    expect(anchor.getBoundingClientRect().top).toBe(before);
    expect(writes).toBe(0);

    userScrolling.current = false;
    const topBeforeFold = scrollTop;
    act(() => api.finishLayoutGesture());
    expect(scrollTop).toBeLessThan(topBeforeFold);
    expect(anchor.getBoundingClientRect().top).toBe(before);
    expect(Number.parseFloat(spacer().style.height)).toBe(api.range.top);
    userScrolling.current = true;
    await scrollTo(scrollTop - 5);
    expect(anchor.getBoundingClientRect().top).toBe(before + 5);
    userScrolling.current = false;
    const topAfterLayout = scrollTop;
    act(() => api.finishLayoutGesture());
    expect(scrollTop).toBe(topAfterLayout);
  });

  it("keeps one observer across transcript updates and observes each mounted row once", async () => {
    userScrolling.current = false;
    await act(async () => root.render(<Harness />));
    await act(async () => root.render(<Harness list={[...rows]} />));
    await act(async () => root.render(<Harness list={[...rows]} />));
    expect(observers).toHaveLength(1);
    const counts = mountedRows().map((row) => observeCalls.get(row));
    expect(counts.length).toBeGreaterThan(0);
    expect(counts.every((count) => count === 1)).toBe(true);
  });
  it("keeps the visible row fixed through an idle resize", async () => {
    userScrolling.current = false;
    await act(async () => root.render(<Harness />));
    const [, second] = mountedRows();
    followTailRef.current = false;
    await scrollTo(contentTop(second) + 10);
    const [first] = mountedRows();
    const anchor = mountedRows()[1];
    const before = anchor.getBoundingClientRect().top;
    heights.set(first.dataset.chatWindowRow!, 40);
    await act(async () => root.render(<Harness />));
    resize(first);
    expect(Number.parseFloat(spacer().style.height)).toBe(api.range.top);
    expect(anchor.getBoundingClientRect().top).toBe(before);
    const topAfterLayout = scrollTop;
    act(() => api.finishLayoutGesture());
    expect(scrollTop).toBe(topAfterLayout);
  });

  it("mounts the start of history when an owned gesture reaches scrollTop 0 after positive drift", async () => {
    // Rows 0..19 are shorter (40px) than the 120px estimate so scrolling up accumulates positive drift.
    for (let index = 0; index < 20; index++) heights.set(`m${index}`, 40);
    userScrolling.current = false;
    scrollTop = 3600;
    await act(async () => root.render(<Harness />));
    followTailRef.current = false;
    await scrollTo(3600);
    writes = 0;

    // Begin an owned drag/Home upward toward the top of the window.
    userScrolling.current = true;
    for (const travel of [1200, 1000, 700, 500, 200]) {
      const nextTop = Math.max(0, scrollTop - travel);
      await scrollTo(nextTop);
      const visible = mountedRows().filter((row) => {
        const rect = row.getBoundingClientRect();
        return rect.bottom > 0 && rect.top < viewportHeight;
      });
      expect(
        visible.length,
        `nextTop=${nextTop} start=${api.range.start} top=${api.range.top} spacer=${spacer().style.height} firstTop=${mountedRows()[0]?.getBoundingClientRect().top}`,
      ).toBeGreaterThan(0);
    }

    expect(api.range.start).toBe(0);
    expect(mountedRows()[0]?.dataset.chatWindowRow).toBe("m0");
    expect(mountedRows()[0]?.getBoundingClientRect().top).toBe(0);
    expect(Number.parseFloat(spacer().style.height)).toBe(0);
    expect(scrollTop).toBe(0);

    userScrolling.current = false;
    const topAfterLayout = scrollTop;
    act(() => api.finishLayoutGesture());
    expect(scrollTop).toBe(topAfterLayout);
  });

  it("accumulates no phantom negative drift when an owned downward scroll mounts shorter unmeasured rows", async () => {
    for (let index = 0; index < rows.length; index++) heights.set(`m${index}`, index < 20 ? 100 : 40);
    userScrolling.current = false;
    scrollTop = 0;
    await act(async () => root.render(<Harness />));
    followTailRef.current = false;
    await scrollTo(0);
    writes = 0;

    userScrolling.current = true;
    for (const nextTop of [800, 1600, 2400, 3200]) {
      await scrollTo(nextTop);
    }
    expect(writes).toBe(0);
    userScrolling.current = false;
    const topAfterLayout = scrollTop;
    act(() => api.finishLayoutGesture());
    expect(scrollTop).toBe(topAfterLayout);
  });

  it("keeps the mounted window ahead of a fast upward flick", async () => {
    for (let index = 0; index < 30; index++) heights.set(`m${index}`, 40);
    userScrolling.current = false;
    scrollTop = 4200;
    await act(async () => root.render(<Harness />));
    followTailRef.current = false;
    await scrollTo(4200);
    writes = 0;
    frames = [];

    // Fast upward flick (~500 px/frame): each scroll commits on its next frame, and every committed frame is full.
    userScrolling.current = true;
    for (let frame = 0; frame < 9 && scrollTop > 0; frame++) {
      const nextTop = Math.max(0, scrollTop - 500);
      await scrollTo(nextTop);
      const visible = mountedRows().filter((row) => {
        const rect = row.getBoundingClientRect();
        return rect.bottom > 0 && rect.top < viewportHeight;
      });
      expect(visible.length, `nextTop=${nextTop}`).toBeGreaterThan(0);
      expect(visible[0].getBoundingClientRect().top, `top edge at nextTop=${nextTop}`).toBeLessThanOrEqual(0);
    }

    expect(api.range.start).toBe(0);
    expect(mountedRows()[0]?.dataset.chatWindowRow).toBe("m0");
    expect(mountedRows()[0]?.getBoundingClientRect().top).toBe(0);
    expect(Number.parseFloat(spacer().style.height)).toBe(0);
    expect(scrollTop).toBe(0);
  });

  it("keeps enough scrollable extent while mounting shorter rows above near the bottom", async () => {
    for (let index = 0; index < 45; index++) heights.set(`m${index}`, 40);
    for (let index = 45; index < rows.length; index++) heights.set(`m${index}`, 120);
    userScrolling.current = false;
    followTailRef.current = true;
    await act(async () => root.render(<Harness />));
    const bottomScrollHeight = scroller!.scrollHeight;
    scrollTop = bottomScrollHeight - viewportHeight;
    followTailRef.current = false;
    await scrollTo(scrollTop);
    writes = 0;

    // Track minimum scrollHeight observed during layout reads while scrolling slowly up from near the bottom.
    let minScrollHeight = scroller!.scrollHeight;
    onRectRead = () => {
      if (scroller) minScrollHeight = Math.min(minScrollHeight, extent(scroller));
    };

    userScrolling.current = true;
    const anchor = mountedRows().find((row) => row.getBoundingClientRect().top <= 0 && row.getBoundingClientRect().bottom > 0)!;
    const anchorId = anchor.dataset.chatWindowRow!;
    const beforeTop = anchor.getBoundingClientRect().top;
    // Scroll up 60px so overscan mounts shorter 40px rows above while scrollTop is still very close to the bottom.
    await scrollTo(scrollTop - 60);

    expect(minScrollHeight).toBeGreaterThanOrEqual(bottomScrollHeight - 60);
    expect(writes).toBe(0);
    const retained = host.querySelector<HTMLElement>(`[data-chat-window-row="${anchorId}"]`)!;
    expect(retained.getBoundingClientRect().top).toBe(beforeTop + 60);
  });

  it("skips row getBoundingClientRect reads during pinned streaming and still anchors cleanly on first scroll up", async () => {
    for (let index = 0; index < 45; index++) heights.set(`m${index}`, 40);
    for (let index = 45; index < rows.length; index++) heights.set(`m${index}`, 120);
    userScrolling.current = false;
    followTailRef.current = true;
    await act(async () => root.render(<Harness />));

    let rectReads = 0;
    onRectRead = element => { if (element.dataset.chatWindowRow) rectReads += 1; };

    // Stream 20 height growths on the tail row while pinned (plus syncViewport from scroll-to-bottom writes).
    const tailRow = mountedRows()[mountedRows().length - 1]!;
    const tailId = tailRow.dataset.chatWindowRow!;
    for (let chunk = 1; chunk <= 20; chunk++) {
      heights.set(tailId, 120 + chunk * 12);
      resize(tailRow);
      act(() => { api.syncViewport(); });
    }
    // Late image growth above while pinned must also avoid row/spacer rect reads.
    const aboveRow = mountedRows()[1]!;
    heights.set(aboveRow.dataset.chatWindowRow!, 420);
    resize(aboveRow);
    act(() => { api.syncViewport(); });

    expect(rectReads).toBe(0);

    // First scroll up directly after pinned streaming must capture a fresh anchor and keep the view steady without jumping.
    onRectRead = null;
    const bottomScrollHeight = scroller!.scrollHeight;
    scrollTop = bottomScrollHeight - viewportHeight;
    userScrolling.current = true;
    followTailRef.current = false;
    writes = 0;
    const targetAnchor = mountedRows().find((row) => row.getBoundingClientRect().top <= 0 && row.getBoundingClientRect().bottom > 0)!;
    const targetAnchorId = targetAnchor.dataset.chatWindowRow!;
    const topBeforeScroll = targetAnchor.getBoundingClientRect().top;
    await scrollTo(scrollTop - 60);

    expect(writes).toBe(0);
    const retained = host.querySelector<HTMLElement>(`[data-chat-window-row="${targetAnchorId}"]`)!;
    expect(retained.getBoundingClientRect().top).toBe(topBeforeScroll + 60);
  });

  it("compensates idle image growth above the anchor on load before rAF or ResizeObserver", async () => {
    viewportHeight = 700;
    userScrolling.current = false;
    heights.set("m0", 305);
    heights.set("m1", 108);
    heights.set("m2", 450);
    heights.set("m3", 100);
    scrollTop = 0;
    await act(async () => root.render(<Harness />));
    followTailRef.current = false;
    await scrollTo(520);

    const above = mountedRows().find((row) => row.dataset.chatWindowRow === "m0")!;
    const reader = mountedRows().find((row) => row.dataset.chatWindowRow === "m3")!;
    expect(api.range.start).toBe(0);
    expect(above.getBoundingClientRect().bottom).toBeLessThan(0);
    const beforeTop = reader.getBoundingClientRect().top;
    expect(beforeTop).toBe(343);

    const img = document.createElement("img");
    above.appendChild(img);
    frames = [];
    heights.set("m0", 864);
    act(() => { img.dispatchEvent(new Event("load")); });

    // Already compensated before any rAF callback or ResizeObserver delivery runs.
    expect(reader.getBoundingClientRect().top).toBe(beforeTop);
    expect(scroller!.scrollTop).toBe(520 + (864 - 305));

    resize(above);
    expect(reader.getBoundingClientRect().top).toBe(beforeTop);
    expect(scroller!.scrollTop).toBe(520 + (864 - 305));
  });

  it("holds the reading row through delayed image load during a slow upward scroll step", async () => {
    viewportHeight = 900;
    userScrolling.current = false;
    scrollTop = 4500;
    await act(async () => root.render(<Harness />));
    followTailRef.current = false;
    await scrollTo(4500);

    const above = mountedRows()[1]!;
    const aboveId = above.dataset.chatWindowRow!;
    expect(above.getBoundingClientRect().bottom).toBeLessThan(0);
    const reader = mountedRows().find((row) => row.getBoundingClientRect().top >= 0 && row.getBoundingClientRect().top < viewportHeight)!;
    const readerId = reader.dataset.chatWindowRow!;
    const beforeTop = reader.getBoundingClientRect().top;

    const img = document.createElement("img");
    above.appendChild(img);
    userScrolling.current = true;
    writes = 0;

    // Delayed tall image (+675px) finishes loading during an owned upward step before rAF/ResizeObserver.
    heights.set(aboveId, 775);
    act(() => { img.dispatchEvent(new Event("load")); });
    expect(host.querySelector<HTMLElement>(`[data-chat-window-row="${readerId}"]`)!.getBoundingClientRect().top).toBe(beforeTop);
    expect(writes).toBe(0);

    await scrollTo(scrollTop - 56);
    expect(host.querySelector<HTMLElement>(`[data-chat-window-row="${readerId}"]`)!.getBoundingClientRect().top).toBe(beforeTop + 56);
    expect(writes).toBe(0);

    resize(above);
    expect(host.querySelector<HTMLElement>(`[data-chat-window-row="${readerId}"]`)!.getBoundingClientRect().top).toBe(beforeTop + 56);
    expect(writes).toBe(0);

    userScrolling.current = false;
    act(() => { api.finishLayoutGesture(); });
    expect(host.querySelector<HTMLElement>(`[data-chat-window-row="${readerId}"]`)!.getBoundingClientRect().top).toBe(beforeTop + 56);
    expect(writes).toBe(1);
  });

  it("compensates same-frame growth above the prior viewport top when an upward scroll crosses that row", async () => {
    viewportHeight = 500;
    userScrolling.current = false;
    scrollTop = 2500;
    await act(async () => root.render(<Harness />));
    followTailRef.current = false;
    await scrollTo(2500);

    const target = mountedRows().find((row) => row.getBoundingClientRect().top >= 0)!;
    const straddlingId = target.dataset.chatWindowRow!;
    const startTop = contentTop(target) + 20;
    await scrollTo(startTop);

    const straddling = host.querySelector<HTMLElement>(`[data-chat-window-row="${straddlingId}"]`)!;
    expect(straddling.getBoundingClientRect().top).toBe(-20);
    expect(straddling.getBoundingClientRect().bottom).toBe(80);
    const reader = mountedRows().find((row) => row.getBoundingClientRect().top >= 0)!;
    const readerId = reader.dataset.chatWindowRow!;
    const beforeReaderTop = reader.getBoundingClientRect().top;

    userScrolling.current = true;
    writes = 0;
    frames = [];
    // Row above before.scrollTop grows +628px in the same frame an upward step (-56px) crosses its top edge.
    heights.set(straddlingId, 728);
    await act(async () => {
      scrollTop = startTop - 56;
      scroller!.dispatchEvent(new Event("scroll"));
    });

    // Compensated synchronously on scroll before rAF or ResizeObserver runs.
    expect(host.querySelector<HTMLElement>(`[data-chat-window-row="${readerId}"]`)!.getBoundingClientRect().top).toBe(beforeReaderTop + 56);
    expect(writes).toBe(0);

    await act(async () => {
      const callbacks = frames.splice(0);
      for (const callback of callbacks) callback(0);
    });
    resize(straddling);
    expect(host.querySelector<HTMLElement>(`[data-chat-window-row="${readerId}"]`)!.getBoundingClientRect().top).toBe(beforeReaderTop + 56);

    userScrolling.current = false;
    act(() => { api.finishLayoutGesture(); });
    expect(host.querySelector<HTMLElement>(`[data-chat-window-row="${readerId}"]`)!.getBoundingClientRect().top).toBe(beforeReaderTop + 56);
  });

  it("holds newly mounted images during desktop wheel paging after Home then End with zero reversals", async () => {
    viewportHeight = 900;
    const longRows = Array.from({ length: 220 }, (_, index) => ({ msg: { id: `stress-row-${String(index).padStart(3, "0")}` } }));
    for (const { msg } of longRows) heights.set(msg.id, 110);
    rowImages.set("stress-row-126", "/qa-stress-assets/126.png");
    userScrolling.current = false;
    followTailRef.current = true;
    await act(async () => root.render(<Harness list={longRows} />));

    // Home -> End, leaving middle rows 041..179 unmounted until wheel paging reaches them.
    await act(async () => { api.jumpToTop(false); });
    await act(async () => { api.applyViewportIntent({ kind: "start" }); });
    expect(api.range.start).toBe(0);
    await act(async () => { api.jumpToTail(); });
    await act(async () => { api.applyViewportIntent({ kind: "tail" }); });
    expect(host.querySelector('[data-chat-window-row="stress-row-126"]')).toBeNull();

    followTailRef.current = false;
    userScrolling.current = true;
    const stepPx = Math.round(viewportHeight * 0.68);
    // Wheel up until row 126 mounts above row 130.
    while (!host.querySelector('[data-chat-window-row="stress-row-126"]') && scrollTop > 0) {
      await scrollTo(Math.max(0, scrollTop - stepPx));
    }
    const row126 = host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-126"]')!;
    const img126 = row126.querySelector<HTMLImageElement>("img")!;
    expect(img126.dataset.chatImgPending).toBe("pending");
    expect(img126.style.height).toBe("0px");

    // Pick a visible row below row 126 (e.g. row 130 or first visible row below 126).
    const reader = mountedRows().find((row) => row.getBoundingClientRect().top >= 0 && row.getBoundingClientRect().top < viewportHeight && Number(row.dataset.chatWindowRow!.slice(-3)) > 126)!;
    const readerId = reader.dataset.chatWindowRow!;
    const beforeTop = reader.getBoundingClientRect().top;
    const beforeHeight = scroller!.scrollHeight;

    // Simulate Blink parsing IHDR (+615px) before firing load: pending height:0px prevents any uncompensated jump.
    imageExtraHeights.set("stress-row-126", 615);
    expect(host.querySelector<HTMLElement>(`[data-chat-window-row="${readerId}"]`)!.getBoundingClientRect().top).toBe(beforeTop);
    expect(scroller!.scrollHeight).toBe(beforeHeight);

    // Load fires: capture-phase listener unlocks the image and compensates in the same turn, with zero reversal.
    Object.defineProperties(img126, {
      naturalWidth: { configurable: true, value: 2200 },
      naturalHeight: { configurable: true, value: 1200 },
      complete: { configurable: true, value: true },
    });
    writes = 0;
    act(() => { img126.dispatchEvent(new Event("load")); });
    expect(img126.dataset.chatImgPending).toBeUndefined();
    expect(img126.style.height).toBe("");
    expect(host.querySelector<HTMLElement>(`[data-chat-window-row="${readerId}"]`)!.getBoundingClientRect().top).toBe(beforeTop);
    expect(writes).toBe(0);

    // Subsequent upward wheel step moves monotonically with zero reversal, and gesture end folds cleanly.
    await scrollTo(Math.max(0, scrollTop - stepPx));
    expect(host.querySelector<HTMLElement>(`[data-chat-window-row="${readerId}"]`)!.getBoundingClientRect().top).toBe(beforeTop + stepPx);
    userScrolling.current = false;
    act(() => { api.finishLayoutGesture(); });
    expect(host.querySelector<HTMLElement>(`[data-chat-window-row="${readerId}"]`)!.getBoundingClientRect().top).toBe(beforeTop + stepPx);
  });

  it("holds visible row 004 at base 0 when image 002 grows during active touch momentum, including reaching scrollTop 0", async () => {
    viewportHeight = 844;
    const phoneRows = Array.from({ length: 60 }, (_, index) => ({ msg: { id: `stress-row-${String(index).padStart(3, "0")}` } }));
    for (const { msg } of phoneRows) heights.set(msg.id, 120);
    heights.set("stress-row-000", 260);
    heights.set("stress-row-001", 90);
    heights.set("stress-row-002", 305);
    heights.set("stress-row-003", 90);
    heights.set("stress-row-004", 200);
    userScrolling.current = false;
    scrollTop = 0;
    await act(async () => root.render(<Harness list={phoneRows} />));
    followTailRef.current = false;
    await scrollTo(700);

    const row002 = host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-002"]')!;
    const row004 = host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-004"]')!;
    expect(api.range.start).toBe(0);
    expect(row002.getBoundingClientRect().bottom).toBeLessThan(0);
    const beforeTop = row004.getBoundingClientRect().top;

    // Active touch momentum when delayed image 002 grows from 305px to 864px (+559px).
    const img = document.createElement("img");
    row002.appendChild(img);
    userScrolling.current = true;
    writes = 0;
    heights.set("stress-row-002", 864);
    act(() => { img.dispatchEvent(new Event("load")); });

    expect(row004.getBoundingClientRect().top).toBe(beforeTop);
    expect(writes).toBe(0);

    // Upward momentum continues all the way to scrollTop 0: negative translation must fold into scrollTop, not drop.
    await scrollTo(0);
    expect(row004.getBoundingClientRect().top).toBe(beforeTop + 700);
    expect(scroller!.scrollTop).toBe(559);

    userScrolling.current = false;
    act(() => { api.finishLayoutGesture(); });
    expect(row004.getBoundingClientRect().top).toBe(beforeTop + 700);
    expect(scroller!.scrollTop).toBe(559);
  });

  it("holds detached phone row 205 within 0px when a streaming delta appends below the viewport", async () => {
    viewportHeight = 844;
    const phoneRows = Array.from({ length: 220 }, (_, index) => ({ msg: { id: `stress-row-${String(index).padStart(3, "0")}` } }));
    for (const { msg } of phoneRows) heights.set(msg.id, 140);
    userScrolling.current = false;
    followTailRef.current = true;
    await act(async () => root.render(<Harness list={phoneRows} />));
    followTailRef.current = false;

    // Walk up from the tail until stress-row-205 is mounted and position it 50px below the top edge.
    await scrollTo(scroller!.scrollHeight - viewportHeight);
    while (!host.querySelector('[data-chat-window-row="stress-row-205"]') && scrollTop > 0) {
      await scrollTo(Math.max(0, scrollTop - 400));
    }
    const mounted205 = host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-205"]')!;
    await scrollTo(scrollTop + mounted205.getBoundingClientRect().top - 50);
    const row205 = host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-205"]')!;
    const beforeTop = row205.getBoundingClientRect().top;
    expect(beforeTop).toBe(50);

    // Append a live streaming message below the viewport while detached.
    heights.set("STRESS-LIVE-1", 110);
    const nextRows = [...phoneRows, { msg: { id: "STRESS-LIVE-1" } }];
    await act(async () => root.render(<Harness list={nextRows} />));
    const afterTop = host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-205"]')!.getBoundingClientRect().top;
    expect(Math.abs(afterTop - beforeTop)).toBeLessThanOrEqual(2);
  });

  it("locks direct DOM img.src mutations above desktop reader so stroke-3 IHDR never causes a reverse frame", async () => {
    viewportHeight = 900;
    const longRows = Array.from({ length: 220 }, (_, index) => ({ msg: { id: `stress-row-${String(index).padStart(3, "0")}` } }));
    for (const { msg } of longRows) heights.set(msg.id, 110);
    rowImages.set("stress-row-210", "/qa-stress-assets/210.png");
    imageExtraHeights.set("stress-row-210", 418.9);
    userScrolling.current = false;
    followTailRef.current = true;
    await act(async () => root.render(<Harness list={longRows} />));

    // Initial load of 210.png settles cleanly at 418.9px before slow reading begins.
    const row210 = host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-210"]')!;
    const img210 = row210.querySelector<HTMLImageElement>("img")!;
    Object.defineProperties(img210, {
      naturalWidth: { configurable: true, value: 2200 },
      naturalHeight: { configurable: true, value: 1200 },
      complete: { configurable: true, value: true },
    });
    act(() => { img210.dispatchEvent(new Event("load")); });

    followTailRef.current = false;
    const row211 = host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-211"]')!;
    await scrollTo(contentTop(row211) + 20);
    expect(row210.getBoundingClientRect().bottom).toBeLessThan(0);
    const beforeTop = host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-211"]')!.getBoundingClientRect().top;
    expect(beforeTop).toBeCloseTo(-20, 1);

    // Direct DOM img.src mutation (no React re-render) must lock current height even while img.complete still reflects the old image.
    await act(async () => {
      img210.src = "/qa-stress-assets/210-resize.png?v=1";
      await Promise.resolve();
    });
    expect(img210.dataset.chatImgPending).toBe("pending");
    expect(img210.style.height).toBe("418.9px");

    // Stroke 3 upward (-56px) while Blink parses IHDR (800px = +381.1px): height lock blocks uncompensated expansion.
    userScrolling.current = true;
    writes = 0;
    imageExtraHeights.set("stress-row-210", 800);
    await scrollTo(scrollTop - 56);
    expect(host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-211"]')!.getBoundingClientRect().top).toBeCloseTo(beforeTop + 56, 1);
    expect(writes).toBe(0);

    // Load settles atomically: unlocks image (+381.1px) and compensates in the same turn with zero reverse frame.
    Object.defineProperties(img210, {
      naturalWidth: { configurable: true, value: 370 },
      naturalHeight: { configurable: true, value: 800 },
      complete: { configurable: true, value: true },
    });
    act(() => { img210.dispatchEvent(new Event("load")); });
    expect(img210.dataset.chatImgPending).toBeUndefined();
    expect(host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-211"]')!.getBoundingClientRect().top).toBeCloseTo(beforeTop + 56, 1);
    expect(writes).toBe(0);

    userScrolling.current = false;
    act(() => { api.finishLayoutGesture(); });
    expect(host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-211"]')!.getBoundingClientRect().top).toBeCloseTo(beforeTop + 56, 1);
  });

  it("holds tall collapsible row 208 within 2px on phone idle when image 206 grows above via DOM src swap", async () => {
    viewportHeight = 720;
    const phoneRows = Array.from({ length: 220 }, (_, index) => ({ msg: { id: `stress-row-${String(index).padStart(3, "0")}` } }));
    for (const { msg } of phoneRows) heights.set(msg.id, 110);
    heights.set("stress-row-208", 1120);
    rowImages.set("stress-row-206", "/qa-stress-assets/206.png");
    imageExtraHeights.set("stress-row-206", 121.5);
    userScrolling.current = false;
    followTailRef.current = true;
    await act(async () => root.render(<Harness list={phoneRows} />));

    followTailRef.current = false;
    await scrollTo(scroller!.scrollHeight - viewportHeight);
    while (!host.querySelector('[data-chat-window-row="stress-row-206"]') && scrollTop > 0) {
      await scrollTo(Math.max(0, scrollTop - 400));
    }
    const row206 = host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-206"]')!;
    const img206 = row206.querySelector<HTMLImageElement>("img")!;
    Object.defineProperties(img206, {
      naturalWidth: { configurable: true, value: 360 },
      naturalHeight: { configurable: true, value: 125 },
      complete: { configurable: true, value: true },
    });
    act(() => { img206.dispatchEvent(new Event("load")); });

    // Position tall row 208 straddling the entire 720px phone viewport while row 206 sits above it.
    const row208 = host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-208"]')!;
    await scrollTo(contentTop(row208) + 180);
    expect(host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-206"]')!.getBoundingClientRect().bottom).toBeLessThan(0);
    const beforeTop = host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-208"]')!.getBoundingClientRect().top;
    expect(beforeTop).toBeCloseTo(-180, 1);

    Object.defineProperties(img206, {
      naturalWidth: { configurable: true, value: 0 },
      naturalHeight: { configurable: true, value: 0 },
      complete: { configurable: true, value: false },
    });
    await act(async () => {
      img206.src = "/qa-stress-assets/206-resize.png?v=1";
      await Promise.resolve();
    });
    expect(img206.dataset.chatImgPending).toBe("pending");
    expect(img206.style.height).toBe("121.5px");

    // Idle IHDR arrival (+635.3px) must not shift row 208 before load or after load + ResizeObserver.
    imageExtraHeights.set("stress-row-206", 756.8);
    expect(host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-208"]')!.getBoundingClientRect().top).toBeCloseTo(beforeTop, 1);

    Object.defineProperties(img206, {
      naturalWidth: { configurable: true, value: 370 },
      naturalHeight: { configurable: true, value: 800 },
      complete: { configurable: true, value: true },
    });
    act(() => { img206.dispatchEvent(new Event("load")); });
    expect(Math.abs(host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-208"]')!.getBoundingClientRect().top - beforeTop)).toBeLessThanOrEqual(2);

    resize(host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-206"]')!);
    expect(Math.abs(host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-208"]')!.getBoundingClientRect().top - beforeTop)).toBeLessThanOrEqual(2);
  });

  it("prevents late sub-pixel settle drift after idle final-src image load on dpr=1 flooring scrollports", async () => {
    viewportHeight = 720;
    floorScrollTop = true;
    integerResizeObserver = true;
    const phoneRows = Array.from({ length: 220 }, (_, index) => ({ msg: { id: `stress-row-${String(index).padStart(3, "0")}` } }));
    for (const { msg } of phoneRows) {
      const idx = Number(msg.id.slice(-3));
      heights.set(msg.id, idx === 208 ? 1120 : idx % 6 === 0 ? 186.55 : idx % 2 === 0 ? 118.75 : 104.25);
    }
    rowImages.set("stress-row-206", "/qa-stress-assets/206.png");
    imageExtraHeights.set("stress-row-206", 121.5);
    userScrolling.current = false;
    followTailRef.current = true;
    await act(async () => root.render(<Harness list={phoneRows} />));

    followTailRef.current = false;
    await scrollTo(Math.floor(scroller!.scrollHeight - viewportHeight));
    while (!host.querySelector('[data-chat-window-row="stress-row-206"]') && scrollTop > 0) {
      await scrollTo(Math.max(0, scrollTop - 400));
    }
    const row206 = host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-206"]')!;
    const img206 = row206.querySelector<HTMLImageElement>("img")!;
    Object.defineProperties(img206, {
      naturalWidth: { configurable: true, value: 360 },
      naturalHeight: { configurable: true, value: 125 },
      complete: { configurable: true, value: true },
    });
    act(() => { img206.dispatchEvent(new Event("load")); });

    const row209 = host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-209"]')!;
    await scrollTo(Math.floor(contentTop(row209) - 50));
    expect(host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-206"]')!.getBoundingClientRect().bottom).toBeLessThan(0);
    const beforeTop = host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-209"]')!.getBoundingClientRect().top;

    // Swap src in DOM so MutationObserver locks the rendered height until final-src load settles.
    Object.defineProperties(img206, {
      naturalWidth: { configurable: true, value: 0 },
      naturalHeight: { configurable: true, value: 0 },
      complete: { configurable: true, value: false },
    });
    await act(async () => {
      img206.src = "/qa-stress-assets/206-resize.png?v=1";
      await Promise.resolve();
    });
    expect(img206.dataset.chatImgPending).toBe("pending");

    // Fractional growth (+635.12px) lands on load: growth frame must hold within 1px.
    imageExtraHeights.set("stress-row-206", 756.62);
    Object.defineProperties(img206, {
      naturalWidth: { configurable: true, value: 370 },
      naturalHeight: { configurable: true, value: 800 },
      complete: { configurable: true, value: true },
    });
    act(() => { img206.dispatchEvent(new Event("load")); });
    const growthFrameTop = host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-209"]')!.getBoundingClientRect().top;
    expect(Math.abs(growthFrameTop - beforeTop)).toBeLessThanOrEqual(1);

    // Late settle: integer-rounded ResizeObserver deliveries + sub-pixel layout jitter + rAF + reconcileDetachedLayout
    // must not amplify sub-pixel residuals into -1px/-2px floor jumps.
    const writesAfterLoad = writes;
    const contentEl = host.querySelector<HTMLElement>('[data-testid="natural-content"]')!;
    resize(host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-206"]')!, contentEl);
    expect(writes).toBe(writesAfterLoad);

    // Simulate two tiny sub-pixel adjustments (-0.15px each) that previously floored -1px per write.
    for (const delta of [-0.15, -0.15]) {
      imageExtraHeights.set("stress-row-206", (imageExtraHeights.get("stress-row-206") ?? 756.62) + delta);
      resize(host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-206"]')!, contentEl);
      act(() => { api.reconcileDetachedLayout(); });
    }
    await act(async () => {
      const callbacks = frames.splice(0);
      for (const callback of callbacks) callback(0);
    });

    const settledTop = host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-209"]')!.getBoundingClientRect().top;
    expect(Math.abs(settledTop - beforeTop)).toBeLessThanOrEqual(1);
  });

  it("holds a detached growing answer at -110px when a queued row sits below it", async () => {
    viewportHeight = 720;
    const list = [
      ...Array.from({ length: 78 }, (_, index) => ({ msg: { id: `m${index}` } })),
      { msg: { id: "answer-19" } },
      { msg: { id: "queued-1" } },
    ];
    for (const { msg } of list) heights.set(msg.id, 100);
    heights.set("answer-19", 707);
    // 707 + 130 - 720 = 117 >= 110 so startTop = contentTop(answer) + 110 is reachable without bottom-clamp.
    heights.set("queued-1", 130);
    unsentIds.add("queued-1");
    userScrolling.current = false;
    followTailRef.current = true;
    await act(async () => root.render(<Harness list={list} />));

    followTailRef.current = false;
    const answer = host.querySelector<HTMLElement>('[data-chat-window-row="answer-19"]')!;
    const queued = host.querySelector<HTMLElement>('[data-chat-window-row="queued-1"]')!;
    const startTop = contentTop(answer) + 110;
    await scrollTo(startTop);
    expect(answer.getBoundingClientRect().top).toBe(-110);
    expect(queued.getBoundingClientRect().top).toBe(597);
    const beforeSpacer = Number.parseFloat(spacer().style.height);

    // Scrolling up 4px while the answer grows one line (707 -> 733px): the answer must move only by the scroll (-110 -> -106),
    // never -132 from anchoring on the queued row and shrinking topSpacer by 26px.
    userScrolling.current = true;
    writes = 0;
    frames = [];
    heights.set("answer-19", 733);
    await act(async () => {
      scrollTop = startTop - 4;
      scroller!.dispatchEvent(new Event("scroll"));
    });
    expect(host.querySelector<HTMLElement>('[data-chat-window-row="answer-19"]')!.getBoundingClientRect().top).toBe(-106);
    expect(Number.parseFloat(spacer().style.height)).toBe(beforeSpacer);
    expect(writes).toBe(0);

    await act(async () => {
      const callbacks = frames.splice(0);
      for (const callback of callbacks) callback(0);
    });
    expect(host.querySelector<HTMLElement>('[data-chat-window-row="answer-19"]')!.getBoundingClientRect().top).toBe(-106);

    resize(host.querySelector<HTMLElement>('[data-chat-window-row="answer-19"]')!);
    expect(host.querySelector<HTMLElement>('[data-chat-window-row="answer-19"]')!.getBoundingClientRect().top).toBe(-106);

    // A second upward scroll step (-30px) with another line of growth (733 -> 759px) and gesture end still move only by scroll.
    heights.set("answer-19", 759);
    await scrollTo(scrollTop - 30);
    resize(host.querySelector<HTMLElement>('[data-chat-window-row="answer-19"]')!);
    expect(host.querySelector<HTMLElement>('[data-chat-window-row="answer-19"]')!.getBoundingClientRect().top).toBe(-76);
    expect(writes).toBe(0);

    userScrolling.current = false;
    act(() => { api.finishLayoutGesture(); });
    expect(host.querySelector<HTMLElement>('[data-chat-window-row="answer-19"]')!.getBoundingClientRect().top).toBe(-76);

    // Idle detached growth with the queued row still visible likewise keeps the answer pinned in place.
    heights.set("answer-19", 785);
    resize(host.querySelector<HTMLElement>('[data-chat-window-row="answer-19"]')!);
    act(() => { api.reconcileDetachedLayout(); });
    expect(host.querySelector<HTMLElement>('[data-chat-window-row="answer-19"]')!.getBoundingClientRect().top).toBe(-76);
  });
});
