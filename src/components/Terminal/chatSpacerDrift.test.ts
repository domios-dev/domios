import assert from "node:assert/strict";
import { test } from "node:test";
import { chatScrollBookmark, chatScrollRestoreTarget } from "./chatScrollMemory";
import { chatAnchorShift, chatShiftAnchorAt, chatShiftAnchorsForViewport, chatSpacerAfterLayout, chatSpacerDriftAfterShift, chatSpacerFold, chatSpacerHeight,
  chatStableShiftAnchorAt, checkChatFoldProgress, matchChatShiftAnchor, shouldAbsorbChatShift, chatSpacerTranslation } from "./chatSpacerDrift";

test("frame 4494 holds long-666 through a 701px spacer drop and 49px native upward motion", () => {
  const beforeScrollTop = 1273;
  const nativeScrollTop = 1224;
  const before = { id: "long-666", top: 745 + beforeScrollTop };
  const after = { id: "long-666", top: 93 + nativeScrollTop };
  for (const userScrolling of [true, false]) {
    const absorb = shouldAbsorbChatShift({ pinned: false });
    const next = chatSpacerAfterLayout({ base: 1170, drift: 0, shift: chatAnchorShift(before, after),
      absorb, currentOffset: 1170, foldAt: userScrolling ? undefined : nativeScrollTop });
    const offset = chatSpacerHeight(1170, next.drift) + chatSpacerTranslation(1170, next.drift);
    assert.equal(after.top + offset - 1170 - (nativeScrollTop + next.scrollBy), 794);
  }
});

test("frame 4494 keeps the committed spacer when only the virtual estimate drops", () => {
  const next = chatSpacerAfterLayout({
    base: 1170, drift: 0, shift: 0, absorb: true,
    currentOffset: 1871, foldAt: 1224, gestureOwned: true,
  });
  assert.equal(chatSpacerHeight(1170, next.drift), 1871);
  assert.equal(next.scrollBy, 0);
});

test("an owned gesture at the first page exchanges reachable spacer for the same scroll distance", () => {
  const next = chatSpacerAfterLayout({
    base: 0, drift: 400, shift: 0, absorb: true,
    currentOffset: 400, foldAt: 420, gestureOwned: true,
  });
  assert.equal(400 - 420, chatSpacerHeight(0, next.drift) - (420 + next.scrollBy));
  assert.equal(chatSpacerHeight(0, next.drift), 0);
  assert.equal(420 + next.scrollBy, 20);
});

test("an upward flick can reach the first row after a partial fold", () => {
  const partial = chatSpacerAfterLayout({
    base: 0, drift: 464, shift: 0, absorb: false, foldAt: 370, gestureOwned: true, upward: true,
  });
  assert.deepEqual(partial, { drift: 95, scrollBy: -369 });
  assert.deepEqual(chatSpacerAfterLayout({
    base: 0, drift: partial.drift, shift: 0, absorb: false, foldAt: 0, gestureOwned: true, upward: true,
  }), { drift: 0, scrollBy: 0 });
});

test("only a pinned layout bypasses anchor compensation", () => {
  assert.equal(shouldAbsorbChatShift({ pinned: false }), true);
  assert.equal(shouldAbsorbChatShift({ pinned: true }), false);
});

test("activation with stick-to-bottom ignores the drift hold", () => {
  const bookmark = chatScrollBookmark({ mode: "pinned", scrollTop: 0 });
  const pinned = bookmark.mode === "pinned";
  assert.equal(shouldAbsorbChatShift({ pinned }), false);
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
  assert.deepEqual(chatSpacerAfterLayout({ base: 20000, drift: 0, shift: 300, absorb: true }), { drift: -300, scrollBy: 0 });
});

test("a layout pass keeps drift when it has no shared anchor", () => {
  assert.deepEqual(chatSpacerAfterLayout({ base: 20000, drift: -100, shift: 300, absorb: false }), { drift: -100, scrollBy: 0 });
});

test("a shift larger than the spacer stays held until the gesture ends", () => {
  // Spacer holds 2822px; a fling mounts rows 3600px taller than estimated.
  const base = 18960;
  const drift = 2822 - base;
  const next = chatSpacerAfterLayout({ base, drift, shift: 3600, absorb: true });
  assert.equal(next.drift, drift - 3600);
  // Content above the anchor grows by the shift plus the restored spacer; the scroll follows it exactly.
  assert.equal(next.scrollBy, 0);
  assert.equal(chatSpacerFold(base, next.drift).scrollBy, 3600 + base - 2822);
});

test("folding only exchanges drift for scroll distance available above the viewport", () => {
  assert.deepEqual(chatSpacerAfterLayout({ base: 0, drift: 400, shift: 0, absorb: false, foldAt: 350 }),
    { drift: 50, scrollBy: -350 });
});

