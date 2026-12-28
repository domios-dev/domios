import { act, useLayoutEffect, useRef, type MutableRefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { NormalizedChatMessage, TimelineItem } from "@codeterm/chat-core";
import { ChatHistoryTopSentinel, isAutoFillLoadSource, type ChatHistoryLoadSource } from "./ChatHistoryTopSentinel";
import { timelineSourceIds } from "./chatPagingModel";
import { clearTranscriptWindows, commitTranscriptBatch, useTranscriptWindow } from "./transcriptStore";
import { useChatWindowView, useOlderRowsReveal } from "./useChatWindowView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const MB = 1024 * 1024;
const KEY = "scroll-back:session";
const authority = { sourceSessionId: "scroll-back", sessionBindingNonce: "nonce" };
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  clearTranscriptWindows();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

type PageAt = (index: number) => NormalizedChatMessage[];
const text = (id: string): NormalizedChatMessage => ({ id, type: "assistant", content: id });
const command = (id: string): NormalizedChatMessage => ({ id, type: "tool_call", content: "", toolId: id, toolName: "Bash",
  toolKind: "command", toolSummary: id, toolInput: { command: id } });
const many = (count: number, row: (at: number) => NormalizedChatMessage) => Array.from({ length: count }, (_, at) => row(at));

/** A chat of `pages` stored megabytes whose top always stays within reach of the sentinel, as short rows leave it. */
async function open(pages: number, pageAt: PageAt, openPages = 1, viewport?: { clientHeight: number; rowHeight: number }) {
  let view!: ReturnType<typeof useChatWindowView>;
  let followTail!: MutableRefObject<boolean>;
  const reads: number[] = [];
  let observers = 0;
  let wheelAt = 0;
  const from = Math.max(0, pages - openPages);
  commitTranscriptBatch(KEY, { kind: "snapshot", authority, range: { start: from * MB, end: pages * MB },
    rows: many(pages - from, at => text(`unused-${at}`)).flatMap((_, at) => pageAt(from + at)) });
  const loadOlderPage = async (before: number) => {
    const start = before - MB;
    reads.push(start / MB);
    const rows = pageAt(start / MB);
    return commitTranscriptBatch(KEY, { kind: "backfill", authority, range: { start, end: before }, rows }, !followTail.current) === "adopted"
      ? { cursor: start, consumedBytes: MB, rows: rows.length, messages: rows } : null;
  };
  function Harness() {
    const scrollRef = useRef<HTMLDivElement>(null);
    const userScrolling = useRef(true);
    followTail = useRef(true);
    const { anchorKey, transcript } = useTranscriptWindow(KEY);
    view = useChatWindowView({ tabId: "scroll-back", windowKey: KEY, transcript, anchorKey, followTailRef: followTail, loadOlderPage,
      ...(viewport ? { scrollRef } : {}) });
    useOlderRowsReveal(view, false);
    const attachLog = (node: HTMLDivElement | null) => {
      scrollRef.current = node;
      if (node && viewport) {
        Object.defineProperty(node, "clientHeight", { configurable: true, get: () => viewport.clientHeight });
        Object.defineProperty(node, "scrollHeight", {
          configurable: true,
          get: () => node.querySelectorAll("[data-row]").length * viewport.rowHeight,
        });
      }
    };
    return <div ref={attachLog} role="log">
      <ChatHistoryTopSentinel scrollRef={scrollRef} active railsVisible hasMore={view.hasHiddenOlder || view.canBackfillOlder}
        loading={view.backfillLoading} stalled={view.backfillNotice === "stalled_cursor"} resting={view.olderResting}
        olderMessageLabel={view.olderMessageLabel} sessionKey={KEY} userScrollingRef={userScrolling}
        onReadUp={view.resumeOlder} onLoadOlder={source => view.loadOlder(isAutoFillLoadSource(source, followTail.current)) !== false}
        createObserver={callback => ({ observe: () => { observers++; queueMicrotask(() => callback(true)); }, disconnect() {} })} />
      {viewport && view.enrichedMessages.map(entry => <div key={entry.msg.id} data-row="" />)}
    </div>;
  }
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<Harness />));
  const log = host.querySelector<HTMLElement>('[role="log"]')!;
  return {
    view: () => view, reads, observers: () => observers,
    button: () => host.querySelector<HTMLButtonElement>('[data-testid="chat-load-older"]'),
    sources: () => timelineSourceIds(view.enrichedMessages.map(entry => entry.item as TimelineItem)),
    /** The reader leaves the bottom, as the scroll handler records it, and the browser reports the scroll. */
    leaveBottom: () => act(async () => { view.setHistoryReading(true); log.dispatchEvent(new Event("scroll")); }),
    /** `after`: milliseconds since the last wheel event; momentum sends them a few apart. */
    wheel: (deltaY: number, after = 1000) => act(async () => {
      const event = new WheelEvent("wheel", { deltaY });
      Object.defineProperty(event, "timeStamp", { value: wheelAt += after });
      log.dispatchEvent(event);
    }),
  };
}

it("a chat whose loaded rows all lie within reach loads older ones as soon as the reader leaves the bottom", async () => {
  const chat = await open(4, page => many(150, at => text(`t${page}-${at}`)));
  expect(chat.reads).toEqual([]);
  await chat.leaveBottom();
  expect(chat.reads).toEqual([2, 1, 0]);
  expect(chat.view().canBackfillOlder).toBe(false);
});

