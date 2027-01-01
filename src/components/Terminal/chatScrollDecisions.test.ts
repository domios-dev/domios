import assert from "node:assert/strict";
import { test } from "node:test";
import { chatLayoutScrollTarget, chatScrollWriteTarget, nextChatStartSeekAction, shouldCaptureChatAnchor, shouldNotifyChatViewportChange, shouldRevealNewerChatRows, chatScrollLiftDecision } from "./chatScrollDecisions";
import { chatViewportModeAfterScroll } from "./chatViewport";

const before = { scrollTop: 600, scrollHeight: 1000, clientHeight: 400 };

test("user movement concurrent with an incoming row detaches instead of targeting the tail", () => {
  const arriving = { ...before, scrollTop: 550, scrollHeight: 1200 };
  const mode = chatViewportModeAfterScroll("pinned", before, arriving, true);
  assert.equal(mode, "detached");
  assert.equal(chatLayoutScrollTarget(mode, arriving, null), 550);
});

test("concurrent incoming layout captures the user's new reader anchor", () => {
  assert.equal(shouldCaptureChatAnchor(before, { ...before, scrollTop: 450, scrollHeight: 1200 }, true), true);
});

test("tail repair avoids assigning the same effective clamped position", () => {
  assert.equal(chatScrollWriteTarget(before, before.scrollHeight, false), null);
});

test("an active gesture suppresses a script write even when the requested position differs", () => {
  assert.equal(chatScrollWriteTarget({ ...before, scrollTop: 400 }, before.scrollHeight, true), null);
});

test("layout clamping during a touch does not invent movement or reattach a reader", () => {
  const clamped = { scrollTop: 500, scrollHeight: 900, clientHeight: 400 };
  assert.equal(chatViewportModeAfterScroll("pinned", before, clamped, true), "pinned");
  assert.equal(chatViewportModeAfterScroll("detached", before, clamped, true), "detached");
  assert.equal(shouldCaptureChatAnchor(before, clamped, true), false);
});

test("layout growth without user movement preserves follow authority", () => {
  const arriving = { ...before, scrollHeight: 1200 };
  assert.equal(chatViewportModeAfterScroll("pinned", before, arriving, true), "pinned");
  assert.equal(shouldCaptureChatAnchor(before, arriving, true), false);
});

test("an active reader returning to the bottom can reattach despite a height change", () => {
  const arriving = { ...before, scrollTop: 800, scrollHeight: 1200 };
  assert.equal(chatViewportModeAfterScroll("detached", { ...before, scrollTop: 450 }, arriving, true), "pinned");
});

test("writes clamp the top, overshoot the tail and skip sub-pixel corrections", () => {
  assert.equal(chatScrollWriteTarget({ ...before, scrollTop: 400 }, 1000, false), 1000);
  assert.equal(chatScrollWriteTarget(before, -10, false), 0);
  assert.equal(chatScrollWriteTarget({ ...before, scrollTop: 12.25 }, 12.25, false), null);
  assert.equal(chatScrollWriteTarget({ ...before, scrollTop: 12.25 }, 12.5, false), null);
  assert.equal(chatScrollWriteTarget({ ...before, scrollTop: 12.25 }, 13.25, false), 13.25);
  assert.equal(chatScrollWriteTarget(before, NaN, false), null);
});

test("a tail pin lands on the browser's own bottom when rounded extents sit either side of it", () => {
  const roundedUp = { scrollTop: 7286.4, scrollHeight: 7789, clientHeight: 502 };
  assert.equal(chatScrollWriteTarget(roundedUp, roundedUp.scrollHeight, false), 7789);
  const roundedDown = { scrollTop: 7287.2, scrollHeight: 7789, clientHeight: 502 };
  assert.equal(chatScrollWriteTarget(roundedDown, roundedDown.scrollHeight, false), null);
  assert.equal(chatScrollWriteTarget({ ...roundedDown, scrollTop: 7287 }, roundedDown.scrollHeight, false), null);
});

test("the bottom edge is one pixel wide on either side of the rounded extents", async () => {
  const { isChatViewportAtBottom } = await import("./chatViewport");
  for (const scrollTop of [599.2, 600, 600.8]) assert.equal(isChatViewportAtBottom({ ...before, scrollTop }), true);
  assert.equal(isChatViewportAtBottom({ ...before, scrollTop: 599 }), false);
});

test("a reader returning to a fractional bottom reattaches", () => {
  const reading = { scrollTop: 6900, scrollHeight: 7789, clientHeight: 502 };
  assert.equal(chatViewportModeAfterScroll("detached", reading, { ...reading, scrollTop: 7286.4 }, true), "pinned");
  assert.equal(chatViewportModeAfterScroll("detached", reading, { ...reading, scrollTop: 7285.6 }, true), "detached");
});

