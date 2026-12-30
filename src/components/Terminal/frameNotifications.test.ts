import assert from "node:assert/strict";
import { frameNotifications } from "./frameNotifications";

const frames = new Map<number, () => void>();
let next = 0;
const events: string[] = [];
const notifications = frameNotifications((key) => events.push(key), {
  request(callback) { frames.set(++next, callback); return next; },
  cancel(handle) { frames.delete(handle); },
});
function frame() {
  const callbacks = [...frames.values()];
  frames.clear();
  callbacks.forEach((callback) => callback());
}
for (let i = 0; i < 600; i++) notifications.enqueue("first");
notifications.enqueue("second");
assert.equal(frames.size, 1);
assert.deepEqual(events, []);
frame();
assert.deepEqual(events, ["first", "second"]);
notifications.enqueue("first");
notifications.enqueue("second");
notifications.immediate("first");
frame();
assert.deepEqual(events, ["first", "second", "first", "second"]);
notifications.enqueue("first");
notifications.remove("first");
assert.equal(frames.size, 0);
notifications.enqueue("first");
notifications.clear();
frame();
assert.equal(events.length, 4);

// Adaptive pacing: a 60 ms commit leaves at least 60 ms of free time before the next streamed flush.
{
  let clock = 100;
  let hidden = false;
  let commitCost = 60;
  const f = new Map<number, () => void>();
  const timers = new Map<number, { at: number; cb: () => void }>();
  let fId = 0;
  let tId = 0;
  const delivered: Array<{ key: string; at: number }> = [];
  const paced = frameNotifications((key) => {
    delivered.push({ key, at: clock });
    clock += commitCost;
  }, {
    request(cb) { f.set(++fId, cb); return fId; },
    cancel(id) { f.delete(id); },
    setTimer(cb, delay) { timers.set(++tId, { at: clock + delay, cb }); return tId; },
    clearTimer(id) { timers.delete(id); },
    now: () => clock,
    isHidden: () => hidden,
  });
  const pumpFrame = () => {
    const batch = [...f.values()];
    f.clear();
    for (const cb of batch) cb();
  };
  const pumpTimers = () => {
    for (const [id, entry] of [...timers.entries()]) {
      if (entry.at <= clock) {
        timers.delete(id);
        entry.cb();
      }
    }
  };

  paced.enqueue("chat-a");
  assert.equal(f.size, 1);
  assert.equal(timers.size, 0);
  pumpFrame(); // t=100..160 (cost=60ms -> nextAllowedAt=220)
  assert.deepEqual(delivered, [{ key: "chat-a", at: 100 }]);

  // Next chunks arrive during cooldown at t=165 and t=180: merged behind timer, no rAF spinning.
  clock = 165;
  paced.enqueue("chat-a");
  assert.equal(f.size, 0);
  assert.equal(timers.size, 1);
  clock = 180;
  paced.enqueue("chat-a");
  assert.equal(f.size, 0);
  assert.equal(timers.size, 1);

  // At t=219 (59 ms free < 60 ms cost) still waiting; at t=220 cooldown ends -> rAF -> flushes once.
  clock = 219;
  pumpTimers();
  assert.equal(delivered.length, 1);
  clock = 220;
  pumpTimers();
  assert.equal(f.size, 1);
  commitCost = 0;
  pumpFrame();
  assert.deepEqual(delivered, [{ key: "chat-a", at: 100 }, { key: "chat-a", at: 220 }]);

  // Key or tap before a pending frame yields that frame so input paints first.
  clock = 300;
  paced.enqueue("chat-a");
  paced.deferForInteraction();
  pumpFrame(); // yields input paint frame
  assert.equal(delivered.length, 2);
  assert.equal(f.size, 1);
  pumpFrame(); // paints after input
  assert.equal(delivered.length, 3);

  // Key or tap arriving just before enqueue (within 16 ms) also yields one frame.
  clock = 400;
  paced.deferForInteraction();
  clock = 404;
  paced.enqueue("chat-a");
  pumpFrame(); // yields input paint frame
  assert.equal(delivered.length, 3);
  pumpFrame();
  assert.equal(delivered.length, 4);

  // Urgent immediate() bypasses cooldown and input deferral cleanly.
  commitCost = 60;
  clock = 500;
  paced.enqueue("chat-a");
  pumpFrame(); // t=500..560 -> cooldown until 620
  clock = 565;
  paced.enqueue("chat-a");
  assert.equal(timers.size, 1);
  commitCost = 0;
  paced.immediate("chat-a");
  assert.equal(timers.size, 0);
  assert.equal(delivered[delivered.length - 1], delivered[5]);
  assert.equal(delivered.length, 6);

  // Hidden page: never schedules rAF or timers, flushes directly.
  hidden = true;
  clock = 700;
  paced.enqueue("chat-hidden");
  assert.equal(f.size, 0);
  assert.equal(timers.size, 0);
  assert.equal(delivered[delivered.length - 1].key, "chat-hidden");

  // Becoming hidden flushes already-queued work directly and cancels frames.
  hidden = false;
  clock = 800;
  paced.enqueue("chat-b");
  assert.equal(f.size, 1);
  paced.flushAll();
  assert.equal(f.size, 0);
  assert.equal(delivered[delivered.length - 1].key, "chat-b");
}

