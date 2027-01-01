import {
  chatViewportModeAfterScroll,
  chatScrollTopAfterPrepend,
  chatNativeScrollTop,
  chatScrollAnchorTop,
  clearPersistedChatScrollState,
  getPersistedChatScrollState,
  isChatViewportAtBottom,
  isProgrammaticScrollWrite,
  nextChatViewportMode,
  recordMountedScrollGeometry,
  setPersistedChatScrollState,
  shouldRestoreChatViewport,
  snapChatViewportToBottom,
  writeChatScrollPosition,
} from "./chatViewport";
import { chatScrollDirection, chatScrollLift, resolveChatScrollDirection, setChatScrollDirection, setChatScrollRest } from "./chatScrollDirection";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const key = "tab:session";

const scroller = { scrollTop: 420 } as HTMLElement;
const initialNativeTop = chatNativeScrollTop(scroller);
writeChatScrollPosition(scroller, 20, { before: 420, nativeBefore: 420 });
assert(isProgrammaticScrollWrite(scroller), "the spacer fold is marked as a position correction");
assert(chatNativeScrollTop(scroller) === initialNativeTop, "the native baseline survives the fold");
scroller.scrollTop = 25;
assert(!isProgrammaticScrollWrite(scroller), "the next downward step belongs to the reader");
assert(chatNativeScrollTop(scroller) - initialNativeTop === 5, "paging and velocity see only the 5px downward step");

const clamped = { scrollTop: 1299 } as HTMLElement;
writeChatScrollPosition(clamped, 1951, { before: 1299, nativeBefore: 1951 });
assert(chatNativeScrollTop(clamped) === 1951, "an extent clamp and its repair add no native distance");

const fractionalGeometry = { scrollHeight: 950, clientHeight: 500, scrollTop: 450 };
const fractional = fractionalGeometry as HTMLDivElement;
recordMountedScrollGeometry(fractional, { scrollHeight: 950, clientHeight: 500, scrollTop: 450 });
fractional.scrollTop = 440;
assert(!isProgrammaticScrollWrite(fractional), "a step above an unchanged bottom belongs to the reader");
fractionalGeometry.scrollHeight = 900;
fractional.scrollTop = 399.5;
assert(isProgrammaticScrollWrite(fractional), "the fractional bottom clamp is classified before direction sampling");
assert(chatScrollAnchorTop(fractional, 399.5) === 440, "clamp recovery keeps the last native step after reconciliation");
assert(chatNativeScrollTop(fractional) === 440, "the clamp adds no native movement");
fractional.scrollTop = 399;
assert(!isProgrammaticScrollWrite(fractional) && chatNativeScrollTop(fractional) === 439.5, "a later step is native again");

const roundedClamp = { scrollHeight: 10000, clientHeight: 1000, scrollTop: 9001 } as HTMLElement;
recordMountedScrollGeometry(roundedClamp, { scrollHeight: 10000, clientHeight: 1000, scrollTop: 9001 });
const nativeBeforeClamp = chatNativeScrollTop(roundedClamp);
Object.assign(roundedClamp, { scrollHeight: 9963, scrollTop: 8964 });
assert(isProgrammaticScrollWrite(roundedClamp), "a 37px clamp accepts the browser end one pixel beyond rounded maximum");
assert(chatNativeScrollTop(roundedClamp) === nativeBeforeClamp, "a rounded end clamp supplies no native direction");

const pendingDown = { scrollHeight: 1000, clientHeight: 400, scrollTop: 600.5 } as HTMLElement;
setChatScrollDirection(pendingDown, 1, true);
writeChatScrollPosition(pendingDown, 600.2);
assert(resolveChatScrollDirection(pendingDown, 0.3, false, false) === 0, "an own write cancels pending downward evidence before a later snap");
setChatScrollDirection(pendingDown, 1, true);
Object.assign(pendingDown, { scrollHeight: 1034 });
assert(resolveChatScrollDirection(pendingDown, 0.3, false, false) === 0, "a layout change cancels pending downward evidence");
setChatScrollDirection(pendingDown, 1, true);
assert(resolveChatScrollDirection(pendingDown, 0.3, false, true) === 0, "a programmatic event cannot consume a pending downward direction");
setChatScrollDirection(pendingDown, -1);
writeChatScrollPosition(pendingDown, 600);
assert(chatScrollDirection(pendingDown) === -1, "an own write does not erase the current upward gesture");
setChatScrollDirection(pendingDown, 0);
assert(chatScrollDirection(pendingDown) === 0, "release clears the current direction");