it("a sparse chat reads one bounded step and takes the next only when the reader scrolls up", async () => {
  const chat = await open(400, page => [text(`s${page}`)], 110);
  await chat.leaveBottom();
  const first = chat.reads.length;
  expect(first).toBeGreaterThan(0);
  expect(first).toBeLessThanOrEqual(64);
  expect(chat.button()!.textContent).not.toContain("Nothing to show");
  await chat.wheel(120);
  expect(chat.reads).toHaveLength(first);
  await chat.wheel(-120);
  expect(chat.reads.length).toBeGreaterThan(first);
  expect(chat.reads.length).toBeLessThanOrEqual(first + 64);
});

it("a silent stretch after some rows rests as well, and the button goes on", async () => {
  const chat = await open(60, page => page === 58 ? [text("lone")] : page < 58 ? [] : many(120, at => text(`n-${at}`)));
  await chat.leaveBottom();
  expect(chat.reads).toHaveLength(9);
  await act(async () => chat.button()!.click());
  expect(chat.reads).toHaveLength(17);
});

it("a chat of 30 rows shows all of them and reads nothing", async () => {
  const chat = await open(1, () => many(30, at => text(`few-${at}`)));
  await chat.leaveBottom();
  expect(chat.reads).toEqual([]);
  expect(chat.sources().size).toBe(30);
});

it("a tail with 25 rows reads no extra pages on open, then loads older pages on scroll up", async () => {
  const chat = await open(20, page => many(25, at => text(`t${page}-${at}`)));
  expect(chat.reads).toEqual([]);
  expect(chat.view().enrichedMessages).toHaveLength(25);
  await chat.leaveBottom();
  expect(chat.reads[0]).toBe(18);
  expect(chat.view().canBackfillOlder).toBe(false);
  expect(chat.sources().has("t0-0")).toBe(true);
});

it("a 0-row tail behind silent image pages scans within the 8 MB budget until a screenful appears, then stops", async () => {
  const chat = await open(20, page => page >= 14 ? [] : many(25, at => text(`img${page}-${at}`)));
  expect(chat.reads).toEqual([18, 17, 16, 15, 14, 13]);
  expect(chat.view().enrichedMessages).toHaveLength(25);
  expect(chat.sources().has("img13-0")).toBe(true);
});

it("a short newest page below a screenful fills to a screenful while at the bottom", async () => {
  const chat = await open(20, page => many(10, at => text(`f${page}-${at}`)));
  expect(chat.view().enrichedMessages).toHaveLength(20);
  expect(chat.reads).toEqual([18]);
});

it("a command-heavy chat reaches its first message, counting a run over many pages as one row", async () => {
  const chat = await open(30, page => [text(`w${page}`), ...many(60, at => command(`c${page}-${at}`))]);
  await chat.leaveBottom();
  expect(chat.view().canBackfillOlder).toBe(false);
  expect(chat.sources().has("w0")).toBe(true);
  expect(new Set(chat.reads).size).toBe(chat.reads.length);
});

it("commands that joined the run at the top are never called nothing to show", async () => {
  const chat = await open(40, page => page === 39 ? [command("c39"), command("c40"), ...many(120, at => text(`n-${at}`))] : [command(`c${page}`)]);
  await chat.leaveBottom();
  expect(chat.reads.length).toBeLessThanOrEqual(9);
  expect(chat.sources().has("c31")).toBe(true);
  expect(chat.button()!.textContent).toContain("Load previous messages");
});

it("the momentum of the last gesture starts no further step, a new gesture does", async () => {
  const chat = await open(400, page => [text(`m${page}`)], 110);
  await chat.wheel(-120);
  await chat.leaveBottom();
  const first = chat.reads.length;
  for (let event = 0; event < 5; event++) await chat.wheel(-20, 16);
  expect(chat.reads).toHaveLength(first);
  await chat.wheel(-120);
  expect(chat.reads.length).toBeGreaterThan(first);
});

it("one huge output spread over silent pages is crossed in bounded steps", async () => {
  const chat = await open(40, page => page === 39 ? many(120, at => text(`h-${at}`)) : page === 20 ? [command("huge")]
    : page < 20 ? many(120, at => text(`o${page}-${at}`)) : []);
  await chat.leaveBottom();
  expect(chat.reads).toHaveLength(8);
  expect(chat.button()!.textContent).toContain("Keep looking");
  for (let step = 0; step < 3; step++) await chat.wheel(-120);
  expect(chat.reads).toContain(19);
});

it("a tall phone with 25 one-line rows keeps filling until the view overflows, then stops", async () => {
  // 25 rows * 24px = 600px <= 900px viewport: user cannot scroll yet, so initial fill must load another page.
  // After page 18 adds 25 more rows (50 * 24px = 1200px > 900px), the view overflows and initial fill stops.
  const chat = await open(20, page => many(25, at => text(`tall-${page}-${at}`)), 1, { clientHeight: 900, rowHeight: 24 });
  expect(chat.reads).toEqual([18]);
  expect(chat.view().enrichedMessages).toHaveLength(50);
  expect(chat.view().olderResting).toBe(false);
});

it("an already-overflowing tail reads zero extra pages even on a tall phone", async () => {
  // 15 rows * 80px = 1200px > 900px viewport: user can already scroll, so initial fill reads 0 extra pages.
  const chat = await open(20, page => many(15, at => text(`big-${page}-${at}`)), 1, { clientHeight: 900, rowHeight: 80 });
  expect(chat.reads).toEqual([]);
  expect(chat.view().enrichedMessages).toHaveLength(15);
  expect(chat.view().olderResting).toBe(false);
});

