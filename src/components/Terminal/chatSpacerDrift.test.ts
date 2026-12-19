import assert from "node:assert/strict";
import { test } from "node:test";
import { chatScrollBookmark, chatScrollRestoreTarget } from "./chatScrollMemory";
import { chatAnchorShift, chatRenderTopSpacer, chatShiftAnchorAt, chatShiftAnchorsForViewport, chatSpacerAfterLayout, chatSpacerDriftAfterShift, chatSpacerDriftForViewport, chatSpacerFold, chatSpacerHeight,
  matchChatShiftAnchor, shouldAbsorbChatShift, chatSpacerTranslation, unrecordedRowsAbove } from "./chatSpacerDrift";

test("a row above the anchor that grew before its resize notification landed is still owed its shift", () => {
  // A command card above the view grew 420px while the finger moved and new rows arrived below; its notification was
  // deferred a frame, and it now reaches into the view itself. Every row up to the previous anchor is checked.
  const rows = [{ id: "a", top: 0 }, { id: "card", top: 100 }, { id: "anchor", top: 840 }, { id: "below", top: 1200 }];
  const measured = [100, 740, 360, 200];
  const recorded = new Map([["a", 100], ["card", 320], ["anchor", 360], ["below", 140]]);
  assert.deepEqual(unrecordedRowsAbove(rows, measured, 2, recorded), [1], "the card's growth is pending, the row below the view is not");
  assert.deepEqual(unrecordedRowsAbove(rows, measured, 1, recorded), [], "only rows above the given anchor count");
  assert.deepEqual(unrecordedRowsAbove(rows, [100, 320, 360, 200], 2, recorded), [], "recorded heights owe nothing");
  assert.deepEqual(unrecordedRowsAbove(rows, measured, 2, new Map()), [], "a row never measured is placed by its first measurement, not here");
});

test("absorbs a detached owned scroll on every engine", () => {
  assert.equal(shouldAbsorbChatShift({ pinned: false, userScrolling: true }), true);
  assert.equal(shouldAbsorbChatShift({ pinned: true, userScrolling: true }), false);
  assert.equal(shouldAbsorbChatShift({ pinned: false, userScrolling: false }), false);
});

test("activation with stick-to-bottom ignores the drift hold", () => {
  const bookmark = chatScrollBookmark({ mode: "pinned", scrollTop: 0 });
  const pinned = bookmark.mode === "pinned";
  assert.equal(shouldAbsorbChatShift({ pinned, userScrolling: true }), false);
  const restored = chatScrollRestoreTarget(bookmark, 0, 24000 - 800);
  assert.deepEqual(restored, { mode: "pinned", top: 23200 });
  assert.equal(24000 - restored.top - 800, 0);
});

test("drift cancels a shift above the anchor so the anchor keeps its content offset", () => {
  const drift = chatSpacerDriftAfterShift(0, 1000, 240);
  assert.equal(drift, -240);
  assert.equal(chatSpacerHeight(1000, drift) + 240, 1000);
});

test("drift grows the spacer when mounted rows are shorter than their estimate", () => {
  assert.equal(chatSpacerDriftAfterShift(-40, 1000, -300), 260);
});

test("drift beyond the spacer is carried as a row translation", () => {
  assert.equal(chatSpacerDriftAfterShift(-100, 300, 500), -600);
  assert.equal(chatSpacerHeight(300, -600), 0);
  assert.equal(chatSpacerTranslation(300, -600), -300);
});

test("drift is kept when nothing moved or the shift is unknown", () => {
  assert.equal(chatSpacerDriftAfterShift(30, 1000, 0), 30);
  assert.equal(chatSpacerDriftAfterShift(30, 1000, Number.NaN), 30);
});

test("fold returns the scroll delta that offsets removing the drift", () => {
  assert.deepEqual(chatSpacerFold(1000, -240), { drift: 0, scrollBy: 240 });
  assert.deepEqual(chatSpacerFold(1000, 300), { drift: 0, scrollBy: -300 });
});

test("fold includes the translated remainder beyond an exhausted spacer", () => {
  assert.deepEqual(chatSpacerFold(100, -400), { drift: 0, scrollBy: 400 });
});

test("ordinary drift needs no row translation", () => {
  assert.equal(chatSpacerTranslation(18000, -16888), 0);
  assert.equal(chatSpacerTranslation(0, 300), 0);
});

