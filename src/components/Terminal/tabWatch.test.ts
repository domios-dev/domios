import assert from "node:assert/strict";
import test from "node:test";
import { holdTabWatch, windowInFront } from "./tabWatch";

const front = { visible: true, focused: true, focusInFrame: false, nativeFocused: null };

test("a window is in front only while it is visible and provably focused", () => {
  assert.equal(windowInFront(front), true);
  assert.equal(windowInFront({ ...front, visible: false }), false);
  assert.equal(windowInFront({ ...front, focused: false }), false);
  assert.equal(windowInFront({ ...front, nativeFocused: false }), false);
  // A browser never hears an embedded page lose focus; the desktop window does.
  assert.equal(windowInFront({ ...front, focusInFrame: true }), false);
  assert.equal(windowInFront({ ...front, focusInFrame: true, nativeFocused: true }), true);
});

function harness() {
  const log: string[] = [];
  const state = { inFront: true, signal: () => {}, ended: () => {} };
  const stop = holdTabWatch({
    inFront: () => state.inFront,
    open: (ended) => { log.push("open"); state.ended = ended; return () => { log.push("close"); }; },
    onSignal: (check) => { state.signal = check; return () => { state.signal = () => {}; }; },
  });
  return { log, state, stop };
}

test("the watch follows the window and is held once", () => {
  const { log, state, stop } = harness();
  state.signal();
  assert.deepEqual(log, ["open"]);
  state.inFront = false;
  state.signal();
  state.signal();
  assert.deepEqual(log, ["open", "close"]);
  state.inFront = true;
  state.signal();
  stop();
  assert.deepEqual(log, ["open", "close", "open", "close"]);
});

test("a lost connection is opened again on the next signal, and a late end never drops the new one", () => {
  const { log, state } = harness();
  const firstEnded = state.ended;
  firstEnded();
  state.signal();
  assert.deepEqual(log, ["open", "open"]);
  firstEnded();
  state.signal();
  assert.deepEqual(log, ["open", "open"]);
});
