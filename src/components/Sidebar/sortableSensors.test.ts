import assert from "node:assert/strict";
import { test } from "node:test";
import { KeyboardSensor, MouseSensor } from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { POINTER_DRAG_ACTIVATION_DISTANCE, sortableSensorConfiguration } from "./sortableSensors";
import { RowTouchSensor } from "./rowTouchSensor";

test("touch drag requires a held press within movement tolerance", () => {
  const configuration = sortableSensorConfiguration("touch");
  assert.equal(configuration.sensor, RowTouchSensor);
  assert.deepEqual(configuration.options.activationConstraint, { delay: 400, tolerance: 8 });
});

test("mouse and trackpad drag use the pointer activation distance", () => {
  const configuration = sortableSensorConfiguration("mouse");
  assert.equal(configuration.sensor, MouseSensor);
  assert.deepEqual(configuration.options.activationConstraint, { distance: POINTER_DRAG_ACTIVATION_DISTANCE });
});

test("keyboard reordering remains available for either pointer type", () => {
  for (const pointerType of ["mouse", "touch"] as const) {
    const configuration = sortableSensorConfiguration(pointerType);
    assert.equal(configuration.keyboard.sensor, KeyboardSensor);
    assert.equal(configuration.keyboard.options.coordinateGetter, sortableKeyboardCoordinates);
  }
});
