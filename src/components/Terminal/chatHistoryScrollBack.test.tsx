import { act, useRef, type MutableRefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { NormalizedChatMessage, TimelineItem } from "@codeterm/chat-core";
import { ChatHistoryTopSentinel } from "./ChatHistoryTopSentinel";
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
        onReadUp={view.resumeOlder} onLoadOlder={source => view.loadOlder(source === "sentinel" && followTail.current) !== false}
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
  expect(chat.view().olderResting).toBe(true);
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

it("opening with keyboard up then dismissing it or collapsing rows still fills or shows the load-older button", async () => {
  let clientHeight = 400;
  let rowHeight = 36;
  let notifySentinel: ((near: boolean) => void) | undefined;
  let view!: ReturnType<typeof useChatWindowView>;
  const reads: number[] = [];
  // Page 19: 20 rows (720px > 400px with keyboard up, <= 900px once dismissed).
  // Pages 18..11: 1 row each (8 MB spent -> 28 rows * 36px = 1008px > 900px, overflowing).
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
      if (node) {
        Object.defineProperty(node, "clientHeight", { configurable: true, get: () => clientHeight });
        Object.defineProperty(node, "scrollHeight", {
          configurable: true,
          get: () => node.querySelectorAll("[data-row]").length * rowHeight,
        });
      }
    };
    return <div ref={attachLog} role="log">
      <ChatHistoryTopSentinel scrollRef={scrollRef} active railsVisible hasMore={view.hasHiddenOlder || view.canBackfillOlder}
        loading={view.backfillLoading} stalled={view.backfillNotice === "stalled_cursor"} resting={view.olderResting}
        olderMessageLabel={view.olderMessageLabel} sessionKey={KEY} userScrollingRef={userScrolling}
        onReadUp={view.resumeOlder} onLoadOlder={source => view.loadOlder(source === "sentinel" && followTail.current) !== false}
        createObserver={callback => ({ observe: () => { notifySentinel = callback; }, disconnect() {} })} />
      {view.enrichedMessages.map(entry => <div key={entry.msg.id} data-row="" />)}
    </div>;
  }
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<Harness />));
  // 1. Opened with keyboard up (720px > 400px): overflows, so 0 extra pages are read.
  expect(reads).toEqual([]);

  // 2. Keyboard closes (clientHeight 400 -> 900, 720px <= 900px) and sentinel intersects:
  // unused 8 MB budget fills pages 18..14 (25 * 36px = 900px still short) and page 13 (26 * 36px = 936px > 900px -> overflows!).
  clientHeight = 900;
  await act(async () => { notifySentinel?.(true); });
  expect(reads).toEqual([18, 17, 16, 15, 14, 13]);
  expect(view.olderResting).toBe(false);

  // 3. Mild shrink (rowHeight 36 -> 33 -> 26 * 33px = 858px <= 900px) spends the remaining 2 MB (pages 12, 11)
  // and overflows again (28 * 33px = 924px > 900px), leaving olderResting false with the 8 MB budget spent.
  rowHeight = 33;
  await act(async () => { notifySentinel?.(false); notifySentinel?.(true); });
  expect(reads).toEqual([18, 17, 16, 15, 14, 13, 12, 11]);
  expect(view.olderResting).toBe(false);

  // 4. A group collapses while the 8 MB budget is already spent (28 * 14px = 392px <= 900px):
  // sentinel intersection calls loadOlder(true), sees short + exhausted, and immediately exposes the button.
  rowHeight = 14;
  await act(async () => { notifySentinel?.(false); notifySentinel?.(true); });
  expect(reads).toEqual([18, 17, 16, 15, 14, 13, 12, 11]);
  expect(view.olderResting).toBe(true);
  const button = host.querySelector<HTMLButtonElement>('[data-testid="chat-load-older"]')!;
  expect(button.parentElement?.className).not.toContain("sr-only");
});
