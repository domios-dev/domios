import assert from "node:assert/strict";
import test from "node:test";
import {
  activeToolIconColor,
  canvasToolTooltips,
  marqueeHitIds,
  nextRovingIndex,
  popOwnerUndo,
  pushOwnerUndo,
  selectionLiveMessage,
  selectionUnionBox,
} from "./canvasToolsModel";
import type { PlacedCanvasItem } from "./canvasBlockModel";

const sampleItems: PlacedCanvasItem[] = [
  { item: { id: "a", kind: "note", markdown: "A" }, index: 0, x: 0, y: 0, w: 100, h: 80 },
  { item: { id: "b", kind: "note", markdown: "B" }, index: 1, x: 150, y: 20, w: 120, h: 90 },
  { item: { id: "c", kind: "note", markdown: "C" }, index: 2, x: 400, y: 300, w: 100, h: 100 },
];

test("tooltips format Windows/Linux vs macOS modifier glyphs", () => {
  const win = canvasToolTooltips(false);
  assert.equal(win.select, "Select · V");
  assert.equal(win.hand, "Hand · H, or hold Space");
  assert.equal(win.note, "Add note · N");
  assert.equal(win.zoomOut, "Zoom out · Ctrl+−");
  assert.equal(win.zoomReset, "Reset to 100% · Shift+0");
  assert.equal(win.zoomIn, "Zoom in · Ctrl+=");
  assert.equal(win.fit, "Fit all · Shift+1");

  const mac = canvasToolTooltips(true);
  assert.equal(mac.zoomOut, "Zoom out · ⌘−");
  assert.equal(mac.zoomReset, "Reset to 100% · ⇧0");
  assert.equal(mac.zoomIn, "Zoom in · ⌘=");
  assert.equal(mac.fit, "Fit all · ⇧1");
});

test("activeToolIconColor keeps accent when contrast >= 3:1 and falls back to fg on low-contrast light emerald", () => {
  assert.equal(activeToolIconColor({ bg: "#0d1117", accent: "#58a6ff" }), "var(--ct-accent)");
  assert.equal(activeToolIconColor({ bg: "#f6f8fa", accent: "#0966d3" }), "var(--ct-accent)");
  assert.equal(activeToolIconColor({ bg: "#0f1a16", accent: "#62c3a2" }), "var(--ct-accent)");
  // Light emerald where bright emerald accent drops under 3:1 contrast against its 16% tint.
  assert.equal(activeToolIconColor({ bg: "#f2fbf6", accent: "#34d399" }), "var(--ct-fg)");
});

test("marqueeHitIds selects every item touched by the marquee box regardless of drag direction", () => {
  assert.deepEqual(marqueeHitIds(sampleItems, { x: 90, y: 10, width: 70, height: 40 }), ["a", "b"]);
  assert.deepEqual(marqueeHitIds(sampleItems, { x: 160, y: 50, width: -70, height: -40 }), ["a", "b"]);
  assert.deepEqual(marqueeHitIds(sampleItems, { x: 300, y: 0, width: 40, height: 40 }), []);
});

test("selectionUnionBox and selectionLiveMessage compute group bounds and aria-live announcements", () => {
  assert.deepEqual(selectionUnionBox(sampleItems, new Set(["a", "b"])), { x: 0, y: 0, width: 270, height: 110 });
  assert.equal(selectionUnionBox(sampleItems, new Set()), null);
  assert.equal(selectionLiveMessage(0), "");
  assert.equal(selectionLiveMessage(1), "1 item selected");
  assert.equal(selectionLiveMessage(3), "3 items selected");
});

test("owner move/resize undo stack restores one batch per step and skips items deleted by agents", () => {
  let stack = pushOwnerUndo([], {
    edits: [
      { kind: "frame", id: "a", frame: { x: 0, y: 0 } },
      { kind: "frame", id: "b", frame: { x: 150, y: 20 } },
    ],
  });
  stack = pushOwnerUndo(stack, {
    edits: [{ kind: "frame", id: "deleted-by-agent", frame: { w: 200, h: 120 } }],
  });

  const popped = popOwnerUndo(stack, new Set(["a", "b", "c"]));
  assert.equal(popped.edits.length, 2);
  assert.equal(popped.edits[0].id, "a");
  assert.equal(popped.edits[1].id, "b");
  assert.equal(popped.nextStack.length, 0);
});

test("nextRovingIndex wraps ArrowLeft/ArrowRight and jumps Home/End", () => {
  assert.equal(nextRovingIndex(0, "ArrowRight", 5), 1);
  assert.equal(nextRovingIndex(4, "ArrowRight", 5), 0);
  assert.equal(nextRovingIndex(0, "ArrowLeft", 5), 4);
  assert.equal(nextRovingIndex(2, "Home", 5), 0);
  assert.equal(nextRovingIndex(2, "End", 5), 4);
  assert.equal(nextRovingIndex(2, "Tab", 5), null);
});
