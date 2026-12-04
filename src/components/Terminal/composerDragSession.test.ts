import assert from "node:assert/strict";
import test from "node:test";
import { dragSessionActive, type DragSignal } from "./composerDragSession";

const run = (...signals: DragSignal[]) => signals.reduce(dragSessionActive, false);
const enter: DragSignal = { type: "over", files: true, inside: true };

test("every way a drag can end clears the session without a matching dragleave", () => {
  for (const type of ["drop", "dragend", "interrupted", "idle"] as const) assert.equal(run(enter, enter, { type }), false);
  assert.equal(run(enter, { type: "over", files: false, inside: false }), false);
  assert.equal(run(enter, { type: "leave", leftSurface: true }), false);
});

test("moving within the surface keeps the session; a drag without files never starts one", () => {
  assert.equal(run(enter, { type: "leave", leftSurface: false }, { type: "over", files: false, inside: true }), true);
  assert.equal(run({ type: "over", files: false, inside: true }), false);
});
