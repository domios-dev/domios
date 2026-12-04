import { TouchSensor, type PointerActivationConstraint, type SensorInstance, type SensorProps } from "@dnd-kit/core";
import { closeDropdownMenus } from "../shared/dropdownBus";
import { pressTouchRow, stepTouchRow, type TouchPoint, type TouchRowEvent } from "./touchRowGesture";

export interface RowTouchOptions {
  delay: number;
  tolerance: number;
}

export const ROW_TOUCH_HOLD: RowTouchOptions = { delay: 400, tolerance: 8 };

export interface RowTouchSensorOptions {
  activationConstraint?: PointerActivationConstraint;
}

function holdOptions(constraint: PointerActivationConstraint | undefined): RowTouchOptions {
  return constraint && "delay" in constraint && typeof constraint.tolerance === "number"
    ? { delay: constraint.delay, tolerance: constraint.tolerance }
    : ROW_TOUCH_HOLD;
}

export interface RowDragPorts {
  start(origin: TouchPoint): void;
  move(point: TouchPoint): void;
  end(): void;
  cancel(): void;
  abort(): void;
}

function touchPoint(event: TouchEvent): TouchPoint | null {
  const touch = event.touches[0] ?? event.changedTouches[0];
  return touch ? { x: touch.clientX, y: touch.clientY } : null;
}

/** Drives one touch on a sidebar row: hold opens its tab menu, moving after the hold drags instead. */
export function trackRowTouch(
  press: TouchEvent,
  options: RowTouchOptions,
  drag: RowDragPorts | null,
  now: () => number = Date.now,
): void {
  const target = press.target;
  const origin = touchPoint(press);
  if (!(target instanceof Element) || !origin) return;
  const tabRow = target.closest<HTMLElement>('[data-testid="tab-item"]');
  let gesture = pressTouchRow({
    origin,
    pressedAt: now(),
    holdMs: options.delay,
    tolerance: options.tolerance,
    hasMenu: tabRow !== null,
    canDrag: drag !== null,
  });
  let ownContextMenu: Event | null = null;

  const openMenu = () => {
    if (!tabRow) return;
    const rect = tabRow.getBoundingClientRect();
    ownContextMenu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rect.left + 16, clientY: rect.bottom });
    document.getSelection()?.removeAllRanges();
    tabRow.dispatchEvent(ownContextMenu);
  };

  const dispatch = (event: TouchRowEvent, native?: Event, point?: TouchPoint) => {
    const step = stepTouchRow(gesture, event);
    gesture = step.state;
    if (gesture.phase !== "pressed") clearTimeout(hold);
    if (gesture.phase === "released") detach();
    for (const effect of step.effects) {
      if (effect === "openMenu") openMenu();
      else if (effect === "closeMenu") closeDropdownMenus();
      else if (effect === "startDrag") drag?.start(origin);
      else if (effect === "moveDrag") { if (point) drag?.move(point); }
      else if (effect === "endDrag") drag?.end();
      else if (effect === "cancelDrag") drag?.cancel();
      else if (effect === "abort") { drag?.abort(); drag?.end(); }
      else if (native?.cancelable) native.preventDefault();
    }
  };

  const onMove = (event: Event) => {
    const point = touchPoint(event as TouchEvent);
    if (point) dispatch({ type: "move", point, at: now() }, event, point);
  };
  const onLift = (event: Event) => dispatch({ type: "lift" }, event);
  const onCancel = () => dispatch({ type: "cancel" });
  const onKey = (event: KeyboardEvent) => { if (event.code === "Escape") onCancel(); };
  // The platform's own long-press menu would race ours and open at the finger.
  const onContextMenu = (event: Event) => {
    if (event === ownContextMenu) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const preventNativeDrag = (event: Event) => event.preventDefault();

  target.addEventListener("touchmove", onMove, { passive: false });
  target.addEventListener("touchend", onLift);
  target.addEventListener("touchcancel", onCancel);
  window.addEventListener("resize", onCancel);
  window.addEventListener("visibilitychange", onCancel);
  window.addEventListener("dragstart", preventNativeDrag);
  window.addEventListener("contextmenu", onContextMenu, true);
  document.addEventListener("keydown", onKey);
  const hold = setTimeout(() => dispatch({ type: "held" }), options.delay);

  function detach() {
    target!.removeEventListener("touchmove", onMove);
    target!.removeEventListener("touchend", onLift);
    target!.removeEventListener("touchcancel", onCancel);
    window.removeEventListener("resize", onCancel);
    window.removeEventListener("visibilitychange", onCancel);
    window.removeEventListener("dragstart", preventNativeDrag);
    window.removeEventListener("contextmenu", onContextMenu, true);
    document.removeEventListener("keydown", onKey);
  }
}

/** dnd-kit's touch sensor starts dragging the moment the hold elapses; this one waits for the finger to move. */
export class RowTouchSensor implements SensorInstance {
  static activators = TouchSensor.activators;
  static setup = TouchSensor.setup;
  autoScrollEnabled = true;

  constructor(props: SensorProps<RowTouchSensorOptions>) {
    trackRowTouch(props.event as TouchEvent, holdOptions(props.options.activationConstraint), {
      start: origin => props.onStart(origin),
      move: point => props.onMove(point),
      end: () => props.onEnd(),
      cancel: () => props.onCancel(),
      abort: () => props.onAbort(props.active),
    });
  }
}