test("layout absorbs the whole collapse before any motion can spend drift", () => {
  assert.deepEqual(chatSpacerAfterLayout({ base: 0, drift: 0, shift: -286, absorb: true }), { drift: 286, scrollBy: 0 });
  assert.deepEqual(chatSpacerFold(0, 286, 117), { drift: 169, scrollBy: -117 });
  assert.deepEqual(chatSpacerFold(0, 169, 0), { drift: 169, scrollBy: 0 });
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
    currentOffset: base });
  assert.equal(next.scrollBy, 0);
  assert.equal(after[0].contentTop + next.drift - 1555, before[1].contentTop! - 1600 + 45);
});

test("anchors below a partial leading row whose top stays put while it shrinks", () => {
  const leading = { id: "leading", top: 100, height: 420 };
  const visible = { id: "visible", top: 520 };
  const before = [leading, visible];
  const anchors = chatShiftAnchorsForViewport(before, [420, 100], 460, 300);
  assert.deepEqual(anchors, [leading, visible]);
  const matched = matchChatShiftAnchor(anchors, [{ ...leading, height: 380 }, { ...visible, top: 480 }]);
  assert.deepEqual(matched, { index: 1, shift: -40 });
  const { drift } = chatSpacerAfterLayout({ base: 100, drift: 0, shift: matched!.shift,
    absorb: true });
  assert.equal(480 + drift - 460, visible.top - 460);
});

test("keeps the intersecting row as the anchor when it fills the whole viewport", () => {
  const tall = { id: "tall", top: 100 };
  const below = { id: "below", top: 900 };
  assert.deepEqual(chatShiftAnchorsForViewport([tall, below], [800, 100], 460, 300), [tall]);
});

test("chatSpacerAfterLayout computes exact drift from a held currentOffset without intermediate shrink", () => {
  // Previous spacer was held at 1200px while base dropped from 1200 to 0 and newly mounted rows added 400px (+400 shift).
  // Exact compensating drift is 1200 - 400 - 0 = +800px (spacer shrinks directly from 1200 to 800, total height stays 1200).
  assert.deepEqual(
    chatSpacerAfterLayout({ base: 0, drift: 0, shift: 400, absorb: true, currentOffset: 1200 }),
    { drift: 800, scrollBy: 0 },
  );
  // Same when newly mounted rows are taller than estimated (2400px added, base dropped from 1200 to 0 -> drift = -1200).
  assert.deepEqual(
    chatSpacerAfterLayout({ base: 0, drift: 0, shift: 2400, absorb: true, currentOffset: 1200 }),
    { drift: -1200, scrollBy: 0 },
  );
});

test("chatStableShiftAnchorAt prefers the first row starting inside the viewport over a straddling row", () => {
  const rows = [{ id: "straddle", top: 0 }, { id: "visible", top: 450 }, { id: "below", top: 550 }];
  const heights = [450, 100, 100];
  assert.equal(chatStableShiftAnchorAt(rows, heights, 400, 500)?.id, "visible");
  // Falls back to the straddling row when a single tall row spans the entire viewport.
  assert.equal(chatStableShiftAnchorAt([{ id: "tall", top: 0 }, { id: "below", top: 2000 }], [2000, 100], 400, 500)?.id, "tall");
});

test("reaching scrollTop 0 upward at base 0 folds negative growth drift instead of dropping it", () => {
  // An image above the reader grew +559px during upward momentum at base 0 (held in translateY(-559px)).
  // When upward momentum reaches scrollTop 0, folding translates it into +559 scrollTop rather than teleporting rows down.
  assert.deepEqual(
    chatSpacerAfterLayout({ base: 0, drift: -559, shift: 0, absorb: false, foldAt: 0, gestureOwned: true, upward: true }),
    { drift: 0, scrollBy: 559 },
  );
  // Idle fold at scrollTop 0 after momentum ends likewise converts negative drift into scrollTop.
  assert.deepEqual(
    chatSpacerAfterLayout({ base: 0, drift: -559, shift: 0, absorb: false, foldAt: 0, gestureOwned: false, upward: true }),
    { drift: 0, scrollBy: 559 },
  );
});

test("matchChatShiftAnchor and chatStableShiftAnchorAt never anchor on an unsent/queued row while a transcript row is visible", () => {
  const scrollTop = 6560;
  const answerBefore = { id: "seq-19", top: 6450, height: 707 };
  const queuedBefore = { id: "opt-queued", top: 7157, height: 120, unsent: true };
  const answerAfter = { id: "seq-19", top: 6450, height: 733 };
  const queuedAfter = { id: "opt-queued", top: 7183, height: 120, unsent: true };

  // Detached reader sees the growing answer straddling the top (-110px) and a queued row below (+597px).
  // Anchoring on the queued row would report shift=+26 and shrink topSpacer 6450 -> 6424, jumping the answer up 26px.
  const anchors = chatShiftAnchorsForViewport([answerBefore, queuedBefore], [707, 120], scrollTop, 720);
  assert.deepEqual(matchChatShiftAnchor(anchors, [answerAfter, queuedAfter], scrollTop), { index: 0, shift: 0 });
  assert.equal(chatStableShiftAnchorAt([answerBefore, queuedBefore], [707, 120], scrollTop, 720)?.id, "seq-19");

  // Only when no transcript row is visible does an unsent row act as fallback.
  assert.deepEqual(matchChatShiftAnchor([queuedBefore], [queuedAfter], scrollTop), { index: 0, shift: 26 });
  assert.equal(chatStableShiftAnchorAt([queuedBefore], [120], 7157, 720)?.id, "opt-queued");
});