for (const step of [2 / 3, 0.5]) {
  for (const startGap of [0, -1, -0.67, 0.333, 0.667]) {
    for (const growth of [0, 34]) {
      test(`50 native upward steps of ${step}px survive release from gap ${startGap}, growth ${growth}`, () => {
        let viewport = { scrollHeight: 10000, clientHeight: 1000, scrollTop: 9000 - startGap };
        let mode: "pinned" | "detached" = "pinned";
        const start = viewport.scrollTop;
        for (let stroke = 1; stroke <= 50; stroke += 1) {
          const previous = viewport;
          viewport = { ...viewport, scrollTop: viewport.scrollTop - step, scrollHeight: viewport.scrollHeight + growth };
          mode = chatViewportModeAfterScroll(mode, previous, viewport, true, false, -step, -1);
          assert.equal(mode, "detached");
          mode = chatViewportModeAfterScroll(mode, viewport, viewport, true, true, 0, -1);
          assert.equal(mode, "detached");
          assert.equal(chatLayoutScrollTarget(mode, viewport, null), viewport.scrollTop);
          assert.ok(Math.abs(start - viewport.scrollTop - step * stroke) < 1e-8);
        }
        const returned = { ...viewport, scrollTop: viewport.scrollHeight - viewport.clientHeight - startGap };
        assert.equal(chatViewportModeAfterScroll(mode, viewport, returned, true, true, returned.scrollTop - viewport.scrollTop, 1), "pinned");
        for (const snap of [0.3, 0.668]) {
          assert.equal(chatViewportModeAfterScroll("pinned", returned, { ...returned, scrollTop: returned.scrollTop - snap }, true, true, -snap, 1), "pinned");
        }
      });
    }
  }
}

test("idle geometry and programmatic rounding never supply native reading or reattachment intent", () => {
  const rounded = { ...before, scrollTop: before.scrollTop - 0.3 };
  assert.equal(chatViewportModeAfterScroll("pinned", before, rounded, true, true, 0), "pinned");
  assert.equal(chatViewportModeAfterScroll("pinned", before, rounded), "pinned");
  assert.equal(chatViewportModeAfterScroll("detached", rounded, rounded, true, true, 0), "detached");
  assert.equal(chatViewportModeAfterScroll("detached", rounded, before), "detached");
});

test("unowned native downward movement must exceed one pixel to rejoin the tail", () => {
  for (const step of [0.3, 0.5, 1, 1.001, 2]) {
    const reading = { ...before, scrollTop: before.scrollTop - step };
    assert.equal(chatViewportModeAfterScroll("detached", reading, before, false, true, step), step > 1 ? "pinned" : "detached");
  }
  const reading = { ...before, scrollTop: 450 };
  assert.equal(chatViewportModeAfterScroll("detached", reading, before, false, true, 0), "detached");
  assert.equal(chatViewportModeAfterScroll("detached", reading, { ...before, clientHeight: 450, scrollTop: 550 }, false, true, 100), "detached");
});

test("fractional upward steps accumulate from one rest until their sum reaches one pixel", () => {
  for (const gap of [0.333, 0.667]) {
    for (const owned of [false, true]) {
      for (const step of [0.25, 0.5, 0.667]) {
        const rest = before.scrollTop - gap;
        let previous = { ...before, scrollTop: rest };
        let mode: "pinned" | "detached" = "pinned";
        for (let stroke = 1; stroke <= 8; stroke += 1) {
          const next = { ...previous, scrollTop: rest - step * stroke };
          const lift = rest - next.scrollTop;
          assert.equal(chatScrollLiftDecision(lift, -step, false), lift >= 1 ? "detach" : "hold");
          mode = chatViewportModeAfterScroll(mode, previous, next, owned, true, -step, 0, lift);
          assert.equal(mode, lift >= 1 ? "detached" : "pinned");
          previous = next;
        }
      }
    }
  }
  assert.equal(chatScrollLiftDecision(1, -1, false), "detach");
  assert.equal(chatScrollLiftDecision(0.1, -0.1, false), "hold");
  assert.equal(chatScrollLiftDecision(0.3, -0.3, false), "hold");
  assert.equal(chatScrollLiftDecision(0.668, -0.668, false), "hold");
  assert.equal(chatScrollLiftDecision(0.25, -0.25, true), "detach");
  assert.equal(chatScrollLiftDecision(0, 0, false), "rest");
});

test("only a detached reader hands layout-shift compensation to the browser", async () => {
  const { chatOverflowAnchor } = await import("./chatScrollDecisions");
  assert.equal(chatOverflowAnchor("pinned"), "none");
  assert.equal(chatOverflowAnchor("detached"), "auto");
});

