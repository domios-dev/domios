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
}

console.log("Frame notifications coalesce, pace adaptively, yield to input, and flush on hidden/urgent");