// holdWhenHidden: zero rAF, zero timers, zero deliveries while hidden; single flush on visibility return.
{
  let hidden = false;
  const f = new Map<number, () => void>();
  const timers = new Map<number, () => void>();
  let fId = 0;
  let tId = 0;
  const delivered: string[] = [];
  const held = frameNotifications((key) => delivered.push(key), {
    request(cb) { f.set(++fId, cb); return fId; },
    cancel(id) { f.delete(id); },
    setTimer(cb) { timers.set(++tId, cb); return tId; },
    clearTimer(id) { timers.delete(id); },
    now: () => 0,
    isHidden: () => hidden,
    holdWhenHidden: true,
  });

  held.enqueue("chat-a");
  assert.equal(f.size, 1);
  hidden = true;
  held.pause();
  assert.equal(f.size, 0);
  assert.equal(delivered.length, 0);

  for (let i = 0; i < 20; i++) held.enqueue("chat-a");
  held.immediate("chat-b");
  assert.equal(f.size, 0);
  assert.equal(timers.size, 0);
  assert.equal(delivered.length, 0);

  hidden = false;
  held.flushAll();
  assert.deepEqual(delivered, ["chat-a", "chat-b"]);
}

// Async commit + post-frame paint cost (React 18+ useSyncExternalStore flushes in a microtask
// after notify() returns, followed by browser style/layout/paint before the next macrotask).
{
  let clock = 1000;
  const f = new Map<number, () => void>();
  const timers = new Map<number, { at: number; cb: () => void }>();
  const microtasks: Array<() => void> = [];
  const afterFrame: Array<() => void> = [];
  let fId = 0;
  let tId = 0;
  const delivered: number[] = [];
  const paced = frameNotifications(() => {
    delivered.push(clock);
    // notify() itself returns immediately; React commit runs in the microtask (+40 ms) and paint finishes (+20 ms).
  }, {
    request(cb) { f.set(++fId, cb); return fId; },
    cancel(id) { f.delete(id); },
    setTimer(cb, delay) { timers.set(++tId, { at: clock + delay, cb }); return tId; },
    clearTimer(id) { timers.delete(id); },
    scheduleMicrotask(cb) { microtasks.push(cb); },
    scheduleAfterFrame(cb) { afterFrame.push(cb); },
    now: () => clock,
  });

  paced.enqueue("chat-async");
  const frame1 = [...f.values()];
  f.clear();
  for (const cb of frame1) cb(); // t=1000, notify returns at t=1000
  clock = 1040; // React commit finishes in microtask (40 ms)
  while (microtasks.length) microtasks.shift()!();
  clock = 1060; // Style/layout/paint finishes (60 ms total frame busy time)
  while (afterFrame.length) afterFrame.shift()!();

  // Next chunk at t=1065 must wait until t=1060 + 60 = 1120 ms!
  clock = 1065;
  paced.enqueue("chat-async");
  assert.equal(f.size, 0);
  assert.equal(timers.size, 1);
  clock = 1119;
  for (const [id, entry] of [...timers.entries()]) if (entry.at <= clock) { timers.delete(id); entry.cb(); }
  assert.equal(f.size, 0);
  clock = 1120;
  for (const [id, entry] of [...timers.entries()]) if (entry.at <= clock) { timers.delete(id); entry.cb(); }
  assert.equal(f.size, 1);

  // An intervening immediate() (e.g. snapshot re-attach or urgent row) invalidates stale post-frame
  // cooldown callbacks from an earlier paced frame so unrelated recovery time is never charged as cooldown.
  const staleAfterFrame: Array<() => void> = [];
  const staleF = new Map<number, () => void>();
  const staleTimers = new Map<number, { at: number; cb: () => void }>();
  let staleClock = 2000;
  let staleFId = 0;
  let staleTId = 0;
  const isolated = frameNotifications(() => {}, {
    request(cb) { staleF.set(++staleFId, cb); return staleFId; },
    cancel(id) { staleF.delete(id); },
    setTimer(cb, delay) { staleTimers.set(++staleTId, { at: staleClock + delay, cb }); return staleTId; },
    clearTimer(id) { staleTimers.delete(id); },
    scheduleMicrotask(cb) { cb(); },
    scheduleAfterFrame(cb) { staleAfterFrame.push(cb); },
    now: () => staleClock,
  });
  isolated.enqueue("chat-recovery");
  for (const cb of [...staleF.values()]) { staleF.clear(); cb(); } // 0ms commit at t=2000
  staleClock = 2030; // 30ms later a snapshot re-attach commits immediately
  isolated.immediate("chat-recovery");
  staleClock = 2035; // stale after-frame callback from t=2000 fires now
  while (staleAfterFrame.length) staleAfterFrame.shift()!();
  // Next paced prose append at t=2036 must schedule rAF directly, NOT a 35ms cooldown timer.
  staleClock = 2036;
  isolated.enqueue("chat-recovery");
  assert.equal(staleTimers.size, 0);
  assert.equal(staleF.size, 1);
}