setChatScrollRest(pendingDown, 600);
assert(chatScrollLift(pendingDown, 599.75) === 0.25, "lift starts at the last native resting position");
setChatScrollDirection(pendingDown, 0);
assert(chatScrollLift(pendingDown, 599.5) === 0.5, "release preserves cumulative lift");
setChatScrollRest(pendingDown, 599.5);
assert(chatScrollLift(pendingDown, 599.25) === 0.25, "a new layout rest replaces the old baseline");
assert(chatScrollLift(pendingDown, 599, 599.25, true) === 0, "observing a layout change establishes the new rest");
assert(chatScrollLift(pendingDown, 598.75) === 0.25, "later steps accumulate from the changed layout");

let landingTop = 36900;
const repeatedTail = {
  scrollHeight: 37402, clientHeight: 500,
  get scrollTop() { return landingTop; },
  set scrollTop(value: number) { landingTop = Math.min(value, 36902); },
} as HTMLElement;
for (let round = 0; round < 2; round += 1) {
  assert(writeChatScrollPosition(repeatedTail, 36903) === 36902, "the own tail request lands at the browser end");
  assert(chatScrollLift(repeatedTail, chatNativeScrollTop(repeatedTail)) === 0, "the shared writer establishes rest at its actual landing");
  landingTop = 36901.332;
  assert(Math.abs(chatScrollLift(repeatedTail, chatNativeScrollTop(repeatedTail)) - 0.668) < 1e-8,
    "each post-write snap is measured from the new rest instead of accumulating across tail writes");
}

assert(!shouldRestoreChatViewport(true, false, 0, key, ""), "empty activation waits for messages");
assert(!shouldRestoreChatViewport(true, true, 1, key, ""), "loading activation waits for the session");
assert(shouldRestoreChatViewport(true, false, 1, key, ""), "received messages restore the viewport");
assert(!shouldRestoreChatViewport(true, false, 1, key, key), "one activation restores only once");
assert(!shouldRestoreChatViewport(false, false, 1, key, ""), "hidden chat never scrolls");

assert(isChatViewportAtBottom({ scrollHeight: 1000, scrollTop: 600, clientHeight: 400 }), "exact bottom is pinned");
assert(isChatViewportAtBottom({ scrollHeight: 1000, scrollTop: 599.75, clientHeight: 400 }), "rounding residue is bottom");
assert(!isChatViewportAtBottom({ scrollHeight: 1000, scrollTop: 599, clientHeight: 400 }), "one pixel away is detached");
assert(
  nextChatViewportMode({ scrollHeight: 1200, scrollTop: 600, clientHeight: 400 }) === "detached",
  "a viewport away from bottom stays detached",
);
assert(
  chatViewportModeAfterScroll("pinned", { scrollHeight: 1004, scrollTop: 600, clientHeight: 400 }, { scrollHeight: 1004, scrollTop: 600, clientHeight: 400 }) === "pinned",
  "a viewport resize cannot detach a pinned live tail",
);
assert(
  chatViewportModeAfterScroll("pinned", { scrollHeight: 1000, scrollTop: 600, clientHeight: 400 }, { scrollHeight: 1000, scrollTop: 599.9, clientHeight: 400 }) === "pinned",
  "fractional bottom rounding keeps the live tail pinned",
);
assert(
  chatViewportModeAfterScroll("pinned", { scrollHeight: 1000, scrollTop: 600, clientHeight: 400 }, { scrollHeight: 1000, scrollTop: 599, clientHeight: 400 }, true, true, -1, -1) === "detached",
  "meaningful upward movement detaches immediately",
);

