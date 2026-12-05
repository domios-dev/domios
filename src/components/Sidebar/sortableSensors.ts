import { KeyboardSensor, MouseSensor } from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { ROW_TOUCH_HOLD, RowTouchSensor } from "./rowTouchSensor";

// A trackpad press drifts several pixels; once a drag starts, dnd-kit swallows the click.
export { POINTER_DRAG_ACTIVATION_DISTANCE } from "./sidebarReorderModel";
import { POINTER_DRAG_ACTIVATION_DISTANCE } from "./sidebarReorderModel";

export function sortableSensorConfiguration(pointerType: "mouse" | "touch") {
  return {
    sensor: pointerType === "touch" ? RowTouchSensor : MouseSensor,
    options: {
      activationConstraint: pointerType === "touch"
        ? ROW_TOUCH_HOLD
        : { distance: POINTER_DRAG_ACTIVATION_DISTANCE },
    },
    keyboard: {
      sensor: KeyboardSensor,
      options: { coordinateGetter: sortableKeyboardCoordinates },
    },
  };
}
