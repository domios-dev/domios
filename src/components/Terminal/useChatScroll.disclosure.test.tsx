import { act, useMemo, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetChatRowUiState } from "@codeterm/chat-ui";
import { CollapsibleMessageBody } from "../../../packages/chat-ui/src/CollapsibleMessageBody";
import { clearPersistedChatScrollState } from "./chatViewport";
import { useChatScroll, type UseChatScrollResult } from "./useChatScroll";
import { useMountedChatWindow } from "./useMountedChatWindow";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION = "disclosure-anchor-regression";
const BAR_HEIGHT = 34;
const TOGGLE_HEIGHT = 24;

class RecordingResizeObserver {
  static instances = new Set<RecordingResizeObserver>();
  readonly targets = new Set<Element>();
  constructor(private readonly callback: ResizeObserverCallback) {
    RecordingResizeObserver.instances.add(this);
  }
  observe(target: Element): void { this.targets.add(target); }
  unobserve(target: Element): void { this.targets.delete(target); }
  disconnect(): void {
    this.targets.clear();
    RecordingResizeObserver.instances.delete(this);
  }
  deliver(targets: Element[]): void {
    const entries = targets
      .filter((target) => this.targets.has(target))
      .map((target) => {
        const height = extent(target as HTMLElement);
        return {
          target,
          contentRect: { height, width: 800, top: 0, left: 0, right: 800, bottom: height, x: 0, y: 0, toJSON: () => ({}) },
          borderBoxSize: [{ blockSize: height, inlineSize: 800 }],
          contentBoxSize: [{ blockSize: height, inlineSize: 800 }],
          devicePixelContentBoxSize: [{ blockSize: height, inlineSize: 800 }],
        } as unknown as ResizeObserverEntry;
      });
    if (entries.length > 0) this.callback(entries, this as unknown as ResizeObserver);
  }
}

interface RowSpec {
  msg: { id: string; sourceMessageId: string };
  height: number;
  longHeight?: number;
  headerDisclosure?: { collapsedHeight: number; expandedHeight: number };
}

let rows: RowSpec[] = [];
let viewportHeight = 800;
let followTail = { current: true };
let host: HTMLElement;
let root: Root;
let scrollApi: UseChatScrollResult;
let frames: Map<number, FrameRequestCallback>;

function extent(element: HTMLElement): number {
  if (element.classList.contains("ct-collapsible-message__toggle")) return TOGGLE_HEIGHT;
  if (element.classList.contains("ct-collapsible-message__bar")) return BAR_HEIGHT;
  if (element.classList.contains("ct-collapsible-message__inner")) {
    const row = element.closest<HTMLElement>("[data-long-height]");
    return row ? Number(row.dataset.longHeight) : 0;
  }
  if (element.classList.contains("ct-collapsible-message__clip")) {
    const row = element.closest<HTMLElement>("[data-long-height]");
    const natural = row ? Number(row.dataset.longHeight) : 0;
    const cap = Number.parseFloat(element.style.maxHeight);
    return Number.isFinite(cap) && cap > 0 ? Math.min(natural, cap) : natural;
  }
  if (element.dataset.height) return Number(element.dataset.height);
  if (element.style.height) return Number.parseFloat(element.style.height) || 0;
  const childrenSum = Array.from(element.children).reduce((sum, child) => sum + extent(child as HTMLElement), 0);
  return Math.max(Number.parseFloat(element.style.minHeight) || 0, childrenSum);
}

function offset(element: HTMLElement): number {
  const parent = element.parentElement;
  if (!parent || element.dataset.testid === "scroller") return 0;
  let top = offset(parent);
  for (const sibling of Array.from(parent.children)) {
    if (sibling === element) break;
    top += extent(sibling as HTMLElement);
  }
  const match = element.style.transform.match(/translateY\((-?[\d.]+)px\)/);
  return top + (match ? Number(match[1]) : 0);
}

