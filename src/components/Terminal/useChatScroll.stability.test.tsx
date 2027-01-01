import { act, useLayoutEffect, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  beginHostAttach,
  beginHostBackfill,
  createHostList,
  receiveHostBackfill,
  receiveHostChange,
  receiveHostPage,
  type HostListState,
  type HostTranscriptRow,
  type NormalizedChatMessage,
  type TimelineItem,
} from "@codeterm/chat-core";
import { clearPersistedChatScrollState } from "./chatViewport";
import {
  chatWindowAnchorIdentity,
  chatWindowRange,
  rekeyedChatWindowAnchor,
  timelineItemKey,
} from "./chatWindow";
import { useChatScroll, type UseChatScrollResult } from "./useChatScroll";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION = "tab-stability:session";
const EPOCH = "epoch-1";
const RETENTION_LIMIT = 24;
const ROW_HEIGHT = 50;
const VIEWPORT = 400;
const TRANSCRIPT_TYPES = ["assistant", "user", "tool_call", "tool_result", "image", "assistant"] as const;

class RecordingResizeObserver {
  static instances = new Set<RecordingResizeObserver>();
  readonly targets = new Set<Element>();
  private readonly callback: ResizeObserverCallback;
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    RecordingResizeObserver.instances.add(this);
  }
  observe(target: Element): void { this.targets.add(target); }
  unobserve(target: Element): void { this.targets.delete(target); }
  disconnect(): void {
    this.targets.clear();
    RecordingResizeObserver.instances.delete(this);
  }
  deliver(): void { this.callback([], this as unknown as ResizeObserver); }
}

let transcript: HostListState;
let revision = 0;
let sourceLog: HostTranscriptRow[];
let optimistic: NormalizedChatMessage[];
const heights = new Map<string, number>();
const followTail = { current: true };
let modeChanges: string[] = [];
let hook: UseChatScrollResult | null = null;
let root: Root | null = null;
let host: HTMLElement | null = null;
let commitStreamingHeight: ((height: number) => void) | null = null;
let committedBottomGaps: number[] = [];

function StreamingRows({ rows }: { rows: NormalizedChatMessage[] }) {
  const [streamingHeight, setStreamingHeight] = useState<number | null>(null);
  commitStreamingHeight = setStreamingHeight;
  useLayoutEffect(() => {
    hook!.handleContentLayout();
    const el = scroll();
    committedBottomGaps.push(el.scrollHeight - el.scrollTop - el.clientHeight);
  });
  return <div>{rows.map((row, index) => (
    <div
      key={row.id}
      data-message-id={row.id}
      data-source-message-id={sourceKey(row)}
      data-height={streamingHeight != null && index === rows.length - 2
        ? streamingHeight : heights.get(sourceKey(row)) ?? ROW_HEIGHT}
    >
      {row.content}
    </div>
  ))}</div>;
}

function sourceKey(row: NormalizedChatMessage): string {
  return row.sourceMessageId ?? row.id;
}

function Harness({ rows, active }: { rows: NormalizedChatMessage[]; active: boolean }) {
  hook = useChatScroll({
    sessionKey: SESSION,
    active,
    loading: false,
    messageCount: rows.length,
    contentVersion: rows,
    prependVersion: rows[0]?.id ?? null,
    followTailRef: followTail,
    onModeChange: (mode) => modeChanges.push(mode),
  });
  return (
    <div ref={hook.scrollRef} data-testid="scroll">
      <StreamingRows rows={rows} />
    </div>
  );
}

function scroll(): HTMLElement {
  const el = host?.querySelector<HTMLElement>('[data-testid="scroll"]');
  if (!el) throw new Error("chat scroller is not mounted");
  return el;
}

function domRows(): HTMLElement[] {
  return Array.from(scroll().querySelectorAll<HTMLElement>("[data-message-id]"));
}

function rowBySource(source: string): HTMLElement {
  const row = scroll().querySelector<HTMLElement>(`[data-source-message-id="${source}"]`);
  if (!row) throw new Error(`no rendered row for source ${source}`);
  return row;
}

