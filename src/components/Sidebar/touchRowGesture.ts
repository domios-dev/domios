export interface TouchPoint {
  x: number;
  y: number;
}

export interface TouchRowGesture {
  phase: "pressed" | "menu" | "dragging" | "released";
  origin: TouchPoint;
  pressedAt: number;
  holdMs: number;
  tolerance: number;
  hasMenu: boolean;
  canDrag: boolean;
}

export type TouchRowEvent =
  | { type: "held" }
  | { type: "move"; point: TouchPoint; at: number }
  | { type: "lift" }
  | { type: "cancel" };

export type TouchRowEffect =
  | "openMenu"
  | "closeMenu"
  | "startDrag"
  | "moveDrag"
  | "endDrag"
  | "cancelDrag"
  /** The browser must not scroll under this move. */
  | "claimMove"
  /** The lift must not become a click on the row. */
  | "swallowTap"
  /** The gesture ends without ever having dragged. */
  | "abort";

export interface TouchRowStep {
  state: TouchRowGesture;
  effects: TouchRowEffect[];
}

export function pressTouchRow(press: Omit<TouchRowGesture, "phase">): TouchRowGesture {
  return { ...press, phase: "pressed" };
}

export function stepTouchRow(state: TouchRowGesture, event: TouchRowEvent): TouchRowStep {
  if (state.phase === "pressed") return stepPressed(state, event);
  if (state.phase === "menu") return stepMenu(state, event);
  if (state.phase === "dragging") return stepDragging(state, event);
  return { state, effects: [] };
}

function to(state: TouchRowGesture, phase: TouchRowGesture["phase"], ...effects: TouchRowEffect[]): TouchRowStep {
  return { state: phase === state.phase ? state : { ...state, phase }, effects };
}

function movedAway(state: TouchRowGesture, point: TouchPoint): boolean {
  return Math.hypot(point.x - state.origin.x, point.y - state.origin.y) > state.tolerance;
}

function stepPressed(state: TouchRowGesture, event: TouchRowEvent): TouchRowStep {
  if (event.type === "held") {
    if (state.hasMenu) return to(state, "menu", "openMenu");
    return state.canDrag ? to(state, "dragging", "startDrag") : to(state, "released", "abort");
  }
  if (event.type !== "move") return to(state, "released", "abort");
  // A busy main thread can deliver the move before the hold callback; the clock decides which came first.
  if (event.at - state.pressedAt >= state.holdMs) {
    const held = stepPressed(state, { type: "held" });
    const moved = stepTouchRow(held.state, event);
    return { state: moved.state, effects: [...held.effects, ...moved.effects] };
  }
  return movedAway(state, event.point) ? to(state, "released", "abort") : to(state, "pressed");
}

function stepMenu(state: TouchRowGesture, event: TouchRowEvent): TouchRowStep {
  if (event.type === "move") {
    return state.canDrag && movedAway(state, event.point)
      ? to(state, "dragging", "claimMove", "closeMenu", "startDrag", "moveDrag")
      : to(state, "menu", "claimMove");
  }
  if (event.type === "lift") return to(state, "released", "swallowTap", "abort");
  return event.type === "cancel" ? to(state, "released", "abort") : to(state, "menu");
}

function stepDragging(state: TouchRowGesture, event: TouchRowEvent): TouchRowStep {
  if (event.type === "move") return to(state, "dragging", "claimMove", "moveDrag");
  if (event.type === "lift") return to(state, "released", "swallowTap", "endDrag");
  return event.type === "cancel" ? to(state, "released", "cancelDrag") : to(state, "dragging");
}