it("3 short rows after 8 MB stop at the 8 MB bound and show the manual load-older button visibly", async () => {
  // 7 silent 1 MB pages + 1 page with 3 short rows = 8 MB consumed, 3 * 24px = 72px <= 900px (still cannot scroll).
  const chat = await open(20, page => page === 11 ? many(3, at => text(`sparse-${at}`)) : page < 11 ? many(40, at => text(`old-${page}-${at}`)) : [],
    1, { clientHeight: 900, rowHeight: 24 });
  expect(chat.reads).toEqual([18, 17, 16, 15, 14, 13, 12, 11]);
  expect(chat.view().enrichedMessages).toHaveLength(3);
  expect(chat.view().backfillNotice).toBeNull();
  const button = chat.button()!;
  expect(button).not.toBeNull();
  expect(button.parentElement?.className).not.toContain("sr-only");
  // Clicking the visible button loads older history past the 8 MB initial-fill bound.
  await act(async () => button.click());
  expect(chat.reads).toContain(10);
  expect(chat.sources().has("old-0-0")).toBe(true);
});

it("calling fill before readOlder can start does not burn the one-shot initial-fill guard", async () => {
  let view!: ReturnType<typeof useChatWindowView>;
  const reads: number[] = [];
  // Initial snapshot starts at offset 0 (canBackfillOlder === false).
  commitTranscriptBatch(KEY, { kind: "snapshot", authority, range: { start: 0, end: MB }, rows: many(5, at => text(`early-${at}`)) });
  const loadOlderPage = async (before: number) => {
    const start = before - MB;
    reads.push(start / MB);
    const rows = many(25, at => text(`p${start / MB}-${at}`));
    return commitTranscriptBatch(KEY, { kind: "backfill", authority, range: { start, end: before }, rows }, false) === "adopted"
      ? { cursor: start, consumedBytes: MB, rows: rows.length, messages: rows } : null;
  };
  function Harness() {
    const followTail = useRef(true);
    const { anchorKey, transcript } = useTranscriptWindow(KEY);
    view = useChatWindowView({ tabId: "scroll-back", windowKey: KEY, transcript, anchorKey, followTailRef: followTail, loadOlderPage });
    useOlderRowsReveal(view, false);
    return <div />;
  }
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<Harness />));
  // Fill called while canBackfillOlder is false returns false and must not burn the guard.
  expect(view.canBackfillOlder).toBe(false);
  expect(view.loadOlder(true)).toBe(false);
  expect(reads).toEqual([]);
  // Later the snapshot arrives with older history at offset 19 MB: initial fill still runs.
  await act(async () => {
    commitTranscriptBatch(KEY, { kind: "snapshot", authority, range: { start: 19 * MB, end: 20 * MB }, rows: many(5, at => text(`tail-${at}`)) });
  });
  expect(reads).toEqual([18]);
  expect(view.enrichedMessages.length).toBeGreaterThanOrEqual(20);
});