function stubScrollerGeometry(el: HTMLElement): void {
  let top = 0;
  const contentHeight = () => Array.from(el.querySelectorAll<HTMLElement>("[data-height]"))
    .reduce((sum, row) => sum + Number(row.getAttribute("data-height")), 0);
  const maxTop = () => Math.max(0, contentHeight() - VIEWPORT);
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => VIEWPORT });
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => Math.max(VIEWPORT, contentHeight()) });
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get: () => {
      top = Math.min(top, maxTop());
      return top;
    },
    set: (value: number) => { top = Math.max(0, Math.min(value, maxTop())); },
  });
}

function visibleRows(): NormalizedChatMessage[] {
  return [...(transcript.rows as NormalizedChatMessage[]), ...optimistic];
}

function sourceRow(type: string, extra: Partial<NormalizedChatMessage> = {}): HostTranscriptRow {
  const index = sourceLog.length;
  const row = {
    id: `src-${index}`,
    type: type as NormalizedChatMessage["type"],
    content: `${type} ${index}`,
    timestamp: String(10_000 + index),
    seq: index,
    ...extra,
  } as HostTranscriptRow;
  sourceLog.push(row);
  return row;
}

function appendDelta(row: HostTranscriptRow): void {
  revision += 1;
  if (transcript.phase !== "attached") {
    const attaching = beginHostAttach(transcript);
    transcript = receiveHostPage(attaching, attaching.generation, {
      epoch: EPOCH, revision, rows: [row], start: row.seq, end: row.seq + 1, older: row.seq > 0 ? "available" : "complete",
    });
    return;
  }
  const next = receiveHostChange(transcript, { epoch: EPOCH, revision, upserts: [row], removals: [], appends: [] });
  if (next.rows.length <= RETENTION_LIMIT) {
    transcript = next;
    return;
  }
  const kept = next.rows.slice(next.rows.length - RETENTION_LIMIT);
  const start = kept[0].seq;
  const attaching = beginHostAttach(next);
  transcript = receiveHostPage(attaching, attaching.generation, {
    epoch: EPOCH, revision: revision + 1, rows: kept, start, end: row.seq + 1, older: start > 0 ? "available" : "complete",
  });
  revision += 1;
}

function fill(count: number): void {
  for (let index = 0; index < count; index += 1) {
    appendDelta(sourceRow(TRANSCRIPT_TYPES[index % TRANSCRIPT_TYPES.length]));
  }
}

function refreshRetainedTail(): void {
  const start = transcript.start;
  revision += 1;
  const attaching = beginHostAttach(transcript);
  transcript = receiveHostPage(attaching, attaching.generation, {
    epoch: EPOCH, revision, rows: sourceLog.slice(start), start, end: sourceLog.length, older: start > 0 ? "available" : "complete",
  });
}

async function mount(): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<Harness rows={visibleRows()} active={false} />));
  stubScrollerGeometry(scroll());
  await act(async () => root!.render(<Harness rows={visibleRows()} active />));
}

async function unmount(): Promise<void> {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  root = null;
  host = null;
}

async function update(): Promise<void> {
  await act(async () => root!.render(<Harness rows={visibleRows()} active />));
}

async function userScrollTo(scrollTop: number): Promise<void> {
  const el = scroll();
  await act(async () => {
    el.dispatchEvent(new WheelEvent("wheel", { deltaY: scrollTop - el.scrollTop, bubbles: true }));
    el.scrollTop = scrollTop;
    hook!.handleScroll({ currentTarget: el } as never);
    el.dispatchEvent(new Event("scrollend"));
  });
}

async function deliverScrollEvent(): Promise<void> {
  await act(async () => hook!.handleScroll({ currentTarget: scroll() } as never));
}

async function asyncHeightChange(source: string, height: number): Promise<void> {
  heights.set(source, height);
  rowBySource(source).setAttribute("data-height", String(height));
  await act(async () => {
    for (const observer of RecordingResizeObserver.instances) observer.deliver();
  });
}

function expectPinnedToBottom(): void {
  const el = scroll();
  expect(el.scrollTop).toBe(el.scrollHeight - el.clientHeight);
  expect(followTail.current).toBe(true);
}

