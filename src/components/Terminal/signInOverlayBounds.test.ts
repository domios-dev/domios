import assert from "node:assert/strict";
import test from "node:test";
import { signInOverlayBounds } from "./signInOverlayBounds";

test("the overlay takes the actual composer edges, including dock insets", () => {
  assert.deepEqual(signInOverlayBounds(
    { left: 100, right: 1000, bottom: 800 },
    { left: 120, right: 980, bottom: 790 },
    { top: 0, height: 1000 },
  ), { left: 20, right: 20, bottom: 10, height: 778 });
});

test("phone and split-pane caps use the visible area above the unchanged card bottom", () => {
  const phone = { left: 12, right: 378, bottom: 588 };
  assert.deepEqual(signInOverlayBounds(phone, phone, { top: 0, height: 600 }),
    { left: 0, right: 0, bottom: 0, height: 576 });
  assert.equal(signInOverlayBounds(phone, phone, { top: 300, height: 300 }).height, 276);
  assert.deepEqual(signInOverlayBounds(
    { ...phone, bottom: 250 }, { ...phone, bottom: 238 }, { top: 0, height: 250 },
  ), { left: 0, right: 0, bottom: 12, height: 226 });
  assert.equal(signInOverlayBounds(phone, phone, { top: 600, height: 250 }).height, 0);
});