it("derives short-viewport fill and button visibility from scroller/content ResizeObserver without re-firing IntersectionObserver or running while scrollable", async () => {
  let clientHeight = 400;
  let rowHeight = 36;
  let loadOlderCalls = 0;
  let view!: ReturnType<typeof useChatWindowView>;
  let scrollerEl: HTMLDivElement | null = null;
  let contentEl: HTMLDivElement | null = null;
  const reads: number[] = [];

  // Real ResizeObserver: delivers only entry sizes (no DOM reads in callback).
  const roListeners = new Set<{ targets: Set<Element>; cb: ResizeObserverCallback }>();
  vi.stubGlobal("ResizeObserver", class {
    private entry: { targets: Set<Element>; cb: ResizeObserverCallback };
    constructor(cb: ResizeObserverCallback) {
      this.entry = { targets: new Set(), cb };
      roListeners.add(this.entry);
    }
    observe(target: Element) { this.entry.targets.add(target); }
    unobserve(target: Element) { this.entry.targets.delete(target); }
    disconnect() { this.entry.targets.clear(); roListeners.delete(this.entry); }
  });
  const currentContentHeight = () => (contentEl?.querySelectorAll("[data-row]").length ?? 0) * rowHeight;
  const notifyResize = (targets: Array<{ el: Element; height: number }>) => act(async () => {
    for (const listener of Array.from(roListeners)) {
      const entries = targets
        .filter(({ el }) => listener.targets.has(el))
        .map(({ el, height }) => ({
          target: el,
          contentRect: { height, width: 390 },
          borderBoxSize: [{ blockSize: height, inlineSize: 390 }],
        }));
      if (entries.length) listener.cb(entries as unknown as ResizeObserverEntry[], {} as ResizeObserver);
    }
  });

  // Real IntersectionObserver semantics: fires callback(true) ONCE on observe and NEVER again while still intersecting.
  let ioObserveCount = 0;
  const realIoFactory = (callback: (isIntersecting: boolean) => void) => ({
    observe() {
      ioObserveCount += 1;
      queueMicrotask(() => callback(true));
    },
    disconnect() {},
  });

  // Page 19: 20 rows (720px > 400px with keyboard up, <= 900px once dismissed).
  // Pages 18..11: 1 row each (8 MB budget).
  const pageAt = (page: number) => page === 19 ? many(20, at => text(`kb-${at}`))
    : page >= 11 ? [text(`mid-${page}`)] : many(40, at => text(`old-${page}-${at}`));
  commitTranscriptBatch(KEY, { kind: "snapshot", authority, range: { start: 19 * MB, end: 20 * MB }, rows: pageAt(19) });
  const loadOlderPage = async (before: number) => {
    const start = before - MB;
    reads.push(start / MB);
    const rows = pageAt(start / MB);
    return commitTranscriptBatch(KEY, { kind: "backfill", authority, range: { start, end: before }, rows }, false) === "adopted"
      ? { cursor: start, consumedBytes: MB, rows: rows.length, messages: rows } : null;
  };
  function Harness() {
    const scrollRef = useRef<HTMLDivElement>(null);
    const userScrolling = useRef(true);
    const followTail = useRef(true);
    const { anchorKey, transcript } = useTranscriptWindow(KEY);
    view = useChatWindowView({ tabId: "scroll-back", windowKey: KEY, transcript, anchorKey, followTailRef: followTail, scrollRef, loadOlderPage });
    useOlderRowsReveal(view, false);
    const attachLog = (node: HTMLDivElement | null) => {
      scrollRef.current = node;
      scrollerEl = node;
      if (node) {
        Object.defineProperty(node, "clientHeight", { configurable: true, get: () => clientHeight });
        Object.defineProperty(node, "scrollHeight", { configurable: true, get: () => currentContentHeight() });
      }
    };
    return (
      <div ref={attachLog} role="log">
        <div ref={(el) => { contentEl = el; }}>
          <ChatHistoryTopSentinel scrollRef={scrollRef} active railsVisible hasMore={view.hasHiddenOlder || view.canBackfillOlder}
            loading={view.backfillLoading} stalled={view.backfillNotice === "stalled_cursor"} resting={view.olderResting}
            olderMessageLabel={view.olderMessageLabel} sessionKey={KEY} userScrollingRef={userScrolling}
            onReadUp={view.resumeOlder}
            onLoadOlder={source => { loadOlderCalls += 1; return view.loadOlder(isAutoFillLoadSource(source, followTail.current)) !== false; }}
            createObserver={realIoFactory} />
          {view.enrichedMessages.map(entry => <div key={entry.msg.id} data-row="" />)}
        </div>
      </div>
    );
  }
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<Harness />));
  const button = () => host.querySelector<HTMLButtonElement>('[data-testid="chat-load-older"]')!;

  // 1. Opened with keyboard up (720px > 400px): overflows, 0 reads, button hidden.
  expect(reads).toEqual([]);
  expect(button().parentElement?.className).toContain("sr-only");
  const ioCountAfterMount = ioObserveCount;

  // 2. Keyboard closes (clientHeight 400 -> 900, 720px <= 900px): IO does NOT re-fire; ResizeObserver triggers fill.
  clientHeight = 900;
  await notifyResize([{ el: scrollerEl!, height: 900 }]);
  expect(reads).toEqual([18, 17, 16, 15, 14, 13]);
  // After page 13 (26 * 36 = 936px > 900px), content resizes past 900px -> scrollable again, button stays hidden.
  await notifyResize([{ el: contentEl!, height: currentContentHeight() }]);
  expect(button().parentElement?.className).toContain("sr-only");

  // 3. Mild shrink (26 * 33 = 858px <= 900px): ResizeObserver spends remaining 2 MB (pages 12, 11 -> 28 * 33 = 924px > 900px).
  rowHeight = 33;
  await notifyResize([{ el: contentEl!, height: currentContentHeight() }]);
  expect(reads).toEqual([18, 17, 16, 15, 14, 13, 12, 11]);
  await notifyResize([{ el: contentEl!, height: currentContentHeight() }]);
  expect(button().parentElement?.className).toContain("sr-only");

  // 4. Group collapses while 8 MB budget is spent (28 * 14 = 392px <= 900px): IO never re-fired; ResizeObserver exposes button directly (no notice latch).
  const ioBeforeCollapse = ioObserveCount;
  rowHeight = 14;
  await notifyResize([{ el: contentEl!, height: currentContentHeight() }]);
  expect(ioObserveCount).toBe(ioBeforeCollapse);
  expect(view.backfillNotice).toBeNull();
  expect(button().parentElement?.className).not.toContain("sr-only");

  // 5. Group re-expands / new messages make the view scrollable again (28 * 40 = 1120px > 900px): button hides automatically.
  rowHeight = 40;
  await notifyResize([{ el: contentEl!, height: currentContentHeight() }]);
  expect(button().parentElement?.className).toContain("sr-only");

  // 6. Streamed chunks arriving while scrollable must NOT call onLoadOlder or toggle the button.
  const callsBeforeStreaming = loadOlderCalls;
  for (let chunk = 1; chunk <= 10; chunk++) {
    await notifyResize([{ el: contentEl!, height: 1120 + chunk * 24 }]);
  }
  expect(loadOlderCalls).toBe(callsBeforeStreaming);
  expect(button().parentElement?.className).toContain("sr-only");
  expect(ioCountAfterMount).toBeGreaterThan(0);
});