test("a layout pass absorbs an owned shift while the spacer has room", () => {
  assert.deepEqual(chatSpacerAfterLayout({ base: 20000, drift: 0, shift: 300, absorb: true, viewportHeight: 800, scrollTop: 30000 }), { drift: -300, scrollBy: 0 });
});

test("a layout pass leaves a shift it does not own to the idle writer", () => {
  assert.deepEqual(chatSpacerAfterLayout({ base: 20000, drift: -100, shift: 300, absorb: false, viewportHeight: 800, scrollTop: 30000 }), { drift: -100, scrollBy: 0 });
});

test("a shift larger than the spacer stays held until the gesture ends", () => {
  // Spacer holds 2822px; a fling mounts rows 3600px taller than estimated.
  const base = 18960;
  const drift = 2822 - base;
  const next = chatSpacerAfterLayout({ base, drift, shift: 3600, absorb: true, viewportHeight: 844, scrollTop: 3000 });
  assert.equal(next.drift, drift - 3600);
  // Content above the anchor grows by the shift plus the restored spacer; the scroll follows it exactly.
  assert.equal(next.scrollBy, 0);
  assert.equal(chatSpacerFold(base, next.drift).scrollBy, 3600 + base - 2822);
});

test("an idle layout pass preserves drift until the gesture-end fold owns the write", () => {
  assert.deepEqual(chatSpacerAfterLayout({ base: 0, drift: 400, shift: 0, absorb: false, viewportHeight: 800, scrollTop: 900 }), { drift: 400, scrollBy: 0 });
});

test("range start 0 never leaves positive spacer drift inside the visible top", () => {
  // At scrollTop 0 (or within the top sentinel prefix), the top spacer above row 0 is exactly 0.
  assert.equal(chatSpacerDriftForViewport({ base: 0, drift: 3530, scrollTop: 0, prefix: 83 }), 0);
  assert.equal(chatSpacerHeight(0, chatSpacerDriftForViewport({ base: 0, drift: 3530, scrollTop: 0, prefix: 83 })), 0);
  assert.equal(chatSpacerDriftForViewport({ base: 0, drift: 348, scrollTop: 83, prefix: 83 }), 0);

  // Above prefix, positive drift drains with scrollTop so row 0 stays flush at the visible top without blank frames.
  assert.equal(chatSpacerDriftForViewport({ base: 0, drift: 3530, scrollTop: 500, prefix: 83 }), 417);
  assert.deepEqual(chatSpacerAfterLayout({ base: 0, drift: 0, shift: -286, absorb: true, viewportHeight: 844, scrollTop: 117 }),
    { drift: 117, scrollBy: 0 });
  assert.deepEqual(chatSpacerAfterLayout({ base: 0, drift: 169, shift: 0, absorb: true, viewportHeight: 844, scrollTop: 0 }),
    { drift: 0, scrollBy: 0 });

  // Off-screen positive drift above scrollTop, negative drift, and mid-list base > 0 stay intact (no mid-scroll jump).
  assert.deepEqual(chatSpacerAfterLayout({ base: 0, drift: 169, shift: 0, absorb: true, viewportHeight: 844, scrollTop: 400 }),
    { drift: 169, scrollBy: 0 });
  assert.equal(chatSpacerDriftForViewport({ base: 0, drift: -500, scrollTop: 0, prefix: 83 }), -500);
  assert.equal(chatSpacerDriftForViewport({ base: 1200, drift: 3530, scrollTop: 0, prefix: 83 }), 3530);
});

test("the shift anchor is the first row reaching into the viewport", () => {
  const rows = [{ id: "a", top: 0 }, { id: "b", top: 100 }, { id: "c", top: 400 }];
  const heights = [100, 300, 50];
  assert.equal(chatShiftAnchorAt(rows, heights, 0)?.id, "a");
  assert.equal(chatShiftAnchorAt(rows, heights, 100)?.id, "b");
  assert.equal(chatShiftAnchorAt(rows, heights, 399)?.id, "b");
  assert.equal(chatShiftAnchorAt(rows, heights, 9000)?.id, "c");
  assert.equal(chatShiftAnchorAt([], [], 0), null);
});

test("anchor shift measures how far content above moved the anchor", () => {
  assert.equal(chatAnchorShift({ id: "a", top: 500 }, { id: "a", top: 620 }), 120);
  assert.equal(chatAnchorShift(null, { id: "a", top: 620 }), 0);
  assert.equal(chatAnchorShift({ id: "a", top: 500 }, null), 0);
});

