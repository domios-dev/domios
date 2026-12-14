import assert from "node:assert/strict";
import { test } from "node:test";
import { reduceToolEvents } from "./toolEvents";
import { createTranscriptState, reduceTranscript, transcriptRows, type TranscriptBatch } from "./transcript";
import type { NormalizedChatMessage } from "./types";

const authority = { sourceSessionId: "session", sessionBindingNonce: "binding" };
const call = (fields: Partial<NormalizedChatMessage>): NormalizedChatMessage =>
  ({ id: "call", type: "tool_call", content: "", toolId: "call", toolKind: "command", toolName: "Bash", ...fields });
/** The session file holds the call but no result; the reader has no better status for it. */
const open = call({ runtimeSourceItemId: "call", toolStatus: "completed", seq: 2, timestamp: "2026-12-14T11:00:00.000Z" });
const ended = { ...open, toolResult: "output", toolError: false, toolPairing: "paired" as const };
const running = call({ toolStatus: "running", toolStartedAtMs: 5, seq: 9 });
const finished = call({ toolStatus: "completed", toolResult: "output", toolError: false, toolPairing: "paired", toolCompletedAtMs: 9, seq: 9 });
const interrupted = call({ toolStatus: "interrupted", toolInterrupted: true, toolError: false, seq: 9 });

const stored = (row: NormalizedChatMessage): TranscriptBatch => ({ kind: "snapshot", authority, range: { start: 0, end: 100 }, rows: [row] });
const live = (row: NormalizedChatMessage): TranscriptBatch => ({ kind: "delta", authority, range: null, rows: [row] });
const status = (...batches: TranscriptBatch[]) => {
  const state = batches.reduce((current, batch) => {
    const result = reduceTranscript(current, batch);
    assert.equal(result.outcome, "adopted");
    return result.state;
  }, createTranscriptState());
  const events = reduceToolEvents(transcriptRows(state)).flatMap((item) => item.kind === "tool" ? item.event.commandBatch ?? [item.event] : []);
  assert.equal(events.length, 1);
  return events[0].status;
};

test("a command that still runs reads as running after a reload, whichever copy lands first", () => {
  assert.equal(status(stored(open), live(running)), "pending");
  assert.equal(status(live(running), stored(open)), "pending");
  assert.equal(status(stored(open), live(running), stored(open)), "pending");
});

test("only a real end settles it, and a late running copy never reopens it", () => {
  for (const [end, expected] of [[finished, "success"], [interrupted, "interrupted"]] as const) {
    assert.equal(status(stored(open), live(running), live(end)), expected);
    assert.equal(status(stored(open), live(end), live(running)), expected);
    assert.equal(status(live(end), stored(open)), expected);
    assert.equal(status(live(end), stored(open), live(running)), expected);
  }
  assert.equal(status(live(running), stored(ended)), "success");
  assert.equal(status(stored(ended), live(running)), "success");
});

test("a stored call without a result never reads as done", () => {
  assert.equal(status(stored(open)), "unresolved");
  assert.equal(status(stored(ended)), "success");
  // Its result may be in another page, as its own row.
  const result: NormalizedChatMessage = { id: "call:result", type: "tool_result", content: "", toolId: "call", toolResult: "output",
    toolError: false, toolStatus: "completed", toolPairing: "paired", runtimeSourceItemId: "call:result" };
  const events = reduceToolEvents([open, result]).flatMap((item) => item.kind === "tool" ? item.event.commandBatch ?? [item.event] : []);
  assert.deepEqual(events.map((event) => event.status), ["success"]);
  // A live completion without output is a real one.
  assert.equal(status(live(call({ toolStatus: "completed" }))), "success");
});
