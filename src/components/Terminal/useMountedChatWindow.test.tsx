import { act, useLayoutEffect, useMemo, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toolEventMembers, type NormalizedChatMessage, type TimelineItem, type ToolEvent } from "@codeterm/chat-core";
import { renderedBox, viewedImageBox } from "../../../packages/chat-ui/src/media/mediaSizeModel";
import { clearRememberedChatImageSizes, MarkdownImage } from "@codeterm/chat-ui";
import { topRowVersion } from "./chatPagingModel";
import type { OlderChatPage } from "./chatHistorySearch";
import type { MountedEnrichRange } from "./chatViewportEnrichment";
import { ChatHistoryTopSentinel } from "./ChatHistoryTopSentinel";
import { HoldWhileHidden } from "./HoldWhileHidden";
import { useChatWindowView, useOlderRowsReveal } from "./useChatWindowView";
import { clearTranscriptWindows, commitTranscriptBatch, useTranscriptWindow } from "./transcriptStore";
import { useMountedChatWindow } from "./useMountedChatWindow";
import { rememberChatCardKinds, syncChatCardEdges } from "./chatMountedCardEdges";
import { indexChatTranscript } from "./chatMountedTranscript";
import { useChatMessageSelection } from "./useChatMessageSelection";
import { useChatScroll, type UseChatScrollResult } from "./useChatScroll";
import { clearPersistedChatScrollState, setPersistedChatScrollState } from "./chatViewport";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const SESSION = "window-wiring";
it("keeps measured card neighbours at the edges and clears facts on interior rows", () => {
  const elements = ["card", "body", "last"].map(id => {
    const row = document.createElement("div");
    row.dataset.chatWindowRow = id;
    return row;
  });
  elements[0].append(Object.assign(document.createElement("div"), { className: "ct-communication" }));
  elements[2].append(Object.assign(document.createElement("div"), { className: "ct-edit-summary" }));
  const transcript = indexChatTranscript(elements.map(row => ({ id: row.dataset.chatWindowRow! })), new Map());
  const facts = new Map<string, boolean>();
  rememberChatCardKinds(elements, facts);
  expect(syncChatCardEdges([elements[1]], transcript, facts)).toBe(true);
  expect(elements[1].hasAttribute("data-card-before")).toBe(true);
  expect(elements[1].hasAttribute("data-card-after")).toBe(true);
  expect(syncChatCardEdges([elements[1]], transcript, facts)).toBe(false);
  expect(syncChatCardEdges(elements, transcript, facts)).toBe(true);
  expect(elements[1].hasAttribute("data-card-before")).toBe(false);
  expect(elements[1].hasAttribute("data-card-after")).toBe(false);
  elements[0].replaceChildren();
  rememberChatCardKinds([elements[0]], facts);
  syncChatCardEdges([elements[1]], transcript, facts);
  expect(elements[1].hasAttribute("data-card-before")).toBe(false);
  expect(elements[1].hasAttribute("data-card-after")).toBe(true);
});
const VIEWPORT = 500;
let followTail = { current: true };
let host: HTMLElement;
let root: Root;
let scrollApi: UseChatScrollResult;
let mountApi: ReturnType<typeof useMountedChatWindow>;
type Row = { msg: { id: string; sourceMessageId: string }; height: number; item?: TimelineItem };
let rows: Row[];
let prefixHeight = 0;
let bottomInset = 0;
let viewportHeight = VIEWPORT;
let loading = false;
let renders = 0;
let frames: Map<number, FrameRequestCallback>;
let firstRange: { start: number; end: number } | null;
let firstPaint: { top: number; maximum: number } | null;

function extent(element: HTMLElement): number {
  if (element.dataset.height) return Number(element.dataset.height);
  if (element.style.height) return Number.parseFloat(element.style.height) || 0;
  return Math.max(Number.parseFloat(element.style.minHeight) || 0,
    Array.from(element.children).reduce((sum, child) => sum + extent(child as HTMLElement), 0));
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

/** Raised when older rows join the top row, as its member count does in the chat. */
let topVersion = 0;
function Harness({ active }: { active: boolean }) {
  renders += 1;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const prependVersion = `${rows[0]?.msg.id}:${topVersion}`;
  mountApi = useMountedChatWindow({ rows, scrollRef, active, followTailRef: followTail, sessionKey: SESSION, prependVersion });
  firstRange ??= { start: mountApi.range.start, end: mountApi.range.end };
  const contentVersion = useMemo(() => ({ rows, range: mountApi.range, revision: mountApi.revision }),
    [rows, mountApi.range.start, mountApi.range.end, mountApi.revision]);
  scrollApi = useChatScroll({ scrollRef, sessionKey: SESSION, active, loading,
    reconcileDetachedLayout: mountApi.reconcileDetachedLayout, applyViewportIntent: mountApi.applyViewportIntent, readMountedAnchor: mountApi.readContentAnchor, finishLayoutGesture: mountApi.finishLayoutGesture,
    onViewportChange: mountApi.syncViewport, messageCount: rows.length, contentVersion, prependVersion, followTailRef: followTail });
  useLayoutEffect(() => {
    const el = scrollRef.current!;
    firstPaint ??= { top: el.scrollTop, maximum: el.scrollHeight - el.clientHeight };
  });
  return <div data-testid="scroller" ref={(element) => {
    scrollRef.current = element;
    if (!element || Object.prototype.hasOwnProperty.call(element, "scrollHeight")) return;
    let top = 0;
    const max = () => Math.max(0, extent(element) - viewportHeight);
    Object.defineProperties(element, {
      clientHeight: { configurable: true, get: () => viewportHeight },
      scrollHeight: { configurable: true, get: () => extent(element) },
      scrollTop: { configurable: true, get: () => Math.min(top, max()), set: (value: number) => { top = Math.max(0, Math.min(value, max())); } },
    });
  }} onScroll={scrollApi.handleScroll}>
    <div ref={mountApi.extentGuardRef}><div ref={mountApi.contentRef}>
      <div style={{ height: active ? prefixHeight : 0 }} />
      <div ref={mountApi.topSpacerRef} />
      <div ref={mountApi.rowsRef}>
      {rows.slice(mountApi.range.start, mountApi.range.end).map(({ msg, height, item }, index) => <div key={msg.id} data-chat-window-row={msg.id} data-height={height}>
        <div data-message-id={msg.id} data-source-message-id={msg.sourceMessageId} data-source-message-ordinal={mountApi.identities[mountApi.range.start + index].ordinal}>{msg.id}
          {item?.kind === "tool" && toolEventMembers(item.event).filter(member => member.message.id !== msg.id).map(member =>
            <span key={member.id} data-message-id={member.message.id} data-source-message-id={member.message.sourceMessageId} />)}
        </div>
      </div>)}
      </div>
      <div ref={mountApi.bottomSpacerRef} />
      <div style={{ height: bottomInset }} />
    </div></div>
  </div>;
}

let logicalApi: ReturnType<typeof useChatWindowView>;
function LogicalHarness() {
  const window = useTranscriptWindow(SESSION);
  logicalApi = useChatWindowView({ tabId: SESSION, windowKey: SESSION, transcript: window.transcript,
    anchorKey: window.anchorKey, followTailRef: followTail, loadOlderPage: async () => null });
  return null;
}
function scroller(): HTMLDivElement { return host.querySelector('[data-testid="scroller"]')!; }
function mounted(): HTMLElement[] { return Array.from(host.querySelectorAll("[data-message-id]")); }
async function render(active = true) { await act(async () => root.render(<Harness active={active} />)); }
async function move(top: number) {
  await act(async () => {
    scroller().scrollTop = top;
    scroller().dispatchEvent(new Event("scroll", { bubbles: true }));
    const callbacks = Array.from(frames.values());
    frames.clear();
    callbacks.forEach((callback) => callback(0));
  });
}

beforeEach(() => {
  firstRange = null;
  firstPaint = null;
  rows = Array.from({ length: 220 }, (_, index) => ({ msg: { id: `m${index}`, sourceMessageId: `s${index}` }, height: 100 }));
  prefixHeight = 0;
  bottomInset = 0;
  viewportHeight = VIEWPORT;
  loading = false;
  frames = new Map();
  let nextFrame = 0;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => { frames.set(++nextFrame, callback); return nextFrame; });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => { frames.delete(id); });
  followTail = { current: true };
  clearPersistedChatScrollState(SESSION);
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function(this: HTMLElement) { return offset(this); });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
    const top = this === scroller() ? 0 : offset(this) - scroller().scrollTop;
    return { top, bottom: top + extent(this), height: extent(this), left: 0, right: 800, width: 800, x: 0, y: top, toJSON: () => ({}) };
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); clearPersistedChatScrollState(SESSION); clearTranscriptWindows(); });

