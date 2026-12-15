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
async function open(pages: number, pageAt: PageAt, openPages = 1) {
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
    view = useChatWindowView({ tabId: "scroll-back", windowKey: KEY, transcript, anchorKey, followTailRef: followTail, loadOlderPage });
    useOlderRowsReveal(view, false);
    return <div ref={scrollRef} role="log">
      <ChatHistoryTopSentinel scrollRef={scrollRef} active railsVisible hasMore={view.hasHiddenOlder || view.canBackfillOlder}
        loading={view.backfillLoading} stalled={view.backfillNotice === "stalled_cursor"} resting={view.olderResting}
        olderMessageLabel={view.olderMessageLabel} sessionKey={KEY} userScrollingRef={userScrolling}
        onReadUp={view.resumeOlder} onLoadOlder={() => view.loadOlder(followTail.current) !== false}
        createObserver={callback => ({ observe: () => { observers++; queueMicrotask(() => callback(true)); }, disconnect() {} })} />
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