test("native out-of-range overscroll is not captured as a new reader anchor", () => {
  assert.equal(shouldCaptureChatAnchor(before, { ...before, scrollTop: -15, scrollHeight: 1200 }, true), false);
});

test("inner wheel consumption transfers to the transcript at either directional boundary", async () => {
  const { chatInnerScrollConsumesWheel: consumes } = await import("./chatScrollDecisions");
  const inner = { scrollTop: 0, scrollHeight: 800, clientHeight: 200 };
  assert.equal(consumes(inner, -40), false);
  assert.equal(consumes(inner, 40), true);
  assert.equal(consumes({ ...inner, scrollTop: 600 }, 40), false);
  assert.equal(consumes({ ...inner, scrollTop: 600 }, -40), true);
  assert.equal(consumes({ ...inner, scrollTop: 250.5 }, 0.25), true);
  assert.equal(consumes({ ...inner, scrollHeight: 200 }, 40), false);
  assert.equal(consumes({ ...inner, scrollHeight: 200 }, -40), false);
  assert.equal(consumes({ scrollTop: 0, scrollHeight: 24, clientHeight: 24 }, 40), false);
  assert.equal(consumes({ ...inner, scrollTop: -10 }, -40), false);
  assert.equal(consumes({ ...inner, scrollTop: 620 }, 40), false);
  assert.equal(consumes(inner, 0), false);
  assert.equal(consumes(inner, NaN), false);
  assert.equal(consumes({ ...inner, scrollTop: 599.4 }, 40), false);
  assert.equal(consumes({ ...inner, scrollTop: 0.6 }, -40), false);
});

test("newer-page reveal waits until both active scrolling and gesture ownership have settled", () => {
  const settled = { mode: "detached" as const, newerCount: 100, userScrolling: false, gestureOwned: false, atBottom: true };
  assert.equal(shouldRevealNewerChatRows(settled), true);
  assert.equal(shouldRevealNewerChatRows({ ...settled, userScrolling: true, gestureOwned: true }), false);
  // Synchronously inside scrollend before React commits gestureOwned=false, reveal still defers.
  assert.equal(shouldRevealNewerChatRows({ ...settled, userScrolling: false, gestureOwned: true }), false);
  assert.equal(shouldRevealNewerChatRows({ ...settled, atBottom: false }), false);
  assert.equal(shouldRevealNewerChatRows({ ...settled, newerCount: 0 }), false);
  assert.equal(shouldRevealNewerChatRows({ ...settled, mode: "pinned" }), false);
});

test("a viewport write that moved nothing the window reads needs no new viewport read", () => {
  const notice = { ...before, pinned: true };
  assert.equal(shouldNotifyChatViewportChange(null, notice, false), true);
  assert.equal(shouldNotifyChatViewportChange(notice, { ...notice }, false), false);
  assert.equal(shouldNotifyChatViewportChange(notice, { ...notice, scrollTop: 601 }, false), true);
  assert.equal(shouldNotifyChatViewportChange(notice, { ...notice, scrollHeight: 1100 }, false), true);
  assert.equal(shouldNotifyChatViewportChange(notice, { ...notice, clientHeight: 0 }, false), true);
  assert.equal(shouldNotifyChatViewportChange(notice, { ...notice, pinned: false }, false), true);
});

test("a write that restores the last notified geometry is still read: the window may have read other geometry since", () => {
  const notice = { ...before, pinned: true };
  assert.equal(shouldNotifyChatViewportChange(notice, { ...notice }, true), true);
});

test("Home start-seek waits while older history loads, requests remaining pages, and settles at start or stop", () => {
  const base = {
    seeking: true,
    active: true,
    loading: false,
    userScrolling: false,
    hasOlderHistory: true,
    olderHistoryLoading: false,
    olderHistoryStopped: false,
  };
  assert.equal(nextChatStartSeekAction(base), "load");
  assert.equal(nextChatStartSeekAction({ ...base, olderHistoryLoading: true }), "wait");
  assert.equal(nextChatStartSeekAction({ ...base, olderHistoryLoading: true, hasOlderHistory: false }), "wait");
  assert.equal(nextChatStartSeekAction({ ...base, olderHistoryLoading: true, olderHistoryStopped: true }), "wait");
  assert.equal(nextChatStartSeekAction({ ...base, hasOlderHistory: false }), "settle");
  assert.equal(nextChatStartSeekAction({ ...base, olderHistoryStopped: true }), "settle");
  assert.equal(nextChatStartSeekAction({ ...base, seeking: false }), "idle");
  assert.equal(nextChatStartSeekAction({ ...base, active: false }), "idle");
  assert.equal(nextChatStartSeekAction({ ...base, loading: true }), "idle");
  assert.equal(nextChatStartSeekAction({ ...base, userScrolling: true }), "idle");
});
