import { act, useRef, type MutableRefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { SOURCE_END, transcriptBackfillCursor, transcriptRows, type NormalizedChatMessage } from "@codeterm/chat-core";
import { clearTranscriptWindows, commitTranscriptBatch, readTranscriptWindow, useTranscriptWindow } from "./transcriptStore";
import { useChatWindowView, useOlderRowsReveal } from "./useChatWindowView";
import { __resetWebEventsForTest } from "../../lib/webEvents";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const KEY = "long:session";
const TURN_BYTES = 10_000;
const PAGE_TURNS = 40;
const authority = { sourceSessionId: "long", sessionBindingNonce: "nonce" };
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  clearTranscriptWindows();
  __resetWebEventsForTest();
});

const stored = (turn: number): NormalizedChatMessage[] => [
  { id: `uuid-${turn}`, runtimeSourceItemId: `uuid-${turn}`, type: "user", content: `ask ${turn}`, timestamp: "2026-12-14T10:00:00.000Z" },
  { id: `reply-${turn}`, type: "assistant", content: `answer ${turn}`, timestamp: "2026-12-14T10:00:00.000Z" },
];
const live = (turn: number): NormalizedChatMessage[] => [
  { id: `send-${turn}`, runtimeSourceItemId: `uuid-${turn}`, type: "user", content: `ask ${turn}`, timestamp: "2026-12-14T10:00:00.000Z" },
  { id: `reply-${turn}`, type: "assistant", content: `answer ${turn}` },
];
const turnsBetween = (from: number, to: number, rows: typeof live) =>
  Array.from({ length: to - from }, (_, index) => rows(from + index)).flat();

it("reads back to the first message after a long live session dropped its stored page, then returns to the tail", async () => {
  const total = 310;
  const attachedAt = 100;
  commitTranscriptBatch(KEY, { kind: "snapshot", authority, rows: turnsBetween(attachedAt - PAGE_TURNS, attachedAt, stored),
    range: { start: (attachedAt - PAGE_TURNS) * TURN_BYTES, end: attachedAt * TURN_BYTES } });
  commitTranscriptBatch(KEY, { kind: "delta", authority, range: null, rows: turnsBetween(attachedAt - PAGE_TURNS, attachedAt, live) });
  for (let turn = attachedAt; turn < total; turn++) {
    commitTranscriptBatch(KEY, { kind: "delta", authority, range: null, rows: live(turn) });
  }
  expect(transcriptBackfillCursor(readTranscriptWindow(KEY).transcript)).toBe(SOURCE_END);

  let view!: ReturnType<typeof useChatWindowView>;
  let followTail!: MutableRefObject<boolean>;
  const loadOlderPage = async (before: number) => {
    const end = Math.min(before, total * TURN_BYTES);
    const start = Math.max(0, end - PAGE_TURNS * TURN_BYTES);
    const rows = turnsBetween(start / TURN_BYTES, end / TURN_BYTES, stored);
    const outcome = commitTranscriptBatch(KEY, { kind: "backfill", authority, range: { start, end }, rows }, !followTail.current);
    return outcome === "adopted" ? { cursor: start, consumedBytes: end - start, rows: rows.length,
      messages: transcriptRows(readTranscriptWindow(KEY).transcript, "source") } : null;
  };
  function Harness() {
    followTail = useRef(true);
    const { anchorKey, transcript } = useTranscriptWindow(KEY);
    view = useChatWindowView({ tabId: "long", windowKey: KEY, transcript, anchorKey, followTailRef: followTail, loadOlderPage,
      transcriptOrder: "source" });
    useOlderRowsReveal(view, false);
    return null;
  }
  root = createRoot(document.createElement("div"));
  await act(async () => root!.render(<Harness />));

  const turns = () => {
    const contents = view.enrichedMessages.map(entry => entry.msg.content);
    for (const [index, content] of contents.entries()) {
      if (content.startsWith("ask ")) expect(contents[index + 1] ?? content.replace("ask", "answer")).toBe(content.replace("ask", "answer"));
    }
    const replies = contents.filter(content => content.startsWith("answer ")).map(content => Number(content.slice(7)));
    expect(replies).toEqual(replies.map((_, index) => replies[0] + index));
    return replies;
  };
  expect(turns().slice(-1)[0]).toBe(total - 1);
  expect(view.olderProgressLabel).toBe("Loading earlier messages");

  let steps = 0;
  while (turns()[0] > 0) {
    await act(async () => { await view.loadOlder(); });
    expect(++steps).toBeLessThan(40);
  }
  expect(view.canBackfillOlder).toBe(false);

  for (let step = 0; view.hasNewerMessages && step < 40; step++) {
    await act(async () => { view.revealNewer(); });
    turns();
  }
  await act(async () => { view.showLatest(); });
  expect(turns().slice(-1)[0]).toBe(total - 1);
});
