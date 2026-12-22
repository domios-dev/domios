import { act, useMemo, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HoldWhileHidden } from "./HoldWhileHidden";
import { useMountedChatWindow } from "./useMountedChatWindow";
import { useChatScroll, type UseChatScrollResult } from "./useChatScroll";
import { clearPersistedChatScrollState, getPersistedChatScrollState } from "./chatViewport";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION = "phone-hide-show";
type Row = { msg: { id: string; sourceMessageId: string }; height: number };

let host: HTMLElement;
let root: Root;
let rows: Row[];
let viewportHeight = 720;
let followTail = { current: true };
let userScrolling = { current: false };
let mountApi: ReturnType<typeof useMountedChatWindow>;
let scrollApi: UseChatScrollResult;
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

function PhoneHarness({ active }: { active: boolean }) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const prependVersion = rows[0]?.msg.id ?? "";
  mountApi = useMountedChatWindow({
    rows,
    scrollRef,
    active,
    followTailRef: followTail,
    sessionKey: SESSION,
    prependVersion,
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
    active,
    loading: false,
    messageCount: rows.length,
    contentVersion,
    prependVersion,
    followTailRef: followTail,
    userScrollingRef: userScrolling,
    onViewportChange: mountApi.syncViewport,
    reconcileDetachedLayout: mountApi.reconcileDetachedLayout,
    applyViewportIntent: mountApi.applyViewportIntent,
    readMountedAnchor: mountApi.readContentAnchor,
    finishLayoutGesture: mountApi.finishLayoutGesture,
  });
  return (
    <div
      data-testid="scroller"
      ref={(element) => {
        scrollRef.current = element;
        if (!element || Object.prototype.hasOwnProperty.call(element, "scrollHeight")) return;
        let top = 0;
        const max = () => Math.max(0, Math.ceil(extent(element)) - viewportHeight);
        Object.defineProperties(element, {
          clientHeight: { configurable: true, get: () => viewportHeight },
          scrollHeight: { configurable: true, get: () => Math.max(viewportHeight, Math.ceil(extent(element))) },
          scrollTop: {
            configurable: true,
            get: () => Math.min(top, max()),
            set: (value: number) => {
              // Mirrors Chromium dpr=1 scrollTop truncation.
              top = Math.max(0, Math.min(Math.floor(value), max()));
            },
          },
        });
      }}
      onScroll={scrollApi.handleScroll}
    >
      <div ref={mountApi.extentGuardRef}>
        <div ref={mountApi.contentRef}>
          <div style={{ height: 20 }} />
          <div ref={mountApi.topSpacerRef} />
          <div ref={mountApi.rowsRef}>
            <HoldWhileHidden visible={active}>
              {rows.slice(mountApi.range.start, mountApi.range.end).map(({ msg, height }, index) => (
                <div key={msg.id} data-chat-window-row={msg.id} data-height={height}>
                  <div
                    data-message-id={msg.id}
                    data-source-message-id={msg.sourceMessageId}
                    data-source-message-ordinal={mountApi.identities[mountApi.range.start + index].ordinal}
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
const rowTop = (id: string) => host.querySelector<HTMLElement>(`[data-chat-window-row="${id}"]`)!.getBoundingClientRect().top;
const render = (active = true) => act(async () => root.render(<PhoneHarness active={active} />));

async function flushFrames() {
  await act(async () => {
    const callbacks = Array.from(frames.values());
    frames.clear();
    for (const callback of callbacks) callback(0);
  });
}

beforeEach(() => {
  viewportHeight = 720;
  followTail = { current: true };
  userScrolling = { current: false };
  rows = Array.from({ length: 220 }, (_, index) => {
    const id = `stress-row-${String(index).padStart(3, "0")}`;
    const height = index === 208 ? 420 : index % 6 === 0 ? 186.55 : index % 2 === 0 ? 118.75 : 104.25;
    return { msg: { id, sourceMessageId: id }, height };
  });
  frames = new Map();
  let nextFrame = 0;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    frames.delete(id);
  });
  clearPersistedChatScrollState(SESSION);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
    const top = this === scroller() ? 0 : offset(this) - scroller().scrollTop;
    return { top, bottom: top + extent(this), height: extent(this), left: 0, right: 390, width: 390, x: 0, y: top, toJSON: () => ({}) };
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  clearPersistedChatScrollState(SESSION);
});

describe("phone hide/show restore parity with reload", () => {
  it("captures live detached position on hide even mid-touch settle and restores row 209 within 2px like reload", async () => {
    await render(true);
    // Position stress-row-209 at +50px with tall collapsible stress-row-208 straddling above it.
    await act(async () => {
      const target = host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-209"]')!;
      scroller().scrollTop += target.getBoundingClientRect().top - 50;
      scroller().dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await flushFrames();
    expect(followTail.current).toBe(false);
    expect(Math.abs(rowTop("stress-row-209") - 50)).toBeLessThanOrEqual(1);

    // Simulate a phone touch adjustment (+10px) whose scrollend has not settled yet when the user taps another tab.
    await act(async () => {
      scroller().dispatchEvent(new Event("touchstart", { bubbles: true }));
      scroller().scrollTop = scroller().scrollTop + 10;
      scroller().dispatchEvent(new Event("scroll", { bubbles: true }));
      document.dispatchEvent(new Event("touchend", { bubbles: true }));
    });
    await flushFrames();
    const topBeforeSwitch = rowTop("stress-row-209");
    expect(Math.abs(topBeforeSwitch - 40)).toBeLessThanOrEqual(1);

    // Hide (visibility: hidden keeps clientHeight=720 while HoldWhileHidden unmounts rows), simulating Stress Other.
    await render(false);
    expect(host.querySelectorAll("[data-chat-window-row]")).toHaveLength(0);
    expect(mountApi.topSpacerRef.current?.style.height).toBe("");
    const persistedAfterHide = getPersistedChatScrollState(SESSION);
    expect(persistedAfterHide?.mode).toBe("detached");
    expect(persistedAfterHide?.anchor?.key).toBe("stress-row-209");

    // Simulate a prior DOM-mutated image above (row 206) returning to its React-rendered height on remount.
    rows = rows.map((row) => row.msg.id === "stress-row-206" ? { ...row, height: 118.75 } : row);

    // Show again (tapping Stress Main): must restore within 2px of pre-switch reading position.
    await render(true);
    await flushFrames();
    expect(followTail.current).toBe(false);
    const topAfterSwitch = rowTop("stress-row-209");
    expect(Math.abs(topAfterSwitch - topBeforeSwitch)).toBeLessThanOrEqual(2);

    // Reload (full unmount/remount) must land on the exact same anchor within 2px.
    await act(async () => root.unmount());
    root = createRoot(host);
    followTail = { current: true };
    userScrolling = { current: false };
    await render(true);
    await flushFrames();
    expect(followTail.current).toBe(false);
    const topAfterReload = rowTop("stress-row-209");
    expect(Math.abs(topAfterReload - topBeforeSwitch)).toBeLessThanOrEqual(2);
    expect(Math.abs(topAfterReload - topAfterSwitch)).toBeLessThanOrEqual(1);
  });

  it("captures the last reconciled anchor even if display:none collapses clientHeight before hide renders", async () => {
    await render(true);
    while (!host.querySelector('[data-chat-window-row="stress-row-206"]') && scroller().scrollTop > 0) {
      await act(async () => {
        scroller().scrollTop = Math.max(0, scroller().scrollTop - 400);
        scroller().dispatchEvent(new Event("scroll", { bubbles: true }));
      });
      await flushFrames();
    }
    await act(async () => {
      const target = host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-209"]')!;
      scroller().scrollTop += target.getBoundingClientRect().top - 50;
      scroller().dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await flushFrames();

    // Above-anchor image settles via load without an intervening scroll event before display:none collapses viewport.
    const row206 = host.querySelector<HTMLElement>('[data-chat-window-row="stress-row-206"]')!;
    expect(row206.getBoundingClientRect().bottom).toBeLessThan(0);
    const img = document.createElement("img");
    row206.appendChild(img);
    rows = rows.map((row) => row.msg.id === "stress-row-206" ? { ...row, height: row.height + 300 } : row);
    await act(async () => {
      row206.dataset.height = String(Number(row206.dataset.height) + 300);
      img.dispatchEvent(new Event("load"));
    });
    const topBeforeCollapse = rowTop("stress-row-209");

    viewportHeight = 0;
    scroller().scrollTop = 0;
    await render(false);

    viewportHeight = 720;
    await render(true);
    await flushFrames();
    expect(followTail.current).toBe(false);
    expect(Math.abs(rowTop("stress-row-209") - topBeforeCollapse)).toBeLessThanOrEqual(2);
  });
});