assert(
  chatViewportModeAfterScroll("detached", { scrollHeight: 8400, scrollTop: 7000, clientHeight: 400 }, { scrollHeight: 8400, scrollTop: 7999, clientHeight: 400 }) === "detached",
  "scrolling down short of the bottom stays detached",
);
assert(
  chatViewportModeAfterScroll("detached", { scrollHeight: 8400, scrollTop: 7999, clientHeight: 400 }, { scrollHeight: 8400, scrollTop: 7998.5, clientHeight: 400 }) === "detached",
  "moving up inside the bottom band stays detached",
);
assert(
  chatViewportModeAfterScroll("detached", { scrollHeight: 8400, scrollTop: 7000, clientHeight: 400 }, { scrollHeight: 8400, scrollTop: 7990, clientHeight: 400 }) === "detached",
  "a reader short of the bottom stays detached",
);

const detachedViewport = { scrollHeight: 1000, scrollTop: 250, clientHeight: 400 };
snapChatViewportToBottom(detachedViewport);
assert(detachedViewport.scrollTop === 1000, "explicit down snaps to latest");

assert(
  chatScrollTopAfterPrepend({ scrollHeight: 1000, scrollTop: 150 }, 1300) === 450,
  "history prepend adds only the inserted height to the detached viewport",
);
assert(
  chatScrollTopAfterPrepend({ scrollHeight: 1000, scrollTop: 150 }, 1000) === 150,
  "a content update without prepend never moves the detached viewport",
);

clearPersistedChatScrollState(key);
setPersistedChatScrollState(key, { mode: "detached", scrollTop: 315 });
assert(getPersistedChatScrollState(key)?.mode === "detached", "detached mode persists across a remount");
assert(getPersistedChatScrollState(key)?.scrollTop === 315, "detached pixel position persists across a remount");
clearPersistedChatScrollState(key);
assert(getPersistedChatScrollState(key) === null, "clearing removes persisted state");

console.log("chat viewport geometry checks passed");

assert(chatViewportModeAfterScroll("detached", { scrollHeight: 8400, scrollTop: 7999, clientHeight: 400 }, { scrollHeight: 8400, scrollTop: 8000, clientHeight: 400 }, true, true, 1, 1) === "pinned", "returning to the bottom reattaches");
assert(chatViewportModeAfterScroll("detached", { scrollHeight: 8400, scrollTop: 7999, clientHeight: 400 }, { scrollHeight: 8400, scrollTop: 8000, clientHeight: 400 }, true, false) === "detached", "reaching the bottom mid-gesture with pinning deferred never pins before settle");
assert(chatViewportModeAfterScroll("detached", { scrollHeight: 8400, scrollTop: 7999, clientHeight: 400 }, { scrollHeight: 8400, scrollTop: 8000, clientHeight: 400 }, true, true, 1, 1) === "pinned", "settling at the bottom with pinning allowed reattaches");
assert(chatViewportModeAfterScroll("pinned", { scrollHeight: 1000, scrollTop: 600, clientHeight: 400 }, { scrollHeight: 1000, scrollTop: 599.999, clientHeight: 400 }) === "pinned", "bottom rounding cannot detach the live tail");

// Truncating dpr=1 scrollports round to the nearest integer pixel instead of flooring -1px on sub-pixel nudges.
{
  let top = 1000;
  let sets = 0;
  const flooringEl = {
    scrollHeight: 5000,
    clientHeight: 720,
    ownerDocument: { defaultView: { devicePixelRatio: 1 } },
    get scrollTop() { return top; },
    set scrollTop(value: number) {
      sets += 1;
      top = Math.max(0, Math.min(Math.floor(value), 5000 - 720));
    },
  } as unknown as HTMLElement;
  assert(writeChatScrollPosition(flooringEl, 1635.88, { before: 1000, nativeBefore: 1000 }) === 1636, "rounds .88 up to 1636 on flooring scrollport");
  const setsBeforeNudge = sets;
  assert(writeChatScrollPosition(flooringEl, 1635.85, { before: 1636, nativeBefore: 1636 }) === 1636, "sub-pixel -0.15px nudge stays at 1636 without flooring to 1635");
  assert(sets === setsBeforeNudge, "sub-pixel no-op nudge skips DOM scrollTop write once quantization is known");
}
