import assert from "node:assert/strict";
import { test } from "vitest";
import {
  IDLE_RECORDING,
  recordingTransition,
  type RecordingEvent,
  type RecordingState,
} from "./recordingModel";

function run(events: RecordingEvent[], from: RecordingState = IDLE_RECORDING) {
  let state = from;
  const effects = events.map((event) => {
    const next = recordingTransition(state, event);
    state = next.state;
    return next.effect;
  });
  return { state, effects };
}

const toggle: RecordingEvent = { type: "toggle", tabId: "chat-1" };
const started: RecordingEvent = { type: "native", update: { phase: "recording", tabId: "chat-1" } };
const finished: RecordingEvent = { type: "native", update: { phase: "finished", tabId: "chat-1", path: "/tmp/r.mp4" } };

test("idle -> selecting -> recording -> stopped -> attached", () => {
  const selecting = run([toggle]);
  assert.deepEqual(selecting.effects, [{ type: "select", tabId: "chat-1" }]);
  assert.equal(selecting.state.phase, "selecting");

  const recording = run([toggle, started]);
  assert.equal(recording.state.phase, "recording");

  const stopped = run([toggle, started, toggle]);
  assert.equal(stopped.state.phase, "stopped");
  assert.deepEqual(stopped.effects[2], { type: "stop" });

  const attached = run([toggle, started, toggle, finished]);
  assert.equal(attached.state.phase, "attached");
  assert.deepEqual(attached.effects[3], { type: "attach", tabId: "chat-1", path: "/tmp/r.mp4" });
});

test("a recording stopped outside the window attaches without a stop request", () => {
  const result = run([toggle, started, { type: "native", update: { phase: "stopping", tabId: "chat-1" } }, finished]);
  assert.equal(result.state.phase, "attached");
  assert.equal(result.effects.filter((effect) => effect?.type === "stop").length, 0);
});

test("cancelling the selection or discarding the recording attaches nothing", () => {
  const cancel: RecordingEvent = { type: "native", update: { phase: "cancelled", tabId: "chat-1" } };
  for (const events of [[toggle, cancel], [toggle, started, cancel]]) {
    const result = run(events);
    assert.equal(result.state.phase, "cancelled");
    assert.equal(result.effects[result.effects.length - 1], null);
  }
});

test("repeated presses never open a second selection or stop twice", () => {
  assert.equal(run([toggle, toggle]).effects[1], null);
  const result = run([toggle, started, toggle, toggle]);
  assert.equal(result.effects[3], null);
  assert.equal(result.state.phase, "stopped");
});

test("after attached or cancelled the next press records again", () => {
  for (const done of [finished, { type: "native", update: { phase: "cancelled", tabId: null } } as const]) {
    const result = run([toggle, started, done, toggle]);
    assert.equal(result.state.phase, "selecting");
    assert.deepEqual(result.effects[3], { type: "select", tabId: "chat-1" });
  }
});

test("a failure returns to idle and says why", () => {
  const result = run([toggle, { type: "native", update: { phase: "failed", tabId: "chat-1", message: "no encoder" } }]);
  assert.equal(result.state.phase, "idle");
  assert.deepEqual(result.effects[1], { type: "notice", message: "no encoder" });
});

test("a selection that never started leaves the machine idle", () => {
  assert.equal(run([toggle, { type: "aborted" }]).state.phase, "idle");
});

test("without a chat tab the shortcut explains instead of selecting", () => {
  const result = run([{ type: "toggle", tabId: null }]);
  assert.equal(result.state.phase, "idle");
  assert.equal(result.effects[0]?.type, "notice");
});

test("a finished clip is attached even when the window never saw it start", () => {
  const result = run([finished]);
  assert.deepEqual(result.effects[0], { type: "attach", tabId: "chat-1", path: "/tmp/r.mp4" });
});