function readerPosition(source: string): number {
  return rowBySource(source).offsetTop - scroll().scrollTop;
}

let offsetTopDescriptor: PropertyDescriptor | undefined;
let rectDescriptor: PropertyDescriptor | undefined;

beforeAll(() => {
  offsetTopDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetTop");
  rectDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "getBoundingClientRect");
  Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", { configurable: true, value(this: HTMLElement) {
    const scroller = this.closest<HTMLElement>('[data-testid="scroll"]');
    const top = this.hasAttribute("data-height") ? this.offsetTop - (scroller?.scrollTop ?? 0) : 0;
    const height = Number(this.dataset.height ?? this.clientHeight);
    return { top, bottom: top + height, height, left: 0, right: 800, width: 800, x: 0, y: top, toJSON: () => ({}) };
  } });
  Object.defineProperty(HTMLElement.prototype, "offsetTop", {
    configurable: true,
    get(this: HTMLElement) {
      if (!this.hasAttribute("data-height") || !this.parentElement) return 0;
      let top = 0;
      for (const sibling of Array.from(this.parentElement.children)) {
        if (sibling === this) break;
        top += Number(sibling.getAttribute("data-height") ?? 0);
      }
      return top;
    },
  });
  vi.stubGlobal("ResizeObserver", RecordingResizeObserver);
});

afterAll(() => {
  if (offsetTopDescriptor) Object.defineProperty(HTMLElement.prototype, "offsetTop", offsetTopDescriptor);
  else delete (HTMLElement.prototype as { offsetTop?: number }).offsetTop;
  if (rectDescriptor) Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", rectDescriptor);
  vi.unstubAllGlobals();
});

beforeEach(() => {
  transcript = createHostList();
  revision = 0;
  sourceLog = [];
  optimistic = [];
  heights.clear();
  followTail.current = true;
  modeChanges = [];
  committedBottomGaps = [];
  commitStreamingHeight = null;
  clearPersistedChatScrollState(SESSION);
  fill(40);
});

afterEach(async () => {
  await unmount();
  clearPersistedChatScrollState(SESSION);
});

describe("attached tail at the history cap", () => {
  it("stays at the bottom through optimistic send, committed turn, streamed rows, eviction and async growth", async () => {
    await mount();
    expect(transcript.start).toBeGreaterThan(0);
    expectPinnedToBottom();
    expect([...RecordingResizeObserver.instances].some((observer) => observer.targets.has(scroll().firstElementChild!)))
      .toBe(true);

    optimistic = [{ id: "opt-1", type: "user", content: "ship it", correlationId: "opt-1" }];
    await act(async () => hook!.followSend());
    await update();
    expectPinnedToBottom();

    const evictedBeforeCommit = transcript.start;
    optimistic = [];
    appendDelta(sourceRow("user", { correlationId: "opt-1" }));
    await update();
    expect(transcript.start).toBeGreaterThan(evictedBeforeCommit);
    expectPinnedToBottom();

    for (const streamed of [
      sourceRow("assistant"),
      sourceRow("tool_call", { toolName: "Bash" }),
      sourceRow("tool_result"),
      sourceRow("tool_call", { toolName: "Edit" }),
    ]) {
      appendDelta(streamed);
      await update();
      await deliverScrollEvent();
      expectPinnedToBottom();
    }

    refreshRetainedTail();
    await update();
    expectPinnedToBottom();

    const tail = domRows();
    await asyncHeightChange(tail[tail.length - 1].dataset.sourceMessageId!, 320);
    expectPinnedToBottom();
    await asyncHeightChange(tail[2].dataset.sourceMessageId!, 260);
    expectPinnedToBottom();
  });
});