it("reveals in-memory hidden older rows when a view becomes short and shows the button once at the reading cap", async () => {
  let clientHeight = 900;
  let rowHeight = 2; // 100 rows * 2px = 200px <= 900px (even 300 rows * 2px = 600px <= 900px).
  let view!: ReturnType<typeof useChatWindowView>;
  let contentEl: HTMLDivElement | null = null;
  const roListeners = new Set<{ targets: Set<Element>; cb: ResizeObserverCallback }>();
  vi.stubGlobal("ResizeObserver", class {
    private entry: { targets: Set<Element>; cb: ResizeObserverCallback };
    constructor(cb: ResizeObserverCallback) { this.entry = { targets: new Set(), cb }; roListeners.add(this.entry); }
    observe(target: Element) { this.entry.targets.add(target); }
    disconnect() { this.entry.targets.clear(); roListeners.delete(this.entry); }
  });
  const notifyContent = () => act(async () => {
    const height = (contentEl?.querySelectorAll("[data-row]").length ?? 0) * rowHeight;
    for (const listener of Array.from(roListeners)) {
      if (contentEl && listener.targets.has(contentEl)) {
        listener.cb([{ target: contentEl, contentRect: { height, width: 390 }, borderBoxSize: [{ blockSize: height, inlineSize: 390 }] } as unknown as ResizeObserverEntry], {} as ResizeObserver);
      }
    }
  });
  // 350 rows already in memory (start=0 -> canBackfillOlder === false, hasHiddenOlder === true).
  commitTranscriptBatch(KEY, { kind: "snapshot", authority, range: { start: 0, end: MB }, rows: many(350, at => text(`mem-${at}`)) });
  function Harness() {
    const scrollRef = useRef<HTMLDivElement>(null);
    const followTail = useRef(true);
    const { anchorKey, transcript } = useTranscriptWindow(KEY);
    view = useChatWindowView({ tabId: "scroll-back", windowKey: KEY, transcript, anchorKey, followTailRef: followTail, scrollRef, loadOlderPage: async () => null });
    useOlderRowsReveal(view, false);
    const attachLog = (node: HTMLDivElement | null) => {
      scrollRef.current = node;
      if (node) {
        Object.defineProperty(node, "clientHeight", { configurable: true, get: () => clientHeight });
        Object.defineProperty(node, "scrollHeight", { configurable: true, get: () => (contentEl?.querySelectorAll("[data-row]").length ?? 0) * rowHeight });
      }
    };
    return (
      <div ref={attachLog} role="log">
        <div ref={(el) => { contentEl = el; }}>
          <ChatHistoryTopSentinel scrollRef={scrollRef} active railsVisible hasMore={view.hasHiddenOlder || view.canBackfillOlder}
            loading={view.backfillLoading} stalled={false} resting={view.olderResting}
            olderMessageLabel={view.olderMessageLabel} sessionKey={KEY}
            onLoadOlder={source => view.loadOlder(isAutoFillLoadSource(source, followTail.current)) !== false}
            createObserver={cb => ({ observe: () => queueMicrotask(() => cb(true)), disconnect() {} })} />
          {view.enrichedMessages.map(entry => <div key={entry.msg.id} data-row="" />)}
        </div>
      </div>
    );
  }
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<Harness />));
  // First short pass reveals in-memory older rows (100 -> 200 -> 300), then at CHAT_READING_SIZE (300, still 50 hidden) exposes the button.
  await notifyContent();
  await notifyContent();
  await notifyContent();
  expect(view.enrichedMessages).toHaveLength(300);
  expect(view.hiddenMessageCount).toBe(50);
  const button = host.querySelector<HTMLButtonElement>('[data-testid="chat-load-older"]')!;
  expect(button.parentElement?.className).not.toContain("sr-only");
});

