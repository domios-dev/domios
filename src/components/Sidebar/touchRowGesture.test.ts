import assert from "node:assert/strict";
import { test } from "node:test";
import { pressTouchRow, stepTouchRow, type TouchRowEvent, type TouchRowGesture } from "./touchRowGesture";

const press = (over: Partial<TouchRowGesture> = {}) => pressTouchRow({
  origin: { x: 20, y: 100 }, pressedAt: 1000, holdMs: 400, tolerance: 8, hasMenu: true, canDrag: true, ...over,
});
const move = (y: number, at: number): TouchRowEvent => ({ type: "move", point: { x: 20, y }, at });

function run(events: TouchRowEvent[], state = press()) {
  const effects: string[] = [];
  for (const event of events) {
    const step = stepTouchRow(state, event);
    state = step.state;
    effects.push(...step.effects);
  }
  return { phase: state.phase, effects };
}

test("a tap ends without a menu, a drag or a swallowed click", () => {
  assert.deepEqual(run([{ type: "lift" }]), { phase: "released", effects: ["abort"] });
});

test("moving before the hold releases the touch to the browser's scroll", () => {
  assert.deepEqual(run([move(104, 1100), move(130, 1200), { type: "held" }]), { phase: "released", effects: ["abort"] });
});

test("a still hold opens the menu and its lift is not a tap", () => {
  assert.deepEqual(run([{ type: "held" }, move(105, 1500), { type: "lift" }]), {
    phase: "released", effects: ["openMenu", "claimMove", "swallowTap", "abort"],
  });
});

test("moving past the threshold after the hold closes the menu and drags", () => {
  assert.deepEqual(run([{ type: "held" }, move(130, 1600), move(150, 1700), { type: "lift" }]), {
    phase: "released",
    effects: ["openMenu", "claimMove", "closeMenu", "startDrag", "moveDrag", "claimMove", "moveDrag", "swallowTap", "endDrag"],
  });
});

test("a move that outruns the hold callback is judged by the clock", () => {
  assert.deepEqual(run([move(130, 1400)]).effects, ["openMenu", "claimMove", "closeMenu", "startDrag", "moveDrag"]);
});

test("a row without a menu drags on the hold, and a pinned row keeps its menu while the finger moves", () => {
  assert.deepEqual(run([{ type: "held" }], press({ hasMenu: false })), { phase: "dragging", effects: ["startDrag"] });
  assert.deepEqual(run([{ type: "held" }, move(150, 1600)], press({ canDrag: false })), {
    phase: "menu", effects: ["openMenu", "claimMove"],
  });
});

test("cancelling a drag cancels it", () => {
  assert.equal(run([{ type: "held" }, move(130, 1600), { type: "cancel" }]).effects.slice(-1)[0], "cancelDrag");
});