test("low-water headroom fold respects wheel, touch finger-down, scrollTop 0, and scrollbar drag rules", () => {
  // Wheel/momentum (lowWaterFoldAt = 1.5 * 800 = 1200): holds negative drift while ample room exists.
  assert.deepEqual(
    chatSpacerAfterLayout({ base: 0, drift: -14400, shift: 0, absorb: false, foldAt: 1300, gestureOwned: true, upward: true, lowWaterFoldAt: 1200 }),
    { drift: -14400, scrollBy: 0 },
  );
  // Once upward scroll drops below lowWaterFoldAt, folds all negative drift in one step.
  assert.deepEqual(
    chatSpacerAfterLayout({ base: 0, drift: -14400, shift: 0, absorb: false, foldAt: 1100, gestureOwned: true, upward: true, lowWaterFoldAt: 1200 }),
    { drift: 0, scrollBy: 14400 },
  );
  // Small row-height estimation noise (< lowWaterFoldAt) without an unfolded older page does not fold above 0.
  assert.deepEqual(
    chatSpacerAfterLayout({ base: 0, drift: -140, shift: 0, absorb: false, foldAt: 1100, gestureOwned: true, upward: true, lowWaterFoldAt: 1200 }),
    { drift: -140, scrollBy: 0 },
  );
  // A short loaded older page (lowWaterForce = true) still folds once below lowWaterFoldAt so the next load can start immediately.
  assert.deepEqual(
    chatSpacerAfterLayout({ base: 0, drift: -300, shift: 0, absorb: false, foldAt: 1100, gestureOwned: true, upward: true, lowWaterFoldAt: 1200, lowWaterForce: true }),
    { drift: 0, scrollBy: 300 },
  );
  // Page arriving at scrollTop 0 folds immediately even without a simultaneous scroll delta.
  assert.deepEqual(
    chatSpacerAfterLayout({ base: 0, drift: 0, shift: 14400, absorb: true, currentOffset: 0, foldAt: 0, gestureOwned: true, upward: false, lowWaterFoldAt: 1200 }),
    { drift: 0, scrollBy: 14400 },
  );
  // Touch finger down (lowWaterFoldAt = 0.5 * 800 = 400): holds at 700, folds below 400.
  assert.deepEqual(
    chatSpacerAfterLayout({ base: 0, drift: -14400, shift: 0, absorb: false, foldAt: 700, gestureOwned: true, upward: true, lowWaterFoldAt: 400 }),
    { drift: -14400, scrollBy: 0 },
  );
  assert.deepEqual(
    chatSpacerAfterLayout({ base: 0, drift: -14400, shift: 0, absorb: false, foldAt: 350, gestureOwned: true, upward: true, lowWaterFoldAt: 400 }),
    { drift: 0, scrollBy: 14400 },
  );
  // Dragged scrollbar thumb (holdScrollTop = true): never writes scrollTop even at 0; folds at rest.
  assert.deepEqual(
    chatSpacerAfterLayout({ base: 0, drift: 0, shift: 14400, absorb: true, currentOffset: 0, foldAt: 0, gestureOwned: true, upward: true, holdScrollTop: true }),
    { drift: -14400, scrollBy: 0 },
  );
  assert.deepEqual(
    chatSpacerAfterLayout({ base: 0, drift: -14400, shift: 0, absorb: false, foldAt: 0, gestureOwned: false, upward: false }),
    { drift: 0, scrollBy: 14400 },
  );
});

test("checkChatFoldProgress verifies post-fold scrollTop without assuming browser animation abort behavior", () => {
  const pending = { beforeTop: 600, writtenTop: 15000, foldDelta: 14400, reverted: 0 };
  // Browser kept writtenTop or continued smoothly from writtenTop.
  assert.deepEqual(checkChatFoldProgress(pending, 15000), { kind: "accepted" });
  assert.deepEqual(checkChatFoldProgress(pending, 14900), { kind: "accepted" });
  // Browser's old animation curve snapped scrollTop back toward beforeTop (600 -> 500): retry once preserving -100 step.
  assert.deepEqual(checkChatFoldProgress(pending, 500), { kind: "retry", target: 14900, step: -100 });
  // Second consecutive snap-back: stop fighting scrollTop and absorb back into drift until rest.
  assert.deepEqual(
    checkChatFoldProgress({ beforeTop: 500, writtenTop: 14900, foldDelta: 14400, reverted: 1 }, 400),
    { kind: "absorb", driftDelta: -14400, step: -100 },
  );
});
