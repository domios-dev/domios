import { act, useRef, type MutableRefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { transcriptBackfillCursor, transcriptRowCount, type NormalizedChatMessage, type TimelineItem } from "@codeterm/chat-core";
import { timelineSourceIds } from "./chatPagingModel";
import type { MountedEnrichRange } from "./chatViewportEnrichment";
import { clearTranscriptWindows, commitTranscriptBatch, readTranscriptWindow, useTranscriptWindow } from "./transcriptStore";
import { useChatWindowView, useOlderRowsReveal } from "./useChatWindowView";
import { __resetWebEventsForTest } from "../../lib/webEvents";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const MB = 1024 * 1024;
const KEY = "huge:session";
const authority = { sourceSessionId: "huge", sessionBindingNonce: "nonce" };
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  clearTranscriptWindows();
  __resetWebEventsForTest();
});

/** Every page boundary falls inside a run of the same tool, so an older page always extends a shown row. */
const storedPage = (index: number): NormalizedChatMessage[] => Array.from({ length: 20 }, (_, at) => {
  const id = `p${index}-${at}`;
  return at < 2 || at > 17
    ? { id, type: "tool_call", content: "", toolId: id, toolName: "Bash", toolKind: "command", toolSummary: id, toolInput: { command: id } }
    : { id, type: at % 2 ? "assistant" : "user", content: id };
});

async function mount(pages: number, pageAt = storedPage) {
  let view!: ReturnType<typeof useChatWindowView>;
  let followTail!: MutableRefObject<boolean>;
  let reads = 0;
  const refused = { current: false };
  commitTranscriptBatch(KEY, { kind: "snapshot", authority, range: { start: (pages - 1) * MB, end: pages * MB }, rows: pageAt(pages - 1) });
  const loadOlderPage = async (before: number) => {
    reads++;
    if (refused.current) return null;
    const start = before - MB;
    const rows = pageAt(start / MB);
    const outcome = commitTranscriptBatch(KEY, { kind: "backfill", authority, range: { start, end: before }, rows }, !followTail.current);
    return outcome === "adopted"
      ? { cursor: start, consumedBytes: MB, rows: rows.length, messages: rows } : null;
  };
  const userScrolling = { current: false };
  const mountedRange: MutableRefObject<MountedEnrichRange | null> = { current: null };
  function Harness() {
    followTail = useRef(true);
    const { anchorKey, transcript } = useTranscriptWindow(KEY);
    view = useChatWindowView({ tabId: "huge", windowKey: KEY, transcript, anchorKey, followTailRef: followTail, loadOlderPage,
      mountedRangeKeysRef: mountedRange });
    useOlderRowsReveal(view, userScrolling.current);
    return null;
  }
  root = createRoot(document.createElement("div"));
  await act(async () => root!.render(<Harness />));
  const step = async (run: () => unknown) => {
    reads = 0;
    await act(async () => { await run(); });
    return reads;
  };
  const commit = () => act(async () => root!.render(<Harness />));
  return { view: () => view, step, commit, userScrolling, mountedRange, refused };
}

const shownIds = (view: ReturnType<typeof useChatWindowView>) => view.enrichedMessages.map(entry => entry.msg.id);
const sources = (view: ReturnType<typeof useChatWindowView>) =>
  timelineSourceIds(view.enrichedMessages.map(entry => entry.item as TimelineItem));

it("pages to the first message and back in bounded steps with bounded memory and every row once", async () => {
  const pages = 120;
  const chat = await mount(pages);
  const seen = sources(chat.view());
  let steps = 0;
  while (chat.view().hasHiddenOlder || chat.view().canBackfillOlder) {
    const first = shownIds(chat.view())[0];
    expect(await chat.step(() => chat.view().loadOlder())).toBeLessThanOrEqual(8);
    const shown = shownIds(chat.view());
    expect(shown).toContain(first);
    expect(new Set(shown).size).toBe(shown.length);
    expect(transcriptRowCount(readTranscriptWindow(KEY).transcript)).toBeLessThan(1_200);
    for (const id of sources(chat.view())) seen.add(id);
    expect(++steps).toBeLessThan(pages);
  }
  expect(seen.size).toBe(pages * 20);
  expect(sources(chat.view()).has("p0-0")).toBe(true);

  const down = sources(chat.view());
  for (let index = 0; chat.view().hasNewerMessages && index < pages; index++) {
    expect(await chat.step(() => { chat.view().revealNewer(); })).toBeLessThanOrEqual(8);
    expect(transcriptRowCount(readTranscriptWindow(KEY).transcript)).toBeLessThan(1_200);
    for (const id of sources(chat.view())) down.add(id);
  }
  expect(down.size).toBe(pages * 20);
  expect(sources(chat.view()).has(`p${pages - 1}-19`)).toBe(true);
});