// Held key at 30 Hz (every 33 ms, including on a 30 fps throttled phone) and fast typing
// (keydown + beforeinput on every frame) must NOT starve streamed text beyond ~500 ms,
// and even after the bound is reached the flush runs AFTER the current key's paint, never before it.
{
  const runInputStream = (frameMs: number, intervalMs: number, label: string) => {
    let clock = 0;
    const f = new Map<number, () => void>();
    const timers = new Map<number, { at: number; cb: () => void }>();
    const postPaint: Array<() => void> = [];
    let fId = 0;
    let tId = 0;
    const deliveredAt: number[] = [];
    let keyPaintedForCurrentFrame = true;
    let deliveredBeforeCurrentKeyPaint = 0;
    const paced = frameNotifications(() => {
      if (!keyPaintedForCurrentFrame) deliveredBeforeCurrentKeyPaint++;
      deliveredAt.push(clock);
    }, {
      request(cb) { f.set(++fId, cb); return fId; },
      cancel(id) { f.delete(id); },
      setTimer(cb, delay) { timers.set(++tId, { at: clock + delay, cb }); return tId; },
      clearTimer(id) { timers.delete(id); },
      scheduleMicrotask(cb) { cb(); },
      scheduleAfterFrame(cb) { postPaint.push(cb); },
      now: () => clock,
    });

    let nextKeyAt = 4;
    let nextChunkAt = 0;
    const frameCount = Math.ceil(1600 / frameMs);
    for (let frameIdx = 0; frameIdx < frameCount; frameIdx++) {
      const frameEnd = Math.round((frameIdx + 1) * frameMs);
      while (nextChunkAt < frameEnd || nextKeyAt < frameEnd) {
        if (nextChunkAt <= nextKeyAt) {
          clock = nextChunkAt;
          paced.enqueue("chat-live");
          nextChunkAt += 70;
        } else {
          clock = nextKeyAt;
          keyPaintedForCurrentFrame = false;
          paced.deferForInteraction();
          nextKeyAt += intervalMs;
        }
      }
      clock = frameEnd;
      for (const [id, entry] of [...timers.entries()]) {
        if (entry.at <= clock) { timers.delete(id); entry.cb(); }
      }
      const cbs = [...f.values()];
      f.clear();
      for (const cb of cbs) cb();
      // Browser paints the frame right after rAF callbacks complete, then post-paint tasks run.
      keyPaintedForCurrentFrame = true;
      const after = postPaint.splice(0, postPaint.length);
      for (const cb of after) cb();
    }

    assert.ok(deliveredAt.length >= 2, `${label}: expected >=2 flushes in 1.6s, got ${deliveredAt.length} (${deliveredAt.join(",")})`);
    assert.equal(deliveredBeforeCurrentKeyPaint, 0, `${label}: commit ran before current key's paint ${deliveredBeforeCurrentKeyPaint} time(s)`);
    for (let i = 1; i < deliveredAt.length; i++) {
      assert.ok(deliveredAt[i] - deliveredAt[i - 1] <= 600, `${label}: gap ${deliveredAt[i] - deliveredAt[i - 1]}ms exceeded bound`);
    }
  };

  runInputStream(1000 / 60, 33, "30 Hz held key @ 60 fps");
  runInputStream(33, 33, "30 Hz held key @ 30 fps throttled phone");
  runInputStream(1000 / 60, 16, "60 Hz fast typing / keydown+beforeinput storm");
}