function attachGeometry(element: HTMLDivElement): void {
  if (Object.prototype.hasOwnProperty.call(element, "scrollHeight")) return;
  let top = 0;
  const maxTop = () => Math.max(0, extent(element) - viewportHeight);
  Object.defineProperties(element, {
    clientHeight: { configurable: true, get: () => viewportHeight },
    scrollHeight: { configurable: true, get: () => Math.max(viewportHeight, extent(element)) },
    scrollTop: {
      configurable: true,
      get: () => {
        top = Math.min(top, maxTop());
        return top;
      },
      set: (value: number) => {
        const clamped = Math.max(0, Math.min(value, maxTop()));
        if (clamped === Math.min(top, maxTop())) return;
        top = clamped;
        element.dispatchEvent(new Event("scroll", { bubbles: true }));
      },
    },
  });
}

function HeaderDisclosureRow({ id, collapsedHeight, expandedHeight }: { id: string; collapsedHeight: number; expandedHeight: number }) {
  const [open, setOpen] = useState(false);
  const height = open ? expandedHeight : collapsedHeight;
  return (
    <div data-message-id={id} data-source-message-id={id} data-height={height}>
      <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        {open ? "Hide detail" : "Show detail"}
      </button>
    </div>
  );
}

function MountedHarness({ list }: { list: RowSpec[] }) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const mountApi = useMountedChatWindow({
    rows: list,
    scrollRef,
    active: true,
    followTailRef: followTail,
    sessionKey: SESSION,
  });
  const contentVersion = useMemo(
    () => ({ list, start: mountApi.range.start, end: mountApi.range.end, revision: mountApi.revision }),
    [list, mountApi.range.start, mountApi.range.end, mountApi.revision],
  );
  scrollApi = useChatScroll({
    scrollRef,
    contentRef: mountApi.contentRef,
    sessionKey: SESSION,
    active: true,
    loading: false,
    messageCount: list.length,
    contentVersion,
    prependVersion: list[0]?.msg.id,
    followTailRef: followTail,
    reconcileDetachedLayout: mountApi.reconcileDetachedLayout,
    applyViewportIntent: mountApi.applyViewportIntent,
    readMountedAnchor: mountApi.readContentAnchor,
    finishLayoutGesture: mountApi.finishLayoutGesture,
    onViewportChange: mountApi.syncViewport,
  });
  return (
    <div
      data-testid="scroller"
      className="ct-chat-surface"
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
            {list.slice(mountApi.range.start, mountApi.range.end).map((row) => (
              <div
                key={row.msg.id}
                data-chat-window-row={row.msg.id}
                data-long-height={row.longHeight}
              >
                {row.longHeight != null ? (
                  <div data-message-id={row.msg.id} data-source-message-id={row.msg.sourceMessageId}>
                    <CollapsibleMessageBody resetKey={row.msg.id} contentLength={row.longHeight * 3}>
                      <div>{row.msg.id}</div>
                    </CollapsibleMessageBody>
                  </div>
                ) : row.headerDisclosure ? (
                  <HeaderDisclosureRow
                    id={row.msg.id}
                    collapsedHeight={row.headerDisclosure.collapsedHeight}
                    expandedHeight={row.headerDisclosure.expandedHeight}
                  />
                ) : (
                  <div data-message-id={row.msg.id} data-source-message-id={row.msg.sourceMessageId} data-height={row.height}>
                    {row.msg.id}
                  </div>
                )}
              </div>
            ))}
          </div>
          <div ref={mountApi.bottomSpacerRef} />
        </div>
      </div>
    </div>
  );
}