it("a reader whose newer messages cannot come back is told so and still reaches the newest one", async () => {
  const chat = await mount(120);
  while (chat.view().canBackfillOlder) await chat.step(() => chat.view().loadOlder());
  const usual = chat.view().newerMessageLabel;
  chat.refused.current = true;
  let asked = 0;
  for (let index = 0; index < 120 && asked === 0; index++) asked = await chat.step(() => { chat.view().revealNewer(); });
  expect(asked).toBe(1);
  const shown = shownIds(chat.view());
  expect(shown.length).toBeGreaterThan(0);
  expect(chat.view().newerMessageLabel).not.toBe(usual);
  expect(chat.view().hasNewerMessages).toBe(true);
  await chat.step(() => chat.view().showLatest());
  expect(sources(chat.view()).has("p119-19")).toBe(true);
  expect(chat.view().newerMessageLabel).toBe("Scroll to latest");
});

it("a reader whose place is no longer known keeps it, and pages again from the newest message", async () => {
  const chat = await mount(60);
  for (let index = 0; index < 3; index++) await chat.step(() => chat.view().loadOlder());
  const before = shownIds(chat.view());
  const cursor = () => transcriptBackfillCursor(readTranscriptWindow(KEY).transcript)!;
  const lost = cursor();
  chat.refused.current = true;
  while (await chat.step(() => chat.view().loadOlder()) === 0);
  expect(shownIds(chat.view())).toEqual(expect.arrayContaining(before));
  expect(cursor()).toBe(lost);
  expect(chat.view().olderMessageLabel).toContain("go to the newest message");
  await chat.step(() => chat.view().showLatest());
  expect(cursor()).toBe(59 * MB);
  chat.refused.current = false;
  await chat.step(() => chat.view().loadOlder());
  expect(cursor()).toBeLessThan(59 * MB);
});

it("stops after one bounded step over silent history and continues from the cursor", async () => {
  // Pages 10-39 hold no rows at all.
  const chat = await mount(50, index => index >= 10 && index < 40 ? [] : storedPage(index));
  const reads: number[] = [];
  let rested = false;
  while (!sources(chat.view()).has("p9-10") && reads.length < 12) {
    reads.push(await chat.step(() => chat.view().loadOlder()));
    rested ||= chat.view().backfillNotice === "limit";
  }
  // A few pages with rows, then at most eight without any.
  expect(Math.max(...reads)).toBeLessThanOrEqual(16);
  expect(rested).toBe(true);
  expect(sources(chat.view()).has("p9-10")).toBe(true);
});

it("reads on during a scroll gesture but shows the rows only once it ends", async () => {
  const chat = await mount(30);
  const before = shownIds(chat.view());
  chat.userScrolling.current = true;
  expect(await chat.step(() => chat.view().loadOlder())).toBeGreaterThan(0);
  expect(shownIds(chat.view())).toEqual(before);
  chat.userScrolling.current = false;
  await chat.commit();
  expect(shownIds(chat.view()).length).toBe(before.length + 100);
  expect(shownIds(chat.view()).slice(-before.length)).toEqual(before);
});

it("stops reading and leaves the window alone once the reader has scrolled away from the top", async () => {
  const chat = await mount(60);
  await chat.step(() => chat.view().loadOlder());
  const shown = shownIds(chat.view());
  const far = [...timelineSourceIds([chat.view().enrichedMessages[120].item as TimelineItem])][0];
  chat.mountedRange.current = { key: KEY, startKey: far, endKey: null, atTail: false };
  expect(await chat.step(() => chat.view().loadOlder())).toBe(1);
  expect(shownIds(chat.view())).toEqual(shown);
});