it("keeps one quiet loading state without button flash or label churn during multi-page initial fill while live rows arrive", async () => {
  const clientHeight = 900;
  const rowHeight = 60;
  let view!: ReturnType<typeof useChatWindowView>;
  let contentEl: HTMLDivElement | null = null;
  const roListeners = new Set<{ targets: Set<Element>; cb: ResizeObserverCallback }>();
  vi.stubGlobal("ResizeObserver", class {
    private entry: { targets: Set<Element>; cb: ResizeObserverCallback };
    constructor(cb: ResizeObserverCallback) {
      this.entry = { targets: new Set(), cb };
      roListeners.add(this.entry);
    }
    observe(target: Element) { this.entry.targets.add(target); }
    unobserve(target: Element) { this.entry.targets.delete(target); }
    disconnect() { this.entry.targets.clear(); roListeners.delete(this.entry); }
  });
  const currentContentHeight = () => (contentEl?.querySelectorAll("[data-row]").length ?? 0) * rowHeight;
  const notifyContent = () => act(async () => {
    const height = currentContentHeight();
    for (const listener of Array.from(roListeners)) {
      if (contentEl && listener.targets.has(contentEl)) {
        listener.cb([{ target: contentEl, contentRect: { height, width: 390 }, borderBoxSize: [{ blockSize: height, inlineSize: 390 }] } as unknown as ResizeObserverEntry], {} as ResizeObserver);
      }
    }
  });

  // Initial tail: 6 folded commands + report + final text = 3 visible rows (180px <= 900px) at 29..30 MB.
  const initialTail: NormalizedChatMessage[] = [
    ...Array.from({ length: 6 }, (_, i): NormalizedChatMessage => ({
      id: `tail-cmd-${i}`, type: "tool_call", content: "", toolId: `tail-cmd-${i}`, toolName: "exec_command", toolKind: "command", toolSummary: `cmd ${i}`,
    })),
    text("tail-report"),
    text("tail-final"),
  ];
  commitTranscriptBatch(KEY, { kind: "snapshot", authority, range: { start: 29 * MB, end: 30 * MB, unit: "bytes" }, rows: initialTail });

  const pendingPages: Array<{ before: number; resolve: () => void }> = [];
  const loadingTransitions: boolean[] = [];
  const loadingLabels = new Set<string>();
  let buttonFlashed = false;
  let host!: HTMLDivElement;

  const loadOlderPage = (before: number) => new Promise<{ cursor: number; consumedBytes: number; rows: number; messages: NormalizedChatMessage[] } | null>(resolve => {
    pendingPages.push({
      before,
      resolve: () => {
        const start = before - MB;
        const pageIndex = start / MB;
        // 4 visible rows per page (240px each) so 4 pages fill past 900px.
        const rows = many(4, at => text(`p${pageIndex}-${at}`));
        const outcome = commitTranscriptBatch(KEY, { kind: "backfill", authority, range: { start, end: before, unit: "bytes" }, rows }, false);
        resolve(outcome === "adopted" ? { cursor: start, consumedBytes: MB, rows: rows.length, messages: rows } : null);
      },
    });
  });

  function Harness() {
    const scrollRef = useRef<HTMLDivElement>(null);
    const followTail = useRef(true);
    const { anchorKey, transcript } = useTranscriptWindow(KEY);
    view = useChatWindowView({ tabId: "quiet-fill", windowKey: KEY, transcript, anchorKey, followTailRef: followTail, scrollRef, loadOlderPage });
    useOlderRowsReveal(view, false);
    if (loadingTransitions[loadingTransitions.length - 1] !== view.backfillLoading) {
      loadingTransitions.push(view.backfillLoading);
    }
    if (view.backfillLoading) loadingLabels.add(view.olderProgressLabel);
    const attachLog = (node: HTMLDivElement | null) => {
      scrollRef.current = node;
      if (node) {
        Object.defineProperty(node, "clientHeight", { configurable: true, get: () => clientHeight });
        Object.defineProperty(node, "scrollHeight", { configurable: true, get: () => currentContentHeight() });
      }
    };
    return (
      <div ref={attachLog} role="log">
        <div ref={(el) => { contentEl = el; }}>
          <ChatHistoryTopSentinel scrollRef={scrollRef} active railsVisible hasMore={view.hasHiddenOlder || view.canBackfillOlder}
            loading={view.backfillLoading} stalled={view.backfillNotice === "stalled_cursor"} resting={view.olderResting}
            olderMessageLabel={view.olderMessageLabel} progressLabel={view.olderProgressLabel} sessionKey={KEY}
            onLoadOlder={source => view.loadOlder(isAutoFillLoadSource(source, followTail.current)) !== false}
            createObserver={cb => ({ observe: () => queueMicrotask(() => cb(true)), disconnect() {} })} />
          {view.enrichedMessages.map(entry => <div key={entry.msg.id} data-row="" />)}
        </div>
      </div>
    );
  }

  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const checkButtonStillHidden = () => {
    const btn = host.querySelector<HTMLButtonElement>('[data-testid="chat-load-older"]');
    if (btn && !btn.parentElement?.className.includes("sr-only")) buttonFlashed = true;
  };

  await act(async () => root!.render(<Harness />));
  checkButtonStillHidden();
  expect(pendingPages).toHaveLength(1);
  expect(view.backfillLoading).toBe(true);

  // Mid-fill: working agent streams live rows and content resizes while page 1 is in flight.
  await act(async () => {
    commitTranscriptBatch(KEY, { kind: "delta", authority, range: null, rows: [text("live-1")] }, false);
  });
  await notifyContent();
  checkButtonStillHidden();
  expect(view.backfillLoading).toBe(true);

  // Resolve pages one by one until viewport overflows (> 900px); live row also arrives after page 2.
  let steps = 0;
  while (pendingPages.length > 0 && steps < 6) {
    steps += 1;
    const next = pendingPages.shift()!;
    await act(async () => { next.resolve(); });
    checkButtonStillHidden();
    if (steps === 2) {
      await act(async () => {
        commitTranscriptBatch(KEY, { kind: "delta", authority, range: null, rows: [text("live-2")] }, false);
      });
      await notifyContent();
      checkButtonStillHidden();
    }
  }
  await notifyContent();
  checkButtonStillHidden();

  // Exactly one quiet loading cycle across all pages (no true->false->true flicker).
  expect(loadingTransitions.filter((state, idx) => idx === 0 || state !== loadingTransitions[idx - 1])).toEqual([false, true, false]);
  expect([...loadingLabels]).toEqual(["Loading earlier messages"]);
  expect(buttonFlashed).toBe(false);
  expect(view.backfillLoading).toBe(false);
  expect(currentContentHeight()).toBeGreaterThan(clientHeight);
});

