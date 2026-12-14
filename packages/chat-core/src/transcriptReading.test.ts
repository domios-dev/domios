import assert from "node:assert/strict";
import { test } from "node:test";
import { reduceToolEvents } from "./toolEvents";
import { keepShownRowIds } from "./timelineStability";
import { createTranscriptState, reduceTranscript, transcriptBackfillCursor, transcriptRowCount, transcriptRows, type TranscriptState } from "./transcript";
import { releaseReadHistory, transcriptHole, trimReadingHistory } from "./transcriptReading";
import type { NormalizedChatMessage } from "./types";

const authority = { sourceSessionId: "s", sessionBindingNonce: "n" };
const PAGE = 100;
const page = (start: number): NormalizedChatMessage[] => Array.from({ length: 10 }, (_, index) => ({
  id: `m-${start + index * 10}`, type: "assistant", content: `row ${start + index * 10}`,
}));
const read = (state: TranscriptState, end: number) => reduceTranscript(state, {
  kind: "backfill", authority, range: { start: end - PAGE, end }, rows: page(end - PAGE),
});

function loaded(pages: number): TranscriptState {
  let state = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority, range: { start: 9_900, end: 10_000 }, rows: page(9_900),
  }).state;
  for (let index = 0; index < pages; index++) state = read(state, transcriptBackfillCursor(state)!).state;
  return state;
}
const ids = (state: TranscriptState) => transcriptRows(state).map((row) => row.id);

test("pages far below the reader leave memory and come back whole and in order", () => {
  const full = loaded(8);
  const trimmed = trimReadingHistory(full, new Set(["m-9100"]), "newer", 20);
  assert.deepEqual(transcriptHole(trimmed)?.pageEnds, [9_500, 9_600, 9_700, 9_800, 9_900]);
  assert.equal(transcriptRowCount(trimmed), 40);
  assert.equal(transcriptBackfillCursor(trimmed), 9_100);

  let refilled = trimmed;
  for (const end of transcriptHole(trimmed)!.pageEnds) refilled = read(refilled, end).state;
  assert.equal(transcriptHole(refilled), null);
  assert.deepEqual(ids(refilled), ids(full));
});

test("pages far above the reader are dropped and the cursor returns to the first kept page", () => {
  const full = loaded(8);
  const trimmed = trimReadingHistory(full, new Set(["m-9800"]), "older", 20);
  assert.equal(transcriptBackfillCursor(trimmed), 9_600);
  let again = trimmed;
  while (transcriptBackfillCursor(again)! > 9_100) again = read(again, transcriptBackfillCursor(again)!).state;
  assert.deepEqual(ids(again), ids(full));
});

test("a chat paged by row numbers puts far pages back on disk too, and never hides rows after renumbering", () => {
  const item = (from: number, to: number, shift = 0) => ({
    authority, range: { unit: "items" as const, start: from, end: to },
    rows: Array.from({ length: to - from }, (_, index): NormalizedChatMessage => ({
      id: `i-${from + index + shift}`, type: "assistant", content: "row",
    })),
  });
  const commit = (state: TranscriptState, kind: "snapshot" | "backfill", batch: ReturnType<typeof item>) =>
    reduceTranscript(state, { kind, ...batch });
  let full = commit(createTranscriptState(), "snapshot", item(80, 100)).state;
  while (transcriptBackfillCursor(full)! > 0) {
    const end = transcriptBackfillCursor(full)!;
    full = commit(full, "backfill", item(end - 10, end)).state;
  }
  const trimmed = trimReadingHistory(full, new Set(["i-0"]), "newer", 20);
  assert.deepEqual(transcriptHole(trimmed)?.pageEnds, [40, 50, 60, 70, 80]);
  assert.equal(transcriptRowCount(trimmed), 50);

  const grown = commit(trimmed, "snapshot", item(85, 105)).state;
  assert.equal(transcriptHole(grown)?.pageEnds.length, 5, "new rows at the tail leave the hole as it is");
  let refilled = grown;
  for (const end of transcriptHole(grown)!.pageEnds) refilled = commit(refilled, "backfill", item(end - 10, end)).state;
  assert.equal(transcriptHole(refilled), null);
  assert.deepEqual(ids(refilled), item(0, 105).rows.map((row) => row.id));

  // Numbered anew, the page above the reader can hold rows they already have, or rows that went back to disk.
  const near = commit(commit(createTranscriptState(), "snapshot", item(80, 100)).state, "backfill", item(70, 80)).state;
  for (const [shift, first] of [[4, 64], [20, 70]]) {
    assert.deepEqual(ids(commit(near, "backfill", item(60, 70, shift)).state), item(first, 100).rows.map((row) => row.id));
  }
  const top = trimReadingHistory(commit(full, "snapshot", item(100, 101)).state, new Set(["i-30"]), "older", 0);
  const above = trimReadingHistory(top, new Set(["i-30"]), "newer", 20);
  assert.ok(transcriptHole(above) && transcriptBackfillCursor(above)! > 0);
  const end = transcriptBackfillCursor(above)!;
  assert.equal(commit(above, "backfill", item(end - 10, end, 55)).outcome, "rejected_range");

  assert.equal(commit(trimmed, "backfill", item(30, 40, 3)).outcome, "rejected_range");
  const renumbered = commit(trimmed, "snapshot", item(60, 90, 500)).state;
  assert.equal(transcriptHole(renumbered), null);
  assert.equal(transcriptBackfillCursor(renumbered), 60);
});

test("returning to the tail forgets the far pages and paging starts right above it", () => {
  const released = releaseReadHistory(trimReadingHistory(loaded(8), new Set(["m-9100"]), "newer", 20));
  assert.equal(transcriptHole(released), null);
  assert.deepEqual(ids(released), page(9_900).map((row) => row.id));
  assert.equal(transcriptBackfillCursor(released), 9_900);
});

test("a page that does not join the loaded rows is refused", () => {
  const state = loaded(1);
  assert.equal(read(state, 9_700).outcome, "rejected_range");
});

test("live rows during a long read evict nothing the reader has loaded", () => {
  const state = loaded(8);
  const live = { kind: "delta" as const, authority, range: { start: 10_000, end: 10_100 }, rows: page(10_000) };
  assert.equal(transcriptBackfillCursor(reduceTranscript(state, live, 20, true).state), 9_100);
  assert.notEqual(transcriptBackfillCursor(reduceTranscript(state, live, 20).state), 9_100);
});

test("a folded row keeps the id it was shown under when older calls join it", () => {
  const call = (index: number): NormalizedChatMessage => ({
    id: `c-${index}`, type: "tool_call", content: "", toolId: `t-${index}`, toolName: "Bash", toolKind: "command",
    toolSummary: `run ${index}`, toolInput: { command: `run ${index}` },
  });
  const shown = reduceToolEvents([call(2), call(3)]);
  const extended = reduceToolEvents([call(0), call(1), call(2), call(3)]);
  assert.equal(extended.length, 1);
  const kept = keepShownRowIds(shown, extended)[0];
  assert.equal(kept.kind === "tool" && kept.event.message.id, "c-2");
});