describe("send from history", () => {
  it("follows the optimistic insert and the streaming child's layout in their own commit", async () => {
    await mount();
    await act(async () => hook!.followSend());
    optimistic = [{ id: "steering-send", type: "user", content: "while streaming" }];
    await act(async () => {
      flushSync(() => root!.render(<Harness rows={visibleRows()} active />));
      expectPinnedToBottom();
      expect(domRows()[domRows().length - 1].textContent).toBe("while streaming");
    });
    committedBottomGaps = [];
    await act(async () => {
      flushSync(() => commitStreamingHeight!(2640));
      expectPinnedToBottom();
      expect(committedBottomGaps).toEqual([0]);
    });
  });

  it("repairs the recorded working layout shift before resize delivery without detaching", async () => {
    await mount();
    const el = scroll();
    let height = 9775;
    let client = 717;
    let top = 9058;
    Object.defineProperties(el, {
      scrollHeight: { configurable: true, get: () => height },
      clientHeight: { configurable: true, get: () => client },
      scrollTop: {
        configurable: true,
        get: () => top,
        set: (value: number) => { top = Math.min(value, height - client); },
      },
    });
    await act(async () => hook!.scrollToBottom());
    await deliverScrollEvent();
    height -= 26;
    top = Math.min(top, height - client);
    height += 34;
    expect(top).toBe(9032);
    await deliverScrollEvent();
    expectPinnedToBottom();
    expect(modeChanges).not.toContain("detached");
    client = 699;
    await deliverScrollEvent();
    expectPinnedToBottom();
    height = 12387;
    client = 717;
    await act(async () => {
      for (const observer of RecordingResizeObserver.instances) observer.deliver();
    });
    expectPinnedToBottom();
    await userScrollTo(top - 26);
    expect(followTail.current).toBe(false);
  });

  it("shows the sent turn at bottom through echo reconciliation and streaming until the reader scrolls up", async () => {
    await mount();
    await userScrollTo(500);
    expect(followTail.current).toBe(false);

    optimistic = [{ id: "send-from-history", type: "user", content: "latest please", correlationId: "send-from-history" }];
    await act(async () => hook!.followSend());
    await update();
    expectPinnedToBottom();
    expect(domRows()[domRows().length - 1]?.textContent).toBe("latest please");

    optimistic = [];
    appendDelta(sourceRow("user", { content: "latest please", correlationId: "send-from-history" }));
    await update();
    await deliverScrollEvent();
    expectPinnedToBottom();
    appendDelta(sourceRow("assistant"));
    await update();
    expectPinnedToBottom();

    await userScrollTo(scroll().scrollTop - 100);
    const anchor = domRows()[14].dataset.sourceMessageId!;
    const position = readerPosition(anchor);
    appendDelta(sourceRow("assistant"));
    await update();
    expect(followTail.current).toBe(false);
    expect(readerPosition(anchor)).toBe(position);
  });

  it("keeps following after composer growth clamps the pinned bottom before ResizeObserver delivery", async () => {
    await mount();
    await deliverScrollEvent();
    let viewportHeight = VIEWPORT;
    Object.defineProperty(scroll(), "clientHeight", { configurable: true, get: () => viewportHeight });
    viewportHeight += 100;
    scroll().scrollTop = scroll().scrollHeight - viewportHeight;
    await deliverScrollEvent();
    expect(followTail.current).toBe(true);
    expect(modeChanges).not.toContain("detached");
    appendDelta(sourceRow("assistant"));
    viewportHeight = VIEWPORT;
    await update();
    expectPinnedToBottom();
  });
});