describe("mounted chat wiring", () => {
  it("converges when two mounted wrappers accidentally share a key and have different heights", async () => {
    rows = Array.from({ length: 10 }, (_, index) => ({ msg: { id: `m${index}`, sourceMessageId: `s${index}` }, height: 100 }));
    rows.push({ msg: { id: "collision", sourceMessageId: "disk" }, height: 120 },
      { msg: { id: "collision", sourceMessageId: "live" }, height: 60 });
    await render();
    const heights = () => new Set(Array.from(scroller().querySelectorAll<HTMLElement>('[data-chat-window-row="collision"]'), row => Number(row.dataset.height)));
    expect(heights()).toEqual(new Set([120, 60]));
    const committed = renders;
    await render();
    expect(renders - committed).toBe(1);
    expect(heights()).toEqual(new Set([120, 60]));
  });

  it("prepares and reveals a non-head folded member by its source id outside the mounted window", async () => {
    const members: ToolEvent[] = ["m40", "member-b", "member-c"].map(id => ({ id, phase: "call", status: "success", kind: "command", summary: id,
      message: { id, sourceMessageId: `source-${id}`, type: "tool_call", content: id } }));
    rows[40].item = { kind: "tool", event: { ...members[0], toolRun: { toolName: "Bash", kind: "command", members,
      entries: members.map(event => ({ kind: "action", event })), runningCount: 0, failedCount: 0, latestStatus: "success", errors: [] } } };
    await render();
    expect(scrollApi.revealMessage("source-member-b")).toBe(false);
    await act(async () => { expect(mountApi.prepareMessage("source-member-b")).toBe(true); });
    await act(async () => { expect(scrollApi.revealMessage("source-member-b")).toBe(true); });
    const target = host.querySelector<HTMLElement>('[data-message-id="member-b"]')!;
    expect(target.offsetTop - scroller().scrollTop).toBe(0);
    expect(followTail.current).toBe(false);
  });

  it("keeps a detached reader inside a viewed row steady on first-to-second arrival and late dimensions", async () => {
    rows[100].height = renderedBox(viewedImageBox(null), 720).height;
    await render();
    await act(async () => { expect(mountApi.prepareMessage("m100")).toBe(true); });
    await act(async () => { expect(scrollApi.revealMessage("m100")).toBe(true); });
    const target = host.querySelector<HTMLElement>('[data-message-id="m100"]')!;
    expect(target).not.toBeNull();
    await move(target.offsetTop + 30);
    const position = target.offsetTop - scroller().scrollTop;
    expect(position).toBe(-30);
    const top = scroller().scrollTop;
    expect(followTail.current).toBe(false);
    for (const [size, single] of [[null, false], [{ width: 1170, height: 2532 }, false], [{ width: 40, height: 30 }, true]] as const) {
      rows = rows.map(row => row.msg.id === "m100" ? { ...row, height: renderedBox(viewedImageBox(size, single), 358).height } : row);
      await render();
      await act(async () => scrollApi.handleContentLayout());
      expect(host.querySelector('[data-message-id="m100"]')).toBe(target);
      expect(target.offsetTop - scroller().scrollTop).toBe(position);
      expect(scroller().scrollTop).toBe(top);
      expect(followTail.current).toBe(false);
    }
  });
  it("starts a restored chat at the newest row while the transcript refresh is pending", async () => {
    loading = true;
    await render();
    expect(firstRange!.end).toBe(rows.length);
    expect(firstRange!.start).toBeGreaterThan(0);
    expect(firstPaint!.maximum).toBeGreaterThan(0);
    expect(firstPaint!.top).toBe(firstPaint!.maximum);
  });
  it("mounts the newest row on the first render and reaches the end before paint", async () => {
    followTail.current = false;
    setPersistedChatScrollState(SESSION, { mode: "detached", scrollTop: 3000 });
    await render();
    expect(firstRange!.end).toBe(rows.length);
    expect(firstRange!.start).toBeGreaterThan(0);
    expect(firstPaint!.maximum).toBeGreaterThan(0);
    expect(firstPaint!.top).toBe(firstPaint!.maximum);
    expect(followTail.current).toBe(true);
  });
  it("mounts a saved reading anchor on the first render and preserves it before paint", async () => {
    setPersistedChatScrollState(SESSION, { mode: "detached", scrollTop: 6000,
      anchor: { key: "s60", ordinal: 0, offset: 0 } });
    await render();
    expect(firstRange!.start).toBeLessThanOrEqual(60);
    expect(firstRange!.end).toBeGreaterThan(60);
    expect(firstPaint!.top).toBeLessThan(firstPaint!.maximum);
    expect(followTail.current).toBe(false);
    expect(host.querySelector('[data-source-message-id="s60"]')!.getBoundingClientRect().top).toBe(0);
  });
  it("pins retained rows immediately when reactivated during a refresh", async () => {
    await render();
    await render(false);
    loading = true;
    scroller().scrollTop = 0;
    await render();
    expect(followTail.current).toBe(true);
    expect(scroller().scrollTop).toBe(scroller().scrollHeight - viewportHeight);
  });
  it("coalesces every scroll onto one rAF commit and never commits synchronously on the scroll event", async () => {
    await render();
    await move(scroller().scrollTop - 2990);
    frames.clear();
    const before = renders;
    // Small scrolls inside the mounted window coalesce into a single rAF with zero synchronous renders.
    await act(async () => {
      for (let index = 0; index < 8; index++) {
        scroller().scrollTop += 1;
        scroller().dispatchEvent(new Event("scroll", { bubbles: true }));
      }
    });
    expect(renders).toBe(before);
    expect(frames.size).toBe(1);
    await act(async () => {
      const callbacks = Array.from(frames.values());
      frames.clear();
      callbacks.forEach((callback) => callback(0));
    });
    expect(renders).toBe(before);

    // Scrolling within visible coverage across the proactive overscan margin schedules an async next-frame commit (no flushSync).
    const startBeforeShift = mountApi.range.start;
    const rendersBeforeInCoverageShift = renders;
    await act(async () => {
      scroller().scrollTop = mountApi.range.top + 50;
      scroller().dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    expect(renders).toBe(rendersBeforeInCoverageShift);
    expect(mountApi.range.start).toBe(startBeforeShift);
    expect(frames.size).toBe(1);
    await act(async () => {
      const callbacks = Array.from(frames.values());
      frames.clear();
      callbacks.forEach((callback) => callback(0));
    });
    expect(mountApi.range.start).toBeLessThan(startBeforeShift);

    // A jump outside the mounted window also commits on the next frame, never inside the scroll event.
    const rendersBeforeJump = renders;
    await act(async () => {
      scroller().scrollTop = 2000;
      scroller().dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    expect(renders).toBe(rendersBeforeJump);
    expect(frames.size).toBe(1);
    await act(async () => {
      const callbacks = Array.from(frames.values());
      frames.clear();
      callbacks.forEach((callback) => callback(0));
    });
    expect(mounted().some((row) => row.offsetTop >= 2000 && row.offsetTop < 2000 + VIEWPORT)).toBe(true);
  });
  it("keeps initial mount and hydrated content pinned without reader events", async () => {
    rows = [];
    loading = true;
    await render();
    rows = Array.from({ length: 220 }, (_, index) => ({ msg: { id: `m${index}`, sourceMessageId: `s${index}` }, height: 100 }));
    await render();
    expect(followTail.current).toBe(true);
    loading = false;
    await render();
    expect(followTail.current).toBe(true);
    expect(scroller().scrollTop).toBe(scroller().scrollHeight - viewportHeight);
    await act(async () => root.unmount());
    root = createRoot(host);
    await render();
    expect(followTail.current).toBe(true);
    expect(scroller().scrollTop).toBe(scroller().scrollHeight - viewportHeight);
  });
  it("never classifies an unreported programmatic top reset as reader movement", async () => {
    await render();
    scroller().scrollTop = 0;
    await render();
    expect(followTail.current).toBe(true);
    await act(async () => scrollApi.handleContentLayout());
    await move(scroller().scrollTop);
    expect(followTail.current).toBe(true);
    expect(scrollApi.showScrollDown).toBe(false);
    expect(scroller().scrollTop).toBe(scroller().scrollHeight - viewportHeight);
  });
  it("repairs resize events after inset shrink reaches layout without a chat commit", async () => {
    await render();
    for (const height of [586, 650, 572, 592, 650]) {
      await act(async () => {
        window.dispatchEvent(new Event("resize"));
        viewportHeight = height;
        const callbacks = Array.from(frames.values());
        frames.clear();
        callbacks.forEach((callback) => callback(0));
      });
      expect(followTail.current).toBe(true);
      expect(scroller().scrollHeight - scroller().clientHeight - scroller().scrollTop).toBe(0);
    }
  });
  it("renders a delayed arrival immediately for an already detached reader without evicting its top row", async () => {
    clearTranscriptWindows();
    const initial = Array.from({ length: 220 }, (_, i) => ({ id: `logical-${i}`, type: "assistant" as const, content: `row ${i}` }));
    commitTranscriptBatch(SESSION, { kind: "snapshot", authority: { sourceSessionId: "session", sessionBindingNonce: "nonce" },
      range: { start: 0, end: 22000 }, rows: initial });
    await act(async () => root.render(<LogicalHarness />));
    expect(logicalApi.newerMessageCount).toBe(0);
    const firstRow = logicalApi.enrichedMessages[0].msg.id;
    followTail.current = false;
    await act(async () => {
      commitTranscriptBatch(SESSION, { kind: "delta", authority: { sourceSessionId: "session", sessionBindingNonce: "nonce" },
        range: { start: 22000, end: 22200 }, rows: [
          { id: "delayed-user", type: "user", content: "reminder" },
          { id: "delayed-reply", type: "assistant", content: "reply" },
        ] });
      root.render(<LogicalHarness />);
    });
    expect(followTail.current).toBe(false);
    expect(logicalApi.newerMessageCount).toBe(0);
    expect(logicalApi.enrichedMessages[0].msg.id).toBe(firstRow);
    expect(logicalApi.enrichedMessages[logicalApi.enrichedMessages.length - 1].msg.content).toBe("reply");
    await act(async () => logicalApi.showLatest());
    expect(followTail.current).toBe(true);
    expect(logicalApi.newerMessageCount).toBe(0);
    expect(logicalApi.enrichedMessages[logicalApi.enrichedMessages.length - 1].msg.content).toBe("reply");
    await act(async () => root.unmount());
    root = createRoot(host);
    clearTranscriptWindows();
  });
  it("repairs inset-only and composer-height commits before observer delivery", async () => {
    await render();
    bottomInset = 42;
    await render();
    expect(scroller().scrollTop).toBe(scroller().scrollHeight - viewportHeight);
    viewportHeight = 422;
    await render();
    expect(scroller().scrollTop).toBe(scroller().scrollHeight - viewportHeight);
    expect(followTail.current).toBe(true);
  });
  it("retains detached mode and content through an extent clamp and delayed append", async () => {
    await render();
    await move(scroller().scrollTop - 300);
    const anchor = mounted().find((row) => row.offsetTop >= scroller().scrollTop) ?? mounted()[mounted().length - 1];
    const id = anchor.dataset.messageId!;
    const before = anchor.offsetTop - scroller().scrollTop;
    rows = rows.map((row) => row.msg.id === "m219" ? { ...row, height: 20 } : row);
    await render();
    expect(followTail.current).toBe(false);
    rows = [...rows, { msg: { id: "arrival", sourceMessageId: "reminder" }, height: 432 }];
    await render();
    expect(followTail.current).toBe(false);
    expect(host.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!.offsetTop - scroller().scrollTop).toBe(before);
    expect(scrollApi.showScrollDown).toBe(true);
  });
  it("bounds a 220-row tail, follows streamed growth, and releases warm rows", async () => {
    await render();
    expect(mounted().length).toBeLessThanOrEqual(60);
    expect(mounted()[mounted().length - 1]?.dataset.messageId).toBe("m219");
    expect(scroller().scrollTop).toBe(scroller().scrollHeight - VIEWPORT);
    rows = rows.map((row, index) => index === 219 ? { ...row, height: 900 } : row);
    await render();
    expect(scroller().scrollTop).toBe(scroller().scrollHeight - VIEWPORT);
    await render(false);
    expect(mounted()).toHaveLength(0);
    await render();
    expect(mounted()[mounted().length - 1]?.dataset.messageId).toBe("m219");
    expect(scroller().scrollTop).toBe(scroller().scrollHeight - VIEWPORT);
  });
  it("mounts an exact reveal before scrolling and retains overlapping DOM rows", async () => {
    await render();
    expect(scrollApi.revealMessage("s40")).toBe(false);
    await act(async () => { expect(mountApi.prepareMessage("s40")).toBe(true); });
    await act(async () => { expect(scrollApi.revealMessage("s40")).toBe(true); });
    expect(followTail.current).toBe(false);
    const target = host.querySelector<HTMLElement>('[data-message-id="m40"]')!;
    expect(target.offsetTop - scroller().scrollTop).toBe(0);
    await move(scroller().scrollTop + 100);
    expect(host.querySelector('[data-message-id="m40"]')).toBe(target);
    expect(mounted().length).toBeLessThanOrEqual(60);
  });
  it("restores content identity after warm history changes and after complete remount", async () => {
    prefixHeight = 300;
    await render();
    await move(10000);
    const anchor = mounted().find((row) => row.offsetTop >= scroller().scrollTop)!;
    const id = anchor.dataset.messageId!;
    const before = anchor.offsetTop - scroller().scrollTop;
    await render(false);
    rows = rows.slice(8);
    await render(false);
    await render();
    expect(host.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!.offsetTop - scroller().scrollTop).toBe(before);
    await act(async () => root.unmount());
    root = createRoot(host);
    followTail = { current: true };
    await render();
    expect(followTail.current).toBe(false);
    expect(host.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!.offsetTop - scroller().scrollTop).toBe(before);
  });
  it("falls back to bottom when the saved source row disappears while hidden", async () => {
    await render();
    await move(10000);
    await render(false);
    rows = rows.slice(150);
    await render();
    expect(followTail.current).toBe(true);
    expect(scroller().scrollTop).toBe(scroller().scrollHeight - viewportHeight);
  });
  it.each([422, 768, 900])("restores a source ordinal across hidden layout changes at viewport height %s", async (height) => {
    rows = rows.map((row, index) => ({ ...row, msg: { ...row.msg, sourceMessageId: `s${Math.floor(index / 3)}` } }));
    prefixHeight = 300;
    await render();
    await move(10037);
    const anchor = mounted().find((row) => row.offsetTop >= scroller().scrollTop)!;
    const source = anchor.dataset.sourceMessageId;
    const ordinal = anchor.dataset.sourceMessageOrdinal;
    const before = anchor.offsetTop - scroller().scrollTop;
    await render(false);
    await act(async () => scroller().dispatchEvent(new Event("scroll", { bubbles: true })));
    prefixHeight = 700;
    viewportHeight = height;
    rows = rows.map((row) => ({ ...row, msg: { ...row.msg, id: `rekey-${row.msg.id}` } }));
    await render();
    const restored = mounted().find((row) => row.dataset.sourceMessageId === source && row.dataset.sourceMessageOrdinal === ordinal)!;
    expect(restored).toBeDefined();
    expect(restored.offsetTop - scroller().scrollTop).toBe(before);
    expect(followTail.current).toBe(false);
    await act(async () => root.unmount());
    root = createRoot(host);
    followTail = { current: true };
    await render();
    const remounted = mounted().find((row) => row.dataset.sourceMessageId === source && row.dataset.sourceMessageOrdinal === ordinal)!;
    expect(remounted.offsetTop - scroller().scrollTop).toBe(before);
  });
  it("lets a command run at the top edge grow upward when an older page continues it", async () => {
    await render();
    await move(0);
    const below = () => host.querySelector<HTMLElement>('[data-message-id="m1"]')!.offsetTop - scroller().scrollTop;
    const before = below();
    const older = { msg: { id: "older", sourceMessageId: "older-source" }, height: 200 };
    for (const { above, height } of [{ above: [], height: 180 }, { above: [older], height: 420 }]) {
      topVersion += 1;
      rows = [...above, ...rows.map((row) => row.msg.id === "m0" ? { ...row, height } : row)];
      await render();
      expect(below()).toBe(before);
    }
  });
  it("holds the top row itself when it changes height without older rows", async () => {
    await render();
    await move(0);
    rows = rows.map((row) => row.msg.id === "m0" ? { ...row, height: 300 } : row);
    await render();
    expect(scroller().scrollTop).toBe(0);
  });
  it("holds a detached anchor through row growth, prepend and warm return", async () => {
    await render();
    await move(10000);
    const anchor = mounted().find((row) => row.offsetTop >= scroller().scrollTop)!;
    const id = anchor.dataset.messageId!;
    const before = anchor.offsetTop - scroller().scrollTop;
    rows = rows.map((row) => row.msg.id === mounted()[0].dataset.messageId ? { ...row, height: 700 } : row);
    await render();
    expect(host.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!.offsetTop - scroller().scrollTop).toBe(before);
    rows = [{ msg: { id: "older", sourceMessageId: "older-source" }, height: 200 }, ...rows];
    await render();
    expect(host.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!.offsetTop - scroller().scrollTop).toBe(before);
    await render(false);
    await render();
    expect(followTail.current).toBe(false);
    expect(host.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!.offsetTop - scroller().scrollTop).toBe(before);
  });
  it("stays pinned at the exact bottom while streaming, late image load above, and composer growth, then scrolls up without jumping", async () => {
    await render();
    expect(followTail.current).toBe(true);
    expect(scroller().scrollTop).toBe(scroller().scrollHeight - viewportHeight);

    // 1. Streaming text grows the last row chunk by chunk.
    for (let chunk = 1; chunk <= 5; chunk++) {
      rows = rows.map((row, idx) => idx === rows.length - 1 ? { ...row, height: 100 + chunk * 40 } : row);
      await render();
      await act(async () => scrollApi.handleContentLayout());
      expect(followTail.current).toBe(true);
      expect(scroller().scrollTop).toBe(scroller().scrollHeight - viewportHeight);
    }

    // 2. Late image loads in an earlier mounted row above the viewport.
    const aboveId = mounted()[1].dataset.messageId!;
    rows = rows.map((row) => row.msg.id === aboveId ? { ...row, height: 420 } : row);
    await render();
    await act(async () => scrollApi.handleContentLayout());
    expect(followTail.current).toBe(true);
    expect(scroller().scrollTop).toBe(scroller().scrollHeight - viewportHeight);

    // 3. Composer grows (viewport shrinks 500 -> 360 and bottomInset grows).
    viewportHeight = 360;
    bottomInset = 140;
    await render();
    await act(async () => scrollApi.handleContentLayout());
    expect(followTail.current).toBe(true);
    expect(scroller().scrollTop).toBe(scroller().scrollHeight - viewportHeight);

    // 4. First scroll up after pinned streaming detaches smoothly at the exact target offset without jumping.
    const targetTop = scroller().scrollTop - 180;
    await move(targetTop);
    expect(followTail.current).toBe(false);
    expect(scroller().scrollTop).toBe(targetTop);
  });
  it("clears stale reading anchor when re-pinned via followSend so detaching at the bottom never unmounts the tail", async () => {
    await render();
    // 1. Scroll up to read an older row around m50 -> records anchorRef at m50.
    await move(5000);
    expect(followTail.current).toBe(false);
    expect(mounted().some((row) => row.dataset.messageId === "m50")).toBe(true);

    // 2. Return to the bottom by sending a message (TabSessionChat.followSentMessage calls showLatest() which sets followTail=true, then followSend() -> pinToBottom).
    await act(async () => {
      rows = [...rows, { msg: { id: "m220", sourceMessageId: "s220" }, height: 100 }];
      followTail.current = true;
      scrollApi.followSend();
    });
    await render();
    expect(followTail.current).toBe(true);
    expect(scroller().scrollTop).toBe(scroller().scrollHeight - viewportHeight);
    expect(mounted().some((row) => row.dataset.messageId === "m220")).toBe(true);

    // 3. Detach at the bottom (e.g. touch scroll up / Load earlier) and render BEFORE rAF onScroll runs:
    // stale anchor m50 must NOT unmount the visible tail into blank rows.
    const bottomBeforeDetach = scroller().scrollTop;
    await act(async () => {
      scrollApi.detach();
    });
    await render();
    expect(followTail.current).toBe(false);
    expect(scroller().scrollTop).toBe(bottomBeforeDetach);
    expect(mounted().some((row) => row.dataset.messageId === "m220")).toBe(true);
    expect(mounted().some((row) => row.dataset.messageId === "m50")).toBe(false);
  });
  it("restores a checkpoint within 2px after reload when a straddling row above grows by 20px on second commit", async () => {
    viewportHeight = 900;
    rows = rows.map((row) => row.msg.id === "m208" ? { ...row, height: 1120 } : row);
    await render();
    const m209 = host.querySelector<HTMLElement>('[data-message-id="m209"]')!;
    await move(m209.offsetTop - 50);
    expect(followTail.current).toBe(false);
    expect(host.querySelector<HTMLElement>('[data-message-id="m209"]')!.offsetTop - scroller().scrollTop).toBe(50);

    // Reload with cold collapsible measurement cache: commit 1 renders straddling m208 without its 20px bar.
    await act(async () => root.unmount());
    root = createRoot(host);
    followTail = { current: true };
    rows = rows.map((row) => row.msg.id === "m208" ? { ...row, height: 1100 } : row);
    await render();
    expect(followTail.current).toBe(false);
    expect(host.querySelector<HTMLElement>('[data-message-id="m209"]')!.offsetTop - scroller().scrollTop).toBe(50);

    // Commit 2 mounts the 20px collapsible bar on straddling m208; m209 must stay at exact +50px.
    rows = rows.map((row) => row.msg.id === "m208" ? { ...row, height: 1120 } : row);
    await render();
    expect(host.querySelector<HTMLElement>('[data-message-id="m209"]')!.offsetTop - scroller().scrollTop).toBe(50);
  });

  it("preserves detached reading position within 2px across tab switch away and back after media scroll compensation", async () => {
    viewportHeight = 720;
    await render(true);
    const m205 = host.querySelector<HTMLElement>('[data-message-id="m205"]')!;
    await move(m205.offsetTop - 50);
    expect(followTail.current).toBe(false);
    const beforeOffset = host.querySelector<HTMLElement>('[data-message-id="m205"]')!.offsetTop - scroller().scrollTop;
    expect(beforeOffset).toBe(50);

    // An image above m205 settles and triggers a programmatic scroll write before the tab hides.
    const above = host.querySelector<HTMLElement>('[data-chat-window-row="m200"]')!;
    const img = document.createElement("img");
    img.src = "/qa-stress-assets/200.png";
    above.appendChild(img);
    rows = rows.map((row) => row.msg.id === "m200" ? { ...row, height: row.height + 240 } : row);
    await render(true);
    await act(async () => {
      img.dispatchEvent(new Event("load"));
      scroller().dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    const offsetBeforeSwitch = host.querySelector<HTMLElement>('[data-message-id="m205"]')!.offsetTop - scroller().scrollTop;
    expect(Math.abs(offsetBeforeSwitch - beforeOffset)).toBeLessThanOrEqual(2);

    // Tab switch away: viewport collapses and resets scrollTop to 0 as display:none does.
    viewportHeight = 0;
    scroller().scrollTop = 0;
    await render(false);

    // Tab switch back: restored reading anchor must match within 2px.
    viewportHeight = 720;
    await render(true);
    expect(followTail.current).toBe(false);
    const offsetAfterSwitch = host.querySelector<HTMLElement>('[data-message-id="m205"]')!.offsetTop - scroller().scrollTop;
    expect(Math.abs(offsetAfterSwitch - offsetBeforeSwitch)).toBeLessThanOrEqual(2);
  });
});

describe("paged Home viewport intent", () => {
  const MB = 1024 * 1024;
  const authority = { sourceSessionId: "paged-home", sessionBindingNonce: "nonce" };
  const makePage = (prefix: string, count: number): NormalizedChatMessage[] =>
    Array.from({ length: count }, (_, index) => ({ id: `${prefix}-${index}`, type: "assistant", content: `${prefix}-${index}` }));

  function mountPagedHarness(
    loadOlderPage: (beforeOffset: number, maxBytes: number, signal: AbortSignal) => Promise<OlderChatPage | null>,
    rowHeight = 120,
  ) {
    let view!: ReturnType<typeof useChatWindowView>;
    function PagedHomeHarness() {
      const scrollRef = useRef<HTMLDivElement | null>(null);
      const userScrollingRef = useRef(false);
      const mountedRangeKeysRef = useRef<MountedEnrichRange | null>(null);
      const { anchorKey, transcript } = useTranscriptWindow(SESSION);
      view = useChatWindowView({
        tabId: SESSION,
        windowKey: SESSION,
        transcript,
        anchorKey,
        followTailRef: followTail,
        mountedRangeKeysRef,
        loadOlderPage,
      });
      const prependVersion = useMemo(() => topRowVersion(view.enrichedMessages[0]?.item), [view.enrichedMessages[0]?.item]);
      mountApi = useMountedChatWindow({
        rows: view.enrichedMessages,
        scrollRef,
        active: true,
        followTailRef: followTail,
        sessionKey: SESSION,
        prependVersion,
        userScrollingRef,
        mountedRangeKeysRef,
      });
      const contentVersion = useMemo(
        () => ({ rows: view.enrichedMessages, start: mountApi.range.start, end: mountApi.range.end, revision: mountApi.revision }),
        [view.enrichedMessages, mountApi.range.start, mountApi.range.end, mountApi.revision],
      );
      scrollApi = useChatScroll({
        scrollRef,
        contentRef: mountApi.contentRef,
        sessionKey: SESSION,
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
        onJumpToTop: mountApi.jumpToTop,
        olderHistory: {
          hasMore: view.hasHiddenOlder || view.canBackfillOlder,
          loading: view.backfillLoading,
          stopped: view.olderResting,
          resume: view.resumeOlder,
          load: () => view.loadOlder(false),
        },
        onJumpToLatest: () => {
          view.showLatest();
          mountApi.jumpToTail();
        },
        onModeChange: (mode) => view.setHistoryReading(mode === "detached"),
        newerCount: view.hasNewerMessages ? Math.max(1, view.newerMessageCount) : 0,
        onNewerEdge: view.revealNewer,
      });
      useOlderRowsReveal(view, scrollApi.gestureOwned);
      const selection = useChatMessageSelection({ tabId: SESSION, rows: view.enrichedMessages, agent: "Stress", surfaceRef: scrollRef });
      return (
        <div
          data-testid="scroller"
          tabIndex={-1}
          ref={(element) => {
            scrollRef.current = element;
            if (!element || Object.prototype.hasOwnProperty.call(element, "scrollHeight")) return;
            let top = 0;
            const max = () => Math.max(0, extent(element) - viewportHeight);
            Object.defineProperties(element, {
              clientHeight: { configurable: true, get: () => viewportHeight },
              scrollHeight: { configurable: true, get: () => extent(element) },
              scrollTop: { configurable: true, get: () => Math.min(top, max()), set: (value: number) => { top = Math.max(0, Math.min(value, max())); } },
            });
          }}
          onScroll={scrollApi.handleScroll}
        >
          <div ref={mountApi.extentGuardRef}>
            <div ref={mountApi.contentRef}>
              <div style={{ height: prefixHeight }} />
              <div ref={mountApi.topSpacerRef} />
              <div ref={mountApi.rowsRef}>
                {view.enrichedMessages.slice(mountApi.range.start, mountApi.range.end).map(({ msg }, index) => (
                  <div key={msg.id} data-chat-window-row={msg.id} data-height={rowHeight}>
                    <div
                      tabIndex={-1}
                      data-message-id={msg.id}
                      data-source-message-id={msg.sourceMessageId ?? msg.id}
                      data-source-message-ordinal={mountApi.identities[mountApi.range.start + index].ordinal}
                      onMouseDown={(event) => selection.rowHandlers.rowMouseDown(msg.id, event)}
                    >
                      <div data-message-gutter="" data-side="start" />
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
    return {
      render: () => act(async () => root.render(<PagedHomeHarness />)),
      view: () => view,
    };
  }

  it("loads every older page through the viewport intent path and lands on row zero at scrollTop 0", async () => {
    prefixHeight = 32;
    const pages = [makePage("p0", 100), makePage("p1", 100), makePage("p2", 100), makePage("p3", 100)];
    const reads: number[] = [];
    commitTranscriptBatch(SESSION, { kind: "snapshot", authority, range: { start: 3 * MB, end: 4 * MB }, rows: pages[3] });
    const harness = mountPagedHarness(async (before) => {
      const start = before - MB;
      const pageIndex = start / MB;
      reads.push(pageIndex);
      const pageRows = pages[pageIndex];
      return commitTranscriptBatch(SESSION, { kind: "backfill", authority, range: { start, end: before }, rows: pageRows }, !followTail.current) === "adopted"
        ? { cursor: start, consumedBytes: MB, rows: pageRows.length, messages: pageRows }
        : null;
    });
    await harness.render();
    expect(followTail.current).toBe(true);
    expect(mounted()[mounted().length - 1]?.dataset.messageId).toBe("p3-99");

    scroller().focus();
    const homeEvent = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, code: "Home" });
    await act(async () => {
      scroller().dispatchEvent(homeEvent);
    });
    expect(homeEvent.defaultPrevented).toBe(true);
    expect(reads).toEqual([2, 1, 0]);
    expect(harness.view().canBackfillOlder).toBe(false);
    expect(harness.view().hasHiddenOlder).toBe(false);
    expect(harness.view().backfillNotice).toBe("exhausted");
    expect(followTail.current).toBe(false);
    expect(mountApi.range.start).toBe(0);
    expect(mountApi.topSpacerRef.current!.style.height).toBe("0px");
    expect(scroller().scrollTop).toBe(0);
    expect(mounted()[0]?.dataset.messageId).toBe("p0-0");
    expect(mounted()[0]!.offsetTop - scroller().scrollTop).toBe(prefixHeight);
    expect(document.activeElement).toBe(scroller());

    // Pressing End after reaching conversation start still returns cleanly to the latest row.
    const endEvent = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, code: "End" });
    await act(async () => {
      scroller().dispatchEvent(endEvent);
    });
    expect(endEvent.defaultPrevented).toBe(true);
    expect(followTail.current).toBe(true);
    expect(scroller().scrollHeight - scroller().clientHeight - scroller().scrollTop).toBe(0);
    expect(mounted()[mounted().length - 1]?.dataset.messageId).toBe("p3-99");
  });

  it("walks in-memory hidden older rows to row zero at scrollTop 0", async () => {
    const all = makePage("mem", 350);
    commitTranscriptBatch(SESSION, { kind: "snapshot", authority, range: { start: 0, end: MB }, rows: all });
    const harness = mountPagedHarness(async () => null);
    await harness.render();
    expect(harness.view().hasHiddenOlder).toBe(true);
    expect(harness.view().canBackfillOlder).toBe(false);

    scroller().focus();
    const homeEvent = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, code: "Home" });
    await act(async () => {
      scroller().dispatchEvent(homeEvent);
    });
    expect(homeEvent.defaultPrevented).toBe(true);
    expect(harness.view().hasHiddenOlder).toBe(false);
    expect(mountApi.range.start).toBe(0);
    expect(scroller().scrollTop).toBe(0);
    expect(mounted()[0]?.dataset.messageId).toBe("mem-0");
  });

  it("cancels an in-flight paged Home seek when the user scrolls and keeps their reading anchor", async () => {
    const pages = [makePage("c0", 100), makePage("c1", 100), makePage("c2", 100)];
    const reads: number[] = [];
    let releasePage1!: () => void;
    const page1Gate = new Promise<void>((resolve) => { releasePage1 = resolve; });
    commitTranscriptBatch(SESSION, { kind: "snapshot", authority, range: { start: 2 * MB, end: 3 * MB }, rows: pages[2] });
    const harness = mountPagedHarness(async (before) => {
      const start = before - MB;
      const pageIndex = start / MB;
      reads.push(pageIndex);
      if (pageIndex === 1) await page1Gate;
      const pageRows = pages[pageIndex];
      return commitTranscriptBatch(SESSION, { kind: "backfill", authority, range: { start, end: before }, rows: pageRows }, !followTail.current) === "adopted"
        ? { cursor: start, consumedBytes: MB, rows: pageRows.length, messages: pageRows }
        : null;
    });
    await harness.render();

    scroller().focus();
    await act(async () => {
      scroller().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, code: "Home" }));
    });
    expect(reads).toEqual([1]);
    expect(scroller().scrollTop).toBe(0);

    // User scrolls down while page 1 is still loading.
    await act(async () => {
      scroller().dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 200 }));
      scroller().scrollTop = 600;
      scroller().dispatchEvent(new Event("scroll", { bubbles: true }));
      scroller().dispatchEvent(new Event("scrollend"));
      const callbacks = Array.from(frames.values());
      frames.clear();
      callbacks.forEach((callback) => callback(0));
    });
    const anchorRow = mounted().find((row) => row.offsetTop >= scroller().scrollTop)!;
    const anchorId = anchorRow.dataset.messageId!;
    const anchorBefore = anchorRow.offsetTop - scroller().scrollTop;

    // Resolving page 1 must hold the user's scrolled anchor and must not pull them back to 0 or load page 0.
    await act(async () => {
      releasePage1();
    });
    expect(reads).toEqual([1]);
    expect(scroller().scrollTop).toBeGreaterThan(600);
    expect(host.querySelector<HTMLElement>(`[data-message-id="${anchorId}"]`)!.offsetTop - scroller().scrollTop).toBe(anchorBefore);
  });

  it("settles cleanly on a stalled page without looping and resumes on a subsequent Home at scrollTop 0", async () => {
    const pages = [makePage("r0", 100), makePage("r1", 100), makePage("r2", 100)];
    const reads: number[] = [];
    let stallFirst = true;
    commitTranscriptBatch(SESSION, { kind: "snapshot", authority, range: { start: 2 * MB, end: 3 * MB }, rows: pages[2] });
    const harness = mountPagedHarness(async (before) => {
      const start = before - MB;
      const pageIndex = start / MB;
      reads.push(pageIndex);
      if (stallFirst) {
        stallFirst = false;
        return { cursor: before, consumedBytes: 0, rows: 0 };
      }
      const pageRows = pages[pageIndex];
      return commitTranscriptBatch(SESSION, { kind: "backfill", authority, range: { start, end: before }, rows: pageRows }, !followTail.current) === "adopted"
        ? { cursor: start, consumedBytes: MB, rows: pageRows.length, messages: pageRows }
        : null;
    });
    await harness.render();

    scroller().focus();
    await act(async () => {
      scroller().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, code: "Home" }));
    });
    expect(reads).toEqual([1]);
    expect(harness.view().backfillNotice).toBe("stalled_cursor");
    expect(scroller().scrollTop).toBe(0);
    expect(mounted()[0]?.dataset.messageId).toBe("r2-0");

    // Pressing Home again while already at scrollTop 0 retries and reaches the true conversation start.
    const retryHome = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, code: "Home" });
    await act(async () => {
      scroller().dispatchEvent(retryHome);
    });
    expect(retryHome.defaultPrevented).toBe(true);
    expect(reads).toEqual([1, 1, 0]);
    expect(harness.view().canBackfillOlder).toBe(false);
    expect(scroller().scrollTop).toBe(0);
    expect(mounted()[0]?.dataset.messageId).toBe("r0-0");
  });

  it("reaches row zero on the 220-row 28-tail stress fixture after clicking the message gutter from body focus", async () => {
    const KB = 1024;
    const all: NormalizedChatMessage[] = Array.from({ length: 220 }, (_, index) => ({
      id: `stress-row-${String(index).padStart(3, "0")}`,
      type: index % 2 ? "user" : "assistant",
      content: `STRESS-${String(index).padStart(3, "0")}`,
    }));
    const tail = all.length - 28;
    const reads: number[] = [];
    commitTranscriptBatch(SESSION, { kind: "snapshot", authority, range: { start: tail * KB, end: all.length * KB }, rows: all.slice(tail) });
    const harness = mountPagedHarness(async (before) => {
      const end = Math.min(all.length, Math.max(0, Math.floor(before / KB)));
      const start = Math.max(0, end - 100);
      reads.push(start);
      const pageRows = all.slice(start, end);
      return commitTranscriptBatch(SESSION, { kind: "backfill", authority, range: { start: start * KB, end: end * KB }, rows: pageRows }, !followTail.current) === "adopted"
        ? { cursor: start * KB, consumedBytes: (end - start) * KB, rows: pageRows.length, messages: pageRows }
        : null;
    });
    await harness.render();
    expect(document.activeElement).toBe(document.body);
    const tailRow = mounted()[mounted().length - 1]!;
    expect(tailRow.dataset.messageId).toBe("stress-row-219");

    // Clicking the left message gutter from body focus must move focus into the conversation so Home runs start seek.
    const gutter = tailRow.querySelector<HTMLElement>("[data-message-gutter]")!;
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
    await act(async () => {
      gutter.dispatchEvent(down);
      document.body.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(down.defaultPrevented).toBe(true);
    expect(scroller().contains(document.activeElement)).toBe(true);

    const homeEvent = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, code: "Home" });
    await act(async () => {
      document.activeElement!.dispatchEvent(homeEvent);
    });
    expect(homeEvent.defaultPrevented).toBe(true);
    expect(reads).toEqual([92, 0]);
    expect(harness.view().canBackfillOlder).toBe(false);
    expect(harness.view().hasHiddenOlder).toBe(false);
    expect(mountApi.range.start).toBe(0);
    expect(scroller().scrollTop).toBe(0);
    expect(mounted()[0]?.dataset.messageId).toBe("stress-row-000");
  });

  it("wheels smoothly to row zero after Home then End through rows with pending fractional images and subpixel scrollHeight rounding", async () => {
    clearRememberedChatImageSizes();
    viewportHeight = 900;
    const KB = 1024;
    const all: NormalizedChatMessage[] = Array.from({ length: 220 }, (_, index) => ({
      id: `stress-row-${String(index).padStart(3, "0")}`,
      type: index % 2 ? "user" : "assistant",
      content: `STRESS-${String(index).padStart(3, "0")}`,
    }));
    const tail = all.length - 28;
    commitTranscriptBatch(SESSION, { kind: "snapshot", authority, range: { start: tail * KB, end: all.length * KB }, rows: all.slice(tail) });

    let sentinelNotify: ((intersecting: boolean) => void) | null = null;
    let programmaticWritesDuringWheel = 0;
    let inWheel = false;
    let view!: ReturnType<typeof useChatWindowView>;

    function ImagePagedHarness() {
      const scrollRef = useRef<HTMLDivElement | null>(null);
      const userScrollingRef = useRef(false);
      const mountedRangeKeysRef = useRef<MountedEnrichRange | null>(null);
      const { anchorKey, transcript } = useTranscriptWindow(SESSION);
      view = useChatWindowView({
        tabId: SESSION,
        windowKey: SESSION,
        transcript,
        anchorKey,
        followTailRef: followTail,
        mountedRangeKeysRef,
        loadOlderPage: async (before) => {
          const end = Math.min(all.length, Math.max(0, Math.floor(before / KB)));
          const start = Math.max(0, end - 100);
          const pageRows = all.slice(start, end);
          return commitTranscriptBatch(SESSION, { kind: "backfill", authority, range: { start: start * KB, end: end * KB }, rows: pageRows }, !followTail.current) === "adopted"
            ? { cursor: start * KB, consumedBytes: (end - start) * KB, rows: pageRows.length, messages: pageRows }
            : null;
        },
      });
      const prependVersion = useMemo(() => topRowVersion(view.enrichedMessages[0]?.item), [view.enrichedMessages[0]?.item]);
      mountApi = useMountedChatWindow({
        rows: view.enrichedMessages,
        scrollRef,
        active: true,
        followTailRef: followTail,
        sessionKey: SESSION,
        prependVersion,
        userScrollingRef,
        mountedRangeKeysRef,
      });
      const contentVersion = useMemo(
        () => ({ rows: view.enrichedMessages, start: mountApi.range.start, end: mountApi.range.end, revision: mountApi.revision }),
        [view.enrichedMessages, mountApi.range.start, mountApi.range.end, mountApi.revision],
      );
      scrollApi = useChatScroll({
        scrollRef,
        contentRef: mountApi.contentRef,
        sessionKey: SESSION,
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
        onJumpToTop: mountApi.jumpToTop,
        olderHistory: {
          hasMore: view.hasHiddenOlder || view.canBackfillOlder,
          loading: view.backfillLoading,
          stopped: view.olderResting,
          resume: view.resumeOlder,
          load: () => view.loadOlder(false),
        },
        onJumpToLatest: () => {
          view.showLatest();
          mountApi.jumpToTail();
        },
        onModeChange: (mode) => view.setHistoryReading(mode === "detached"),
        newerCount: view.hasNewerMessages ? Math.max(1, view.newerMessageCount) : 0,
        onNewerEdge: view.revealNewer,
      });
      useOlderRowsReveal(view, scrollApi.gestureOwned);
      return (
        <div
          data-testid="scroller"
          tabIndex={-1}
          ref={(element) => {
            scrollRef.current = element;
            if (!element || Object.prototype.hasOwnProperty.call(element, "scrollHeight")) return;
            let top = 0;
            // Mirrors Blink ceiling integer scrollHeight 0.4px above fractional naturalMaximum (e.g. 2200/1200 images).
            const roundedHeight = () => Math.ceil(extent(element));
            const max = () => Math.max(0, roundedHeight() - viewportHeight);
            Object.defineProperties(element, {
              clientHeight: { configurable: true, get: () => viewportHeight },
              scrollHeight: { configurable: true, get: () => roundedHeight() },
              scrollTop: {
                configurable: true,
                get: () => Math.min(top, max()),
                set: (value: number) => {
                  if (inWheel) programmaticWritesDuringWheel += 1;
                  top = Math.max(0, Math.min(Math.round(value), max()));
                },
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
                olderMessageLabel="Load previous"
                sessionKey={SESSION}
                userScrollingRef={userScrollingRef}
                gestureOwned={scrollApi.gestureOwned}
                onReadUp={view.resumeOlder}
                onLoadOlder={() => view.loadOlder(false) !== false}
                createObserver={(callback) => {
                  sentinelNotify = callback;
                  return { observe() {}, disconnect() { if (sentinelNotify === callback) sentinelNotify = null; } };
                }}
              />
              <div ref={mountApi.topSpacerRef} />
              <div ref={mountApi.rowsRef}>
                <HoldWhileHidden visible>
                  {view.enrichedMessages.slice(mountApi.range.start, mountApi.range.end).map(({ msg }, index) => {
                    const num = Number(msg.id.slice(-3));
                    const rowHeight = num % 6 === 0 ? 110.6 : 110;
                    return (
                      <div key={msg.id} data-chat-window-row={msg.id} data-height={rowHeight}>
                        <div
                          tabIndex={-1}
                          data-message-id={msg.id}
                          data-source-message-id={msg.sourceMessageId ?? msg.id}
                          data-source-message-ordinal={mountApi.identities[mountApi.range.start + index].ordinal}
                        >
                          {msg.id}
                          {num % 2 === 0 && num !== 218 && <MarkdownImage src={`/qa-stress-assets/${String(num).padStart(3, "0")}.png`} alt={msg.id} />}
                        </div>
                      </div>
                    );
                  })}
                </HoldWhileHidden>
              </div>
              <div ref={mountApi.bottomSpacerRef} />
            </div>
          </div>
        </div>
      );
    }

    await act(async () => root.render(<ImagePagedHarness />));
    scroller().focus();
    await act(async () => {
      scroller().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, code: "Home" }));
    });
    expect(mounted()[0]?.dataset.messageId).toBe("stress-row-000");

    await act(async () => {
      scroller().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, code: "End" }));
    });
    expect(followTail.current).toBe(true);
    expect(mounted()[mounted().length - 1]?.dataset.messageId).toBe("stress-row-219");
    const endScrollTop = scroller().scrollTop;
    expect(endScrollTop).toBeGreaterThan(2000);

    // Repeated desktop wheel-up strokes must immediately detach, never stall near row 216, and page all the way to row 000.
    const step = Math.round(viewportHeight * 0.68);
    let steps = 0;
    while (!mounted().some((row) => row.dataset.messageId === "stress-row-000") && steps < 120) {
      steps += 1;
      const before = scroller().scrollTop;
      await act(async () => {
        inWheel = true;
        scroller().dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -step }));
        inWheel = false;
        scroller().scrollTop = Math.max(0, before - step);
        scroller().dispatchEvent(new Event("scroll", { bubbles: true }));
        const callbacks = Array.from(frames.values());
        frames.clear();
        callbacks.forEach((callback) => callback(0));
        scroller().dispatchEvent(new Event("scrollend"));
      });
      if (steps === 1) {
        expect(programmaticWritesDuringWheel).toBe(0);
        expect(followTail.current).toBe(false);
        expect(scroller().scrollTop).toBeLessThan(endScrollTop);
      }
      // When approaching top of the loaded slice, trigger the history sentinel and settle any newly mounted pending images.
      if (scroller().scrollTop <= viewportHeight * 2 && sentinelNotify && (view.hasHiddenOlder || view.canBackfillOlder)) {
        await act(async () => { sentinelNotify?.(true); });
      }
      const pendingImgs = Array.from(scroller().querySelectorAll<HTMLImageElement>('img[data-chat-img-pending="pending"]'));
      if (pendingImgs.length > 0) {
        await act(async () => {
          for (const img of pendingImgs) {
            Object.defineProperties(img, {
              naturalWidth: { configurable: true, value: 360 },
              naturalHeight: { configurable: true, value: 125 },
              complete: { configurable: true, value: true },
            });
            img.dispatchEvent(new Event("load"));
          }
        });
      }
    }

    expect(programmaticWritesDuringWheel).toBe(0);
    expect(mounted().some((row) => row.dataset.messageId === "stress-row-000")).toBe(true);
    expect(steps).toBeLessThan(120);
    clearRememberedChatImageSizes();
  });
});