function StandaloneHarness({ list }: { list: RowSpec[] }) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  scrollApi = useChatScroll({
    scrollRef,
    sessionKey: SESSION,
    active: true,
    loading: false,
    messageCount: list.length,
    contentVersion: list,
    prependVersion: list[0]?.msg.id,
    followTailRef: followTail,
  });
  return (
    <div
      data-testid="scroller"
      className="ct-chat-surface"
      ref={(element) => {
        scrollRef.current = element;
        if (element) attachGeometry(element);
      }}
      onScroll={scrollApi.handleScroll}
    >
      {list.map((row) => (
        <div key={row.msg.id} data-chat-window-row={row.msg.id} data-long-height={row.longHeight}>
          {row.longHeight != null ? (
            <div data-message-id={row.msg.id} data-source-message-id={row.msg.sourceMessageId}>
              <CollapsibleMessageBody resetKey={row.msg.id} contentLength={row.longHeight * 3}>
                <div>{row.msg.id}</div>
              </CollapsibleMessageBody>
            </div>
          ) : (
            <div data-message-id={row.msg.id} data-source-message-id={row.msg.sourceMessageId} data-height={row.height}>
              {row.msg.id}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function scroller(): HTMLDivElement { return host.querySelector('[data-testid="scroller"]')!; }
function content(): HTMLElement | null { return host.querySelector('[data-testid="content"]'); }
function rowEl(id: string): HTMLElement { return host.querySelector(`[data-chat-window-row="${id}"]`)!; }
function buttonIn(id: string, label: string): HTMLButtonElement {
  const button = Array.from(rowEl(id).querySelectorAll<HTMLButtonElement>("button")).find(
    (candidate) => candidate.textContent?.trim() === label,
  );
  if (!button) throw new Error(`Button "${label}" not found in ${id}`);
  return button;
}
function visibleRowIds(): string[] {
  const top = 0;
  const bottom = viewportHeight;
  return Array.from(host.querySelectorAll<HTMLElement>("[data-chat-window-row]"))
    .filter((row) => {
      const rect = row.getBoundingClientRect();
      return rect.height > 0 && rect.bottom > top && rect.top < bottom;
    })
    .map((row) => row.dataset.chatWindowRow!);
}

async function flushFrames(): Promise<void> {
  await act(async () => {
    for (let pass = 0; pass < 4 && frames.size > 0; pass += 1) {
      const batch = Array.from(frames.values());
      frames.clear();
      for (const callback of batch) callback(0);
    }
  });
}

async function deliverResize(...targets: Array<Element | null | undefined>): Promise<void> {
  const valid = targets.filter((target): target is Element => target != null);
  await act(async () => {
    for (const observer of Array.from(RecordingResizeObserver.instances)) {
      observer.deliver(valid);
    }
  });
  await flushFrames();
}

async function scrollTo(top: number): Promise<void> {
  await act(async () => {
    scroller().scrollTop = top;
  });
  await flushFrames();
}

async function scrollUntilMounted(id: string): Promise<HTMLElement> {
  for (let step = 0; step < 30; step += 1) {
    const found = host.querySelector<HTMLElement>(`[data-chat-window-row="${id}"]`);
    if (found) return found;
    await scrollTo(Math.max(0, scroller().scrollTop - 400));
  }
  throw new Error(`Row ${id} did not mount while scrolling up`);
}

async function alignElement(readEl: () => HTMLElement, targetViewportTop: number): Promise<void> {
  for (let step = 0; step < 6; step += 1) {
    const currentTop = readEl().getBoundingClientRect().top;
    if (Math.abs(currentTop - targetViewportTop) <= 1) return;
    await scrollTo(scroller().scrollTop + currentTop - targetViewportTop);
  }
}

beforeEach(() => {
  viewportHeight = 800;
  followTail = { current: true };
  frames = new Map();
  let nextFrame = 0;
  resetChatRowUiState();
  clearPersistedChatScrollState(SESSION);
  vi.stubGlobal("ResizeObserver", RecordingResizeObserver);
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    frames.delete(id);
  });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    if (this === scroller()) return Math.max(viewportHeight, extent(this));
    if (this.classList.contains("ct-collapsible-message__inner")) return extent(this);
    if (this.classList.contains("ct-collapsible-message__clip")) {
      const inner = this.querySelector<HTMLElement>(".ct-collapsible-message__inner");
      return inner ? extent(inner) : extent(this);
    }
    return extent(this);
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const el = host.querySelector<HTMLDivElement>('[data-testid="scroller"]');
    const top = this === el ? 0 : offset(this) - (el?.scrollTop ?? 0);
    const height = this === el ? viewportHeight : extent(this);
    return { top, bottom: top + height, height, left: 0, right: 800, width: 800, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  RecordingResizeObserver.instances.clear();
  resetChatRowUiState();
  clearPersistedChatScrollState(SESSION);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("chat disclosure expand and collapse anchoring", () => {
  it("desktop 1280x900: collapsing expanded row 208 keeps its toggle and following rows in place", async () => {
    viewportHeight = 800;
    rows = Array.from({ length: 220 }, (_, index) => {
      const id = `stress-row-${String(index).padStart(3, "0")}`;
      return {
        msg: { id, sourceMessageId: id },
        height: 220,
        ...(index === 208 ? { longHeight: 2676.7 } : {}),
      };
    });
    await act(async () => root.render(<MountedHarness list={rows} />));
    await flushFrames();

    // Move up from tail until row 208 is mounted and visible with rows 209-210 below it.
    await scrollUntilMounted("stress-row-208");
    // Place row 208 so its Full view toggle and rows 209-210 are inside the viewport.
    await alignElement(() => buttonIn("stress-row-208", "Full view"), 360);
    expect(visibleRowIds()).toEqual(["stress-row-208", "stress-row-209", "stress-row-210"]);

    // Expand row 208: row 208's top must stay anchored rather than jumping to row 209.
    const row208TopBeforeExpand = rowEl("stress-row-208").getBoundingClientRect().top;
    await act(async () => {
      buttonIn("stress-row-208", "Full view").click();
    });
    await deliverResize(rowEl("stress-row-208"), content());
    expect(Math.abs(rowEl("stress-row-208").getBoundingClientRect().top - row208TopBeforeExpand)).toBeLessThanOrEqual(2);

    // Read downward in five slow 52px steps, then scroll to the Collapse toggle with rows 209-210 visible.
    for (let step = 0; step < 5; step += 1) {
      await scrollTo(scroller().scrollTop + 52);
    }
    await alignElement(() => buttonIn("stress-row-208", "Collapse"), 360);
    expect(visibleRowIds()).toEqual(["stress-row-208", "stress-row-209", "stress-row-210"]);

    const collapseButton = buttonIn("stress-row-208", "Collapse");
    const toggleTopBeforeCollapse = collapseButton.getBoundingClientRect().top;
    const row209TopBeforeCollapse = rowEl("stress-row-209").getBoundingClientRect().top;

    // Collapse row 208: toggle and rows 209-210 must remain within 2px (no double compensation jump).
    await act(async () => {
      collapseButton.click();
    });
    await deliverResize(rowEl("stress-row-208"), content());

    const restoredFullView = buttonIn("stress-row-208", "Full view");
    expect(Math.abs(restoredFullView.getBoundingClientRect().top - toggleTopBeforeCollapse)).toBeLessThanOrEqual(2);
    expect(Math.abs(rowEl("stress-row-209").getBoundingClientRect().top - row209TopBeforeCollapse)).toBeLessThanOrEqual(2);
    expect(visibleRowIds()).toEqual(["stress-row-208", "stress-row-209", "stress-row-210"]);
  });

  it("phone 390x844: expanding a long message near the tail while pinned keeps its start in place", async () => {
    viewportHeight = 680;
    rows = Array.from({ length: 220 }, (_, index) => {
      const id = `stress-row-${String(index).padStart(3, "0")}`;
      return {
        msg: { id, sourceMessageId: id },
        height: 120,
        ...(index === 218 ? { longHeight: 4872 } : {}),
      };
    });
    await act(async () => root.render(<MountedHarness list={rows} />));
    await flushFrames();

    expect(followTail.current).toBe(true);
    const row218 = rowEl("stress-row-218");
    const fullView = buttonIn("stress-row-218", "Full view");
    const row218TopBefore = row218.getBoundingClientRect().top;
    const scrollTopBefore = scroller().scrollTop;

    // Expanding row 218 while pinned must detach instead of following +3772px to the end.
    await act(async () => {
      fullView.click();
    });
    expect(Math.abs(rowEl("stress-row-218").getBoundingClientRect().top - row218TopBefore)).toBeLessThanOrEqual(2);

    // Must still hold after ResizeObserver and animation frames settle.
    await deliverResize(rowEl("stress-row-218"), content());
    expect(followTail.current).toBe(false);
    expect(scrollApi.showScrollDown).toBe(true);
    expect(Math.abs(scroller().scrollTop - scrollTopBefore)).toBeLessThanOrEqual(2);
    expect(Math.abs(rowEl("stress-row-218").getBoundingClientRect().top - row218TopBefore)).toBeLessThanOrEqual(2);

    // Scrolling to the Collapse toggle and collapsing holds the toggle within 2px.
    const collapseButton = buttonIn("stress-row-218", "Collapse");
    await scrollTo(scroller().scrollTop + collapseButton.getBoundingClientRect().top - 480);
    const toggleTopBeforeCollapse = collapseButton.getBoundingClientRect().top;
    await act(async () => {
      collapseButton.click();
    });
    await deliverResize(rowEl("stress-row-218"), content());
    const restoredFullView = buttonIn("stress-row-218", "Full view");
    expect(Math.abs(restoredFullView.getBoundingClientRect().top - toggleTopBeforeCollapse)).toBeLessThanOrEqual(2);
  });

  it("collapsing holds the toggle within 2px even when no row below is visible in the viewport", async () => {
    viewportHeight = 800;
    rows = Array.from({ length: 40 }, (_, index) => {
      const id = `row-${index}`;
      return {
        msg: { id, sourceMessageId: id },
        height: 200,
        ...(index === 25 ? { longHeight: 2676.7 } : {}),
      };
    });
    await act(async () => root.render(<MountedHarness list={rows} />));
    await flushFrames();

    await scrollUntilMounted("row-25");
    const fullView = buttonIn("row-25", "Full view");
    await act(async () => {
      fullView.click();
    });
    await deliverResize(rowEl("row-25"), content());

    // Position the Collapse button at the very bottom edge so row-26 is below the viewport.
    await alignElement(() => buttonIn("row-25", "Collapse"), viewportHeight - TOGGLE_HEIGHT);
    const collapseButton = buttonIn("row-25", "Collapse");
    expect(visibleRowIds()).toEqual(["row-25"]);
    const toggleTopBefore = collapseButton.getBoundingClientRect().top;

    await act(async () => {
      collapseButton.click();
    });
    await deliverResize(rowEl("row-25"), content());

    const restoredFullView = buttonIn("row-25", "Full view");
    expect(Math.abs(restoredFullView.getBoundingClientRect().top - toggleTopBefore)).toBeLessThanOrEqual(2);
  });

  it("expanding a header-top disclosure near the tail while pinned keeps the header in place", async () => {
    viewportHeight = 680;
    rows = Array.from({ length: 30 }, (_, index) => {
      const id = `row-${index}`;
      return {
        msg: { id, sourceMessageId: id },
        height: 120,
        ...(index === 28 ? { headerDisclosure: { collapsedHeight: 80, expandedHeight: 2200 } } : {}),
      };
    });
    await act(async () => root.render(<MountedHarness list={rows} />));
    await flushFrames();

    expect(followTail.current).toBe(true);
    const toggle = buttonIn("row-28", "Show detail");
    const rowTopBefore = rowEl("row-28").getBoundingClientRect().top;
    const toggleTopBefore = toggle.getBoundingClientRect().top;

    await act(async () => {
      toggle.click();
    });
    await deliverResize(rowEl("row-28"), content());

    expect(followTail.current).toBe(false);
    expect(Math.abs(rowEl("row-28").getBoundingClientRect().top - rowTopBefore)).toBeLessThanOrEqual(2);
    expect(Math.abs(buttonIn("row-28", "Hide detail").getBoundingClientRect().top - toggleTopBefore)).toBeLessThanOrEqual(2);
  });

  it("standalone useChatScroll holds both pinned expand and detached collapse within 2px", async () => {
    viewportHeight = 680;
    rows = Array.from({ length: 12 }, (_, index) => {
      const id = `solo-${index}`;
      return {
        msg: { id, sourceMessageId: id },
        height: 120,
        ...(index === 10 ? { longHeight: 3200 } : {}),
      };
    });
    await act(async () => root.render(<StandaloneHarness list={rows} />));
    await flushFrames();

    expect(followTail.current).toBe(true);
    const row10TopBefore = rowEl("solo-10").getBoundingClientRect().top;
    await act(async () => {
      buttonIn("solo-10", "Full view").click();
    });
    await deliverResize(rowEl("solo-10"), scroller());

    expect(followTail.current).toBe(false);
    expect(Math.abs(rowEl("solo-10").getBoundingClientRect().top - row10TopBefore)).toBeLessThanOrEqual(2);

    const collapseButton = buttonIn("solo-10", "Collapse");
    await scrollTo(scroller().scrollTop + collapseButton.getBoundingClientRect().top - 420);
    const toggleTopBefore = collapseButton.getBoundingClientRect().top;
    await act(async () => {
      collapseButton.click();
    });
    await deliverResize(rowEl("solo-10"), scroller());

    expect(Math.abs(buttonIn("solo-10", "Full view").getBoundingClientRect().top - toggleTopBefore)).toBeLessThanOrEqual(2);
  });
});