describe("detached reader at the history cap", () => {
  it("stays on the same content through optimistic send, eviction above, streamed rows and snapshot refresh", async () => {
    await mount();
    await userScrollTo(500);
    expect(followTail.current).toBe(false);
    const anchor = domRows()[10].dataset.sourceMessageId!;
    const position = readerPosition(anchor);

    optimistic = [{ id: "opt-2", type: "user", content: "while reading", correlationId: "opt-2" }];
    await update();
    expect(readerPosition(anchor)).toBe(position);

    const evictedBefore = transcript.start;
    const firstRenderedBefore = domRows()[0].dataset.messageId;
    optimistic = [];
    appendDelta(sourceRow("user", { correlationId: "opt-2" }));
    await update();
    expect(transcript.start).toBeGreaterThan(evictedBefore);
    expect(domRows()[0].dataset.messageId).not.toBe(firstRenderedBefore);
    expect(readerPosition(anchor)).toBe(position);

    for (const streamed of [
      sourceRow("assistant"),
      sourceRow("tool_call", { toolName: "Bash" }),
      sourceRow("tool_result"),
      sourceRow("tool_call", { toolName: "Edit" }),
    ]) {
      appendDelta(streamed);
      await update();
      expect(readerPosition(anchor)).toBe(position);
    }

    const renderIdBefore = rowBySource(anchor).dataset.messageId;
    refreshRetainedTail();
    await update();
    expect(rowBySource(anchor).dataset.messageId).toBe(renderIdBefore);
    expect(readerPosition(anchor)).toBe(position);

    await deliverScrollEvent();
    expect(followTail.current).toBe(false);
    expect(readerPosition(anchor)).toBe(position);
  });

  it("does not move for async image, HTML preview and Mermaid height changes above or below the reader", async () => {
    await mount();
    await userScrollTo(500);
    const rows = domRows();
    const anchor = rows[10].dataset.sourceMessageId!;
    const position = readerPosition(anchor);

    await asyncHeightChange(rows[2].dataset.sourceMessageId!, 260);
    expect(readerPosition(anchor)).toBe(position);
    await asyncHeightChange(rows[3].dataset.sourceMessageId!, 180);
    expect(readerPosition(anchor)).toBe(position);
    await asyncHeightChange(rows[9].dataset.sourceMessageId!, 340);
    expect(readerPosition(anchor)).toBe(position);
    await asyncHeightChange(rows[14].dataset.sourceMessageId!, 400);
    expect(readerPosition(anchor)).toBe(position);

    await deliverScrollEvent();
    expect(followTail.current).toBe(false);
    expect(readerPosition(anchor)).toBe(position);
  });

  it("keeps a detached reader detached when compensation lands on the bottom edge", async () => {
    await mount();
    await userScrollTo(790);
    expect(followTail.current).toBe(false);
    const rows = domRows();
    const anchor = rows[16].dataset.sourceMessageId!;
    const position = readerPosition(anchor);

    heights.set(rows[0].dataset.sourceMessageId!, ROW_HEIGHT + 10);
    rows[0].setAttribute("data-height", String(ROW_HEIGHT + 10));
    await asyncHeightChange(rows[rows.length - 1].dataset.sourceMessageId!, ROW_HEIGHT - 10);
    expect(readerPosition(anchor)).toBe(position);
    expect(scroll().scrollTop).toBe(scroll().scrollHeight - scroll().clientHeight);
    expect(hook!.showScrollDown).toBe(true);

    await deliverScrollEvent();
    expect(followTail.current).toBe(false);
    expect(hook!.showScrollDown).toBe(true);
  });
});

describe("reattaching only at the bottom", () => {
  it.each([1, 1.4])(
    "keeps a reader detached at a %spx gap until they return to the bottom",
    async (gap) => {
      await mount();
      await userScrollTo(500);
      expect(followTail.current).toBe(false);

      const el = scroll();
      await userScrollTo(el.scrollHeight - el.clientHeight - gap);
      expect(followTail.current).toBe(false);
      await userScrollTo(el.scrollHeight - el.clientHeight);
      expect(followTail.current).toBe(true);
      expect(modeChanges[modeChanges.length - 1]).toBe("pinned");
      expect(hook!.showScrollDown).toBe(false);

      optimistic = [{ id: "opt-4", type: "user", content: "after reattach", correlationId: "opt-4" }];
      await act(async () => hook!.followSend());
      await update();
      expectPinnedToBottom();

      optimistic = [];
      appendDelta(sourceRow("user", { correlationId: "opt-4" }));
      appendDelta(sourceRow("assistant"));
      await update();
      expectPinnedToBottom();
      const rendered = domRows();
      expect(rendered[rendered.length - 1].dataset.sourceMessageId).toBe(sourceLog[sourceLog.length - 1].id);
    },
  );

  it("keeps a reader detached while moving up inside the bottom band", async () => {
    await mount();
    const el = scroll();
    const bottom = el.scrollHeight - el.clientHeight;
    await userScrollTo(bottom - 1);
    expect(followTail.current).toBe(false);
    await userScrollTo(bottom - 1.5);
    expect(followTail.current).toBe(false);
    expect(hook!.showScrollDown).toBe(true);
  });
});