// Next-frame priority (used for unmatched user-row handoff) bypasses prose cooldown and typing yield
// so it delivers on the very first rAF, while keeping another tab's prose paced and respecting hidden hold.
{
  let clock = 5000;
  let hidden = false;
  const f = new Map<number, () => void>();
  const timers = new Map<number, { at: number; cb: () => void }>();
  let fId = 0;
  let tId = 0;
  const fired: string[] = [];
  const paced = frameNotifications((key) => {
    fired.push(key);
    if (key === "prose-slow") clock += 180;
  }, {
    request(cb) { f.set(++fId, cb); return fId; },
    cancel(id) { f.delete(id); },
    setTimer(cb, delay) { timers.set(++tId, { at: clock + delay, cb }); return tId; },
    clearTimer(id) { timers.delete(id); },
    scheduleMicrotask(cb) { cb(); },
    now: () => clock,
    isHidden: () => hidden,
    holdWhenHidden: true,
  });

  // Trigger a 180ms slow prose commit so nextAllowedAt is 180ms ahead, then queue another prose tab.
  paced.enqueue("prose-slow");
  for (const cb of [...f.values()]) { f.clear(); cb(); }
  paced.enqueue("prose-other");
  assert.equal(f.size, 0, "ordinary prose waits on cooldown timer");
  assert.equal(timers.size, 1);

  // User types AND an unmatched user row arrives: cooldown timer is replaced by an immediate rAF.
  paced.deferForInteraction();
  paced.enqueueNextFrame("user-handoff");
  assert.equal(timers.size, 0, "next-frame handoff cancels prose cooldown timer");
  assert.equal(f.size, 1, "next-frame handoff schedules the very next rAF");

  // Even with another typing event right before the frame, the very first rAF delivers user-handoff
  // while leaving prose-other paced on its cooldown timer.
  paced.deferForInteraction();
  fired.length = 0;
  for (const cb of [...f.values()]) { f.clear(); cb(); }
  assert.deepEqual(fired, ["user-handoff"]);
  assert.equal(timers.size, 1, "prose-other stays paced on its cooldown timer");

  // Hidden document still holds next-frame handoffs with 0 rAF and delivers on flushAll().
  hidden = true;
  fired.length = 0;
  paced.pause();
  paced.enqueueNextFrame("user-hidden");
  assert.equal(f.size, 0);
  assert.equal(timers.size, 0);
  assert.equal(fired.length, 0);
  hidden = false;
  paced.flushAll();
  assert.ok(fired.includes("user-hidden"));
}

console.log("Frame notifications coalesce, pace adaptively, yield to input, and flush on hidden/urgent");