test("a day separator leaving the anchor row for a prepended page is absorbed as a shift of its body", () => {
  const before = { id: "a", top: 500, contentTop: 528 };
  const afterPrepend = { id: "a", top: 900, contentTop: 900 };
  assert.equal(chatAnchorShift(before, afterPrepend), 372);
});

test("uses a surviving visible row to absorb a collapse above it even when row heights did not change", () => {
  const before = [{ id: "folded", top: 1540 }, { id: "survives", top: 1660, contentTop: 1680 }];
  const after = [{ id: "survives", top: 1004, contentTop: 1024 }];
  const matched = matchChatShiftAnchor(before, after);
  assert.deepEqual(matched, { index: 0, shift: -656 });
  const base = 800;
  const next = chatSpacerAfterLayout({ base, drift: 0, shift: matched!.shift, absorb: true,
    viewportHeight: 600, scrollTop: 1555, currentOffset: base });
  assert.equal(next.scrollBy, 0);
  assert.equal(after[0].contentTop + next.drift - 1555, before[1].contentTop! - 1600 + 45);
});

test("anchors below a partial leading row whose top stays put while it shrinks", () => {
  const leading = { id: "leading", top: 100 };
  const visible = { id: "visible", top: 520 };
  const before = [leading, visible];
  const anchors = chatShiftAnchorsForViewport(before, [420, 100], 460, 300);
  assert.deepEqual(anchors, [visible, leading]);
  const matched = matchChatShiftAnchor(anchors, [leading, { ...visible, top: 480 }]);
  assert.deepEqual(matched, { index: 1, shift: -40 });
  const { drift } = chatSpacerAfterLayout({ base: 100, drift: 0, shift: matched!.shift,
    absorb: true, viewportHeight: 300, scrollTop: 460 });
  assert.equal(480 + drift - 460, visible.top - 460);
});

test("keeps the intersecting row as the anchor when it fills the whole viewport", () => {
  const tall = { id: "tall", top: 100 };
  const below = { id: "below", top: 900 };
  assert.deepEqual(chatShiftAnchorsForViewport([tall, below], [800, 100], 460, 300), [tall]);
});

test("mounting above during a user scroll holds the previous top spacer until layout measures the new rows", () => {
  // Base drops by 1200px while mounting unmeasured rows above; holding previousSpacer prevents a transient scrollHeight shrink.
  assert.equal(chatRenderTopSpacer({ base: 0, drift: 0, previousSpacer: 1200, userScrolling: true, pinned: false, mountingAbove: true }), 1200);
  // Outside an owned scroll, when pinned, or when unmounting above, the spacer follows base + drift directly.
  assert.equal(chatRenderTopSpacer({ base: 0, drift: 0, previousSpacer: 1200, userScrolling: false, pinned: false, mountingAbove: true }), 0);
  assert.equal(chatRenderTopSpacer({ base: 0, drift: 0, previousSpacer: 1200, userScrolling: true, pinned: true, mountingAbove: true }), 0);
  assert.equal(chatRenderTopSpacer({ base: 1600, drift: 0, previousSpacer: 1200, userScrolling: true, pinned: false, mountingAbove: false }), 1600);
});

test("chatSpacerAfterLayout computes exact drift from a held currentOffset without intermediate shrink", () => {
  // Previous spacer was held at 1200px while base dropped from 1200 to 0 and newly mounted rows added 400px (+400 shift).
  // Exact compensating drift is 1200 - 400 - 0 = +800px (spacer shrinks directly from 1200 to 800, total height stays 1200).
  assert.deepEqual(
    chatSpacerAfterLayout({ base: 0, drift: 0, shift: 400, absorb: true, viewportHeight: 600, scrollTop: 1500, currentOffset: 1200 }),
    { drift: 800, scrollBy: 0 },
  );
  // Same when newly mounted rows are taller than estimated (2400px added, base dropped from 1200 to 0 -> drift = -1200).
  assert.deepEqual(
    chatSpacerAfterLayout({ base: 0, drift: 0, shift: 2400, absorb: true, viewportHeight: 600, scrollTop: 1500, currentOffset: 1200 }),
    { drift: -1200, scrollBy: 0 },
  );
});
