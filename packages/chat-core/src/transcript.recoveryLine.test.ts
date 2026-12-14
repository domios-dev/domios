import assert from "node:assert/strict";
import { test } from "node:test";
import { createTranscriptState, projectTranscript, reduceTranscript, type TranscriptBatch, type TranscriptState } from "./transcript";
import type { NormalizedChatMessage } from "./types";

const authority = { sourceSessionId: "session", sessionBindingNonce: "binding" };
const at = (minute: number) => new Date(Date.UTC(2026, 11, 14, 10, minute)).toISOString();
const stored = (turn: number): NormalizedChatMessage[] => [
  { id: `ask-${turn}`, type: "user", content: `ask ${turn}`, timestamp: at(turn * 2) },
  { id: `reply-${turn}`, type: "assistant", content: `reply ${turn}`, timestamp: at(turn * 2) },
];
/** What the host sends for a terminal tab: the row is in no session file. */
const stop: NormalizedChatMessage = {
  id: "capacity-retry:record", type: "system", systemSubtype: "recovery_stopped", content: "opaque stop", timestamp: at(3),
};
const apply = (state: TranscriptState, batch: TranscriptBatch) => {
  const result = reduceTranscript(state, batch);
  assert.equal(result.outcome, "adopted");
  return result.state;
};
const file = (kind: "snapshot" | "delta", start: number, end: number): TranscriptBatch => ({
  kind, authority, range: { start, end },
  rows: Array.from({ length: end - start }, (_, index) => stored(start + index)).flat(),
});
const ids = (state: TranscriptState) => projectTranscript(state).rows.map(row => row.id);

test("a stop line stays at its failure while later turns follow it, also after a window reload", () => {
  let state = apply(createTranscriptState(), file("snapshot", 0, 2));
  state = apply(state, { kind: "delta", authority, range: null, rows: [stop] });
  assert.equal(ids(state).at(-1), stop.id);
  state = apply(state, file("delta", 2, 4));
  const expected = ["ask-0", "reply-0", "ask-1", "reply-1", stop.id, "ask-2", "reply-2", "ask-3", "reply-3"];
  assert.deepEqual(ids(state), expected);

  state = apply(state, file("snapshot", 0, 4));
  assert.deepEqual(ids(state), expected);
  state = apply(state, { kind: "delta", authority, range: null, rows: [stop] });
  assert.deepEqual(ids(state), expected, "the same failure sent again is the same row");
});