describe("intentional viewport movement", () => {
  it("moves for exact reveal and scroll-to-latest, then holds or follows accordingly", async () => {
    await mount();
    await userScrollTo(500);
    const target = domRows()[2].dataset.sourceMessageId!;

    let revealed = false;
    await act(async () => { revealed = hook!.revealMessage(target); });
    expect(revealed).toBe(true);
    expect(scroll().scrollTop).toBe(rowBySource(target).offsetTop);
    expect(followTail.current).toBe(false);

    appendDelta(sourceRow("assistant"));
    await update();
    expect(readerPosition(target)).toBe(0);

    await act(async () => hook!.scrollToBottom());
    expectPinnedToBottom();
    appendDelta(sourceRow("assistant"));
    await update();
    expectPinnedToBottom();
  });

  it("keeps older-history prepend on the same content", async () => {
    await mount();
    await userScrollTo(500);
    const anchor = domRows()[10].dataset.sourceMessageId!;
    const position = readerPosition(anchor);

    const end = transcript.start;
    const start = end - 8;
    const begun = beginHostBackfill(transcript);
    expect(begun.token).not.toBeNull();
    transcript = receiveHostBackfill(begun.state, begun.token!, {
      epoch: EPOCH, revision, rows: sourceLog.slice(start, end), start, end, older: start > 0 ? "available" : "complete",
    });
    await update();
    expect(domRows()).toHaveLength(RETENTION_LIMIT + 8);
    expect(readerPosition(anchor)).toBe(position);
    expect(scroll().scrollTop).toBe(500 + 8 * ROW_HEIGHT);
  });

  it("restores a persisted detached position on remount", async () => {
    await mount();
    await userScrollTo(500);
    const anchor = domRows()[10].dataset.sourceMessageId!;
    appendDelta(sourceRow("assistant"));
    await update();
    const position = readerPosition(anchor);
    const persistedTop = scroll().scrollTop;

    await unmount();
    await mount();
    expect(scroll().scrollTop).toBe(persistedTop);
    expect(followTail.current).toBe(false);
    expect(readerPosition(anchor)).toBe(position);
  });
});

describe("bounded window anchor identity", () => {
  function timeline(): TimelineItem[] {
    return visibleRows().map((message) => ({ kind: "message" as const, message }));
  }

  it("keeps the same anchor key through a snapshot refresh", () => {
    const items = timeline();
    const anchorKey = timelineItemKey(items[6]);
    const identity = chatWindowAnchorIdentity(items, anchorKey)!;

    refreshRetainedTail();
    const rekeyedItems = timeline();
    expect(rekeyedItems.some((item) => timelineItemKey(item) === anchorKey)).toBe(true);
    const rekeyed = rekeyedChatWindowAnchor(rekeyedItems, identity);
    expect(rekeyed).not.toBeNull();
    expect(rekeyed).toBe(anchorKey);
    const end = chatWindowRange(rekeyedItems, rekeyed).end;
    expect(sourceKey((rekeyedItems[end - 1] as { message: NormalizedChatMessage }).message)).toBe(identity.sourceId);
  });

  it("follows an optimistic anchor onto its committed turn and releases an evicted anchor", () => {
    optimistic = [{ id: "opt-3", type: "user", content: "anchor", correlationId: "opt-3" }];
    const withOptimistic = timeline();
    const optimisticIdentity = chatWindowAnchorIdentity(withOptimistic, "opt-3")!;
    const oldestIdentity = chatWindowAnchorIdentity(withOptimistic, timelineItemKey(withOptimistic[0]))!;

    optimistic = [];
    const committed = sourceRow("user", { correlationId: "opt-3" });
    appendDelta(committed);
    const items = timeline();
    const rekeyed = rekeyedChatWindowAnchor(items, optimisticIdentity);
    expect(rekeyed).toBe(timelineItemKey(items[items.length - 1]));
    expect(rekeyedChatWindowAnchor(items, oldestIdentity)).toBeNull();
  });
});