it("applies the same quiet multi-page fill for item-based sessions (OpenCode/ACP) with folded commands", async () => {
  const clientHeight = 900;
  const rowHeight = 60;
  let view!: ReturnType<typeof useChatWindowView>;
  let contentEl: HTMLDivElement | null = null;
  const loadingTransitions: boolean[] = [];

  commitTranscriptBatch(KEY, {
    kind: "snapshot",
    authority,
    range: { start: 300, end: 320, unit: "items" },
    rows: [
      ...Array.from({ length: 18 }, (_, i): NormalizedChatMessage => ({
        id: `item-cmd-${i}`, type: "tool_call", content: "", toolId: `item-cmd-${i}`, toolName: "shell", toolKind: "command", toolSummary: `step ${i}`,
      })),
      text("item-report"),
      text("item-final"),
    ],
  });

  const loadOlderPage = async (before: number) => {
    const start = Math.max(0, before - 20);
    const rows = [
      ...Array.from({ length: 15 }, (_, i): NormalizedChatMessage => ({
        id: `old-cmd-${start}-${i}`, type: "tool_call", content: "", toolId: `old-cmd-${start}-${i}`, toolName: "shell", toolKind: "command", toolSummary: `s ${i}`,
      })),
      ...many(5, at => text(`old-msg-${start}-${at}`)),
    ];
    const outcome = commitTranscriptBatch(KEY, { kind: "backfill", authority, range: { start, end: before, unit: "items" }, rows }, false);
    return outcome === "adopted" ? { cursor: start, consumedBytes: 0, rows: rows.length, messages: rows } : null;
  };

  const currentContentHeight = () => (contentEl?.querySelectorAll("[data-row]").length ?? 0) * rowHeight;

  function Harness() {
    const scrollRef = useRef<HTMLDivElement>(null);
    const followTail = useRef(true);
    const { anchorKey, transcript } = useTranscriptWindow(KEY);
    view = useChatWindowView({ tabId: "items-fill", windowKey: KEY, transcript, anchorKey, followTailRef: followTail, scrollRef, loadOlderPage });
    useOlderRowsReveal(view, false);
    if (loadingTransitions[loadingTransitions.length - 1] !== view.backfillLoading) {
      loadingTransitions.push(view.backfillLoading);
    }
    const attachLog = (node: HTMLDivElement | null) => {
      scrollRef.current = node;
      if (node) {
        Object.defineProperty(node, "clientHeight", { configurable: true, get: () => clientHeight });
        Object.defineProperty(node, "scrollHeight", { configurable: true, get: () => currentContentHeight() });
      }
    };
    return (
      <div ref={attachLog} role="log">
        <div ref={(el) => { contentEl = el; }}>
          <ChatHistoryTopSentinel scrollRef={scrollRef} active railsVisible hasMore={view.hasHiddenOlder || view.canBackfillOlder}
            loading={view.backfillLoading} stalled={false} resting={view.olderResting}
            olderMessageLabel={view.olderMessageLabel} progressLabel={view.olderProgressLabel} sessionKey={KEY}
            onLoadOlder={source => view.loadOlder(isAutoFillLoadSource(source, followTail.current)) !== false}
            createObserver={cb => ({ observe: () => queueMicrotask(() => cb(true)), disconnect() {} })} />
          {view.enrichedMessages.map(entry => <div key={entry.msg.id} data-row="" />)}
        </div>
      </div>
    );
  }

  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<Harness />));

  expect(loadingTransitions.filter((state, idx) => idx === 0 || state !== loadingTransitions[idx - 1])).toEqual([false, true, false]);
  expect(view.backfillLoading).toBe(false);
  expect(currentContentHeight()).toBeGreaterThan(clientHeight);
});

it("keeps detached short chats on the auto-fill budget during streaming and never fires a manual load", async () => {
  const clientHeight = 900;
  const rowHeight = 20;
  let view!: ReturnType<typeof useChatWindowView>;
  let followTail!: MutableRefObject<boolean>;
  let contentEl: HTMLDivElement | null = null;
  const reads: number[] = [];
  const loadCalls: Array<{ source: ChatHistoryLoadSource; fill: boolean }> = [];
  const roListeners = new Set<{ targets: Set<Element>; cb: ResizeObserverCallback }>();
  vi.stubGlobal("ResizeObserver", class {
    private entry: { targets: Set<Element>; cb: ResizeObserverCallback };
    constructor(cb: ResizeObserverCallback) {
      this.entry = { targets: new Set(), cb };
      roListeners.add(this.entry);
    }
    observe(target: Element) { this.entry.targets.add(target); }
    unobserve(target: Element) { this.entry.targets.delete(target); }
    disconnect() { this.entry.targets.clear(); roListeners.delete(this.entry); }
  });
  const currentContentHeight = () => (contentEl?.querySelectorAll("[data-row]").length ?? 0) * rowHeight;
  const notifyContent = () => act(async () => {
    const height = currentContentHeight();
    for (const listener of Array.from(roListeners)) {
      if (contentEl && listener.targets.has(contentEl)) {
        listener.cb([{ target: contentEl, contentRect: { height, width: 390 }, borderBoxSize: [{ blockSize: height, inlineSize: 390 }] } as unknown as ResizeObserverEntry], {} as ResizeObserver);
      }
    }
  });

  // 2 rows at 19..20 MB; each 1 MB backfill adds 1 row, so 8 MB fill ends at 10 rows (200px <= 900px).
  commitTranscriptBatch(KEY, { kind: "snapshot", authority, range: { start: 19 * MB, end: 20 * MB, unit: "bytes" }, rows: many(2, at => text(`tail-${at}`)) });
  const loadOlderPage = async (before: number) => {
    const start = before - MB;
    reads.push(start / MB);
    const rows = [text(`old-${start / MB}`)];
    const outcome = commitTranscriptBatch(KEY, { kind: "backfill", authority, range: { start, end: before, unit: "bytes" }, rows }, false);
    return outcome === "adopted" ? { cursor: start, consumedBytes: MB, rows: rows.length, messages: rows } : null;
  };

  function Harness() {
    const scrollRef = useRef<HTMLDivElement>(null);
    followTail = useRef(true);
    const { anchorKey, transcript } = useTranscriptWindow(KEY);
    view = useChatWindowView({ tabId: "detached-short", windowKey: KEY, transcript, anchorKey, followTailRef: followTail, scrollRef, loadOlderPage });
    useOlderRowsReveal(view, false);
    const attachLog = (node: HTMLDivElement | null) => {
      scrollRef.current = node;
      if (node) {
        Object.defineProperty(node, "clientHeight", { configurable: true, get: () => clientHeight });
        Object.defineProperty(node, "scrollHeight", { configurable: true, get: () => currentContentHeight() });
      }
    };
    return (
      <div ref={attachLog} role="log">
        <div ref={(el) => { contentEl = el; }}>
          <ChatHistoryTopSentinel scrollRef={scrollRef} active railsVisible hasMore={view.hasHiddenOlder || view.canBackfillOlder}
            loading={view.backfillLoading} fillExhausted={view.initialFillExhausted}
            stalled={view.backfillNotice === "stalled_cursor"} resting={view.olderResting}
            olderMessageLabel={view.olderMessageLabel} progressLabel={view.olderProgressLabel} sessionKey={KEY}
            onLoadOlder={source => {
              const fill = isAutoFillLoadSource(source, followTail.current);
              loadCalls.push({ source, fill });
              return view.loadOlder(fill) !== false;
            }}
            createObserver={cb => ({ observe: () => queueMicrotask(() => cb(true)), disconnect() {} })} />
          {view.enrichedMessages.map(entry => <div key={entry.msg.id} data-row="" />)}
        </div>
      </div>
    );
  }

  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<Harness />));
  expect(reads).toEqual([18, 17, 16, 15, 14, 13, 12, 11]);
  expect(view.initialFillExhausted).toBe(true);

  // User detaches on the still-short chat while the agent streams new rows.
  followTail.current = false;
  loadCalls.length = 0;
  for (let chunk = 1; chunk <= 5; chunk++) {
    await act(async () => {
      commitTranscriptBatch(KEY, { kind: "delta", authority, range: null, rows: [text(`stream-${chunk}`)] }, false);
    });
    await notifyContent();
  }
  expect(reads).toEqual([18, 17, 16, 15, 14, 13, 12, 11]);
  expect(loadCalls.every(call => call.source === "short_fill" && call.fill === true)).toBe(true);
  expect(view.backfillLoading).toBe(false);
});

it("switches from loading to the idle button in the same commit with no empty frame when initial fill exhausts on a short view", async () => {
  const clientHeight = 900;
  const rowHeight = 20;
  let view!: ReturnType<typeof useChatWindowView>;
  let contentEl: HTMLDivElement | null = null;
  let host!: HTMLDivElement;
  const pendingPages: Array<() => void> = [];
  const commits: Array<{ loading: boolean; buttonVisible: boolean }> = [];

  commitTranscriptBatch(KEY, { kind: "snapshot", authority, range: { start: 19 * MB, end: 20 * MB, unit: "bytes" }, rows: many(2, at => text(`tail-${at}`)) });
  const loadOlderPage = (before: number) => new Promise<{ cursor: number; consumedBytes: number; rows: number; messages: NormalizedChatMessage[] } | null>(resolve => {
    pendingPages.push(() => {
      const start = before - MB;
      const rows = [text(`old-${start / MB}`)];
      const outcome = commitTranscriptBatch(KEY, { kind: "backfill", authority, range: { start, end: before, unit: "bytes" }, rows }, false);
      resolve(outcome === "adopted" ? { cursor: start, consumedBytes: MB, rows: rows.length, messages: rows } : null);
    });
  });

  function Harness() {
    const scrollRef = useRef<HTMLDivElement>(null);
    const followTail = useRef(true);
    const { anchorKey, transcript } = useTranscriptWindow(KEY);
    view = useChatWindowView({ tabId: "same-commit-idle", windowKey: KEY, transcript, anchorKey, followTailRef: followTail, scrollRef, loadOlderPage });
    useOlderRowsReveal(view, false);
    const attachLog = (node: HTMLDivElement | null) => {
      scrollRef.current = node;
      if (node) {
        Object.defineProperty(node, "clientHeight", { configurable: true, get: () => clientHeight });
        Object.defineProperty(node, "scrollHeight", { configurable: true, get: () => (contentEl?.querySelectorAll("[data-row]").length ?? 0) * rowHeight });
      }
    };
    // Observe DOM synchronously after every commit (before browser paint).
    useLayoutEffect(() => {
      const btn = host.querySelector<HTMLButtonElement>('[data-testid="chat-load-older"]');
      if (!btn) return;
      commits.push({
        loading: view.backfillLoading,
        buttonVisible: !btn.parentElement?.className.includes("sr-only"),
      });
    });
    return (
      <div ref={attachLog} role="log">
        <div ref={(el) => { contentEl = el; }}>
          <ChatHistoryTopSentinel scrollRef={scrollRef} active railsVisible hasMore={view.hasHiddenOlder || view.canBackfillOlder}
            loading={view.backfillLoading} fillExhausted={view.initialFillExhausted}
            stalled={view.backfillNotice === "stalled_cursor"} resting={view.olderResting}
            olderMessageLabel={view.olderMessageLabel} progressLabel={view.olderProgressLabel} sessionKey={KEY}
            onLoadOlder={source => view.loadOlder(isAutoFillLoadSource(source, followTail.current)) !== false}
            createObserver={cb => ({ observe: () => queueMicrotask(() => cb(true)), disconnect() {} })} />
          {view.enrichedMessages.map(entry => <div key={entry.msg.id} data-row="" />)}
        </div>
      </div>
    );
  }

  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<Harness />));

  let steps = 0;
  while (pendingPages.length > 0 && steps < 10) {
    steps += 1;
    const next = pendingPages.shift()!;
    await act(async () => { next(); });
  }

  const firstLoading = commits.findIndex(entry => entry.loading);
  expect(firstLoading).toBeGreaterThanOrEqual(0);
  const afterStart = commits.slice(firstLoading);
  // Zero empty frames between loading=true and buttonVisible=true.
  expect(afterStart.some(entry => !entry.loading && !entry.buttonVisible)).toBe(false);
  expect(afterStart[afterStart.length - 1]).toEqual({ loading: false, buttonVisible: true });
});
