import { expect, finish, it } from "../test/standaloneTest";
import {
  createCoalescedWake,
  createHiddenWakeTracker,
  createStaggeredPeerWake,
  HIDDEN_WAKE_THRESHOLD_MS,
  PEER_WAKE_SLOT_TIMEOUT_MS,
  type WakeScheduler,
} from "./peerWakeModel";

function createFakeScheduler() {
  let now = 0;
  let nextId = 0;
  const timers = new Map<number, { dueAt: number; callback: () => void }>();
  const scheduler: WakeScheduler = {
    schedule(callback, timeoutMs) {
      const id = ++nextId;
      timers.set(id, { dueAt: now + timeoutMs, callback });
      return id;
    },
    cancel(handle) {
      timers.delete(handle as number);
    },
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [id, timer] of [...timers]) {
      if (timer.dueAt <= now) {
        timers.delete(id);
        timer.callback();
      }
    }
  };
  return { scheduler, advance, pending: () => timers.size };
}

it("hidden wake tracker fires once only when returning visible after more than 30s hidden", () => {
  let clock = 1_000;
  let wakes = 0;
  const tracker = createHiddenWakeTracker({
    now: () => clock,
    onWake: () => { wakes += 1; },
  });

  // Exactly 30s hidden does not fire; > 30s fires once.
  tracker.onVisibilityChange(true);
  clock += HIDDEN_WAKE_THRESHOLD_MS;
  expect(tracker.onVisibilityChange(false)).toBe(false);
  expect(wakes).toBe(0);

  tracker.onVisibilityChange(true);
  clock += HIDDEN_WAKE_THRESHOLD_MS + 1;
  expect(tracker.onVisibilityChange(false)).toBe(true);
  expect(wakes).toBe(1);

  // Repeated visible events without a new hide do not double-fire.
  expect(tracker.onVisibilityChange(false)).toBe(false);
  expect(wakes).toBe(1);
});

it("staggered wake opens 2 rails at a time with visible peer first, skips healthy peers, and releases stuck slots", () => {
  const clock = createFakeScheduler();
  const started: string[] = [];
  const healthy = new Set(["p3"]);
  const wake = createStaggeredPeerWake({
    concurrency: 2,
    scheduler: clock.scheduler,
    wakeOne: (peerId) => {
      started.push(peerId);
      return !healthy.has(peerId);
    },
  });

  // 6 peers with p5 visible -> opens [p5, p1] first (2 at a time, visible peer first).
  wake.enqueue(["p1", "p2", "p3", "p4", "p5", "p6"], "p5");
  expect(started).toEqual(["p5", "p1"]);

  // Duplicate wake signals while in-flight coalesce with zero extra starts.
  wake.enqueue(["p1", "p2", "p3", "p4", "p5", "p6"], "p5");
  expect(started).toEqual(["p5", "p1"]);

  // Settling p5 advances to p2.
  wake.settle("p5");
  expect(started).toEqual(["p5", "p1", "p2"]);

  // Settling p1 checks p3 (healthy no-op, 0 slots) and immediately starts p4.
  wake.settle("p1");
  expect(started).toEqual(["p5", "p1", "p2", "p3", "p4"]);

  // Bounded slot timeout frees stuck p2/p4 and advances to p6.
  clock.advance(PEER_WAKE_SLOT_TIMEOUT_MS);
  expect(started).toEqual(["p5", "p1", "p2", "p3", "p4", "p6"]);

  wake.dispose();
  expect(clock.pending()).toBe(0);
});

it("coalesced wake starts synchronously when idle, joins same-tick bursts, and runs one trailing refresh for mid-flight authoritative events", async () => {
  const state = { runs: 0, release: null as (() => void) | null };
  const wake = createCoalescedWake(async () => {
    state.runs += 1;
    await new Promise<void>(resolve => { state.release = resolve; });
  });

  // Idle trigger starts run() synchronously; same-tick burst joins into 1 run.
  const p1 = wake.trigger();
  expect(state.runs).toBe(1);
  expect(wake.isRunning()).toBe(true);
  const p2 = wake.trigger();
  const p3 = wake.triggerAuthoritative();
  expect(p1).toBe(p2);
  expect(p2).toBe(p3);
  await Promise.resolve();
  expect(state.runs).toBe(1);

  // Live mesh-state-changed events arriving on a later tick while in flight coalesce into 1 trailing rerun.
  void wake.triggerAuthoritative();
  void wake.triggerAuthoritative();
  state.release?.();
  await Promise.resolve();
  await Promise.resolve();
  expect(state.runs).toBe(2);
  expect(wake.isRunning()).toBe(true);

  state.release?.();
  await p1;
  expect(state.runs).toBe(2);
  expect(wake.isRunning()).toBe(false);

  // Next wake after completion starts a fresh run synchronously.
  const p4 = wake.triggerAuthoritative();
  expect(state.runs).toBe(3);
  state.release?.();
  await p4;
});

it("coalesced wake handles re-entrant triggers, sync throw, failed run with trailing read, and two-tick burst", async () => {
  // 1. Re-entrant trigger() and triggerAuthoritative() inside run()'s synchronous prologue never start two concurrent reads.
  const reentrant = { runs: 0, runningInside: false, release: null as (() => void) | null };
  const reentrantWake = createCoalescedWake(async () => {
    reentrant.runs += 1;
    reentrant.runningInside = reentrantWake.isRunning();
    void reentrantWake.trigger();
    void reentrantWake.triggerAuthoritative();
    await new Promise<void>(resolve => { reentrant.release = resolve; });
  });
  const rp = reentrantWake.trigger();
  expect(reentrant.runs).toBe(1);
  expect(reentrant.runningInside).toBe(true);
  reentrant.release?.();
  await rp;
  expect(reentrant.runs).toBe(1);
  expect(reentrantWake.isRunning()).toBe(false);

  // 2. Sync throw clears inFlight without locking, and its queued microtask does not spoil a later same-tick run's burst.
  const syncFail = { shouldThrow: true, runs: 0, release: null as (() => void) | null };
  const syncFailWake = createCoalescedWake(() => {
    syncFail.runs += 1;
    if (syncFail.shouldThrow) throw new Error("sync boom");
    return new Promise<void>(resolve => { syncFail.release = resolve; });
  });
  const failed = syncFailWake.trigger();
  expect(syncFailWake.isRunning()).toBe(false);
  let caught: unknown;
  try { await failed; } catch (error) { caught = error; }
  expect(caught instanceof Error && caught.message === "sync boom").toBe(true);

  syncFail.shouldThrow = false;
  const recovered = syncFailWake.trigger();
  // Same-tick burst right after recovery joins without queuing a duplicate trailing run.
  const joined = syncFailWake.triggerAuthoritative();
  expect(joined).toBe(recovered);
  expect(syncFail.runs).toBe(2);
  syncFail.release?.();
  await recovered;
  expect(syncFail.runs).toBe(2);

  // 3. Async rejection with a queued trailing authoritative read still executes the trailing read and resolves.
  const trailing = { runs: 0, failFirst: true, rejectFirst: null as ((e: Error) => void) | null, releaseSecond: null as (() => void) | null };
  const trailingWake = createCoalescedWake(async () => {
    trailing.runs += 1;
    if (trailing.failFirst) {
      trailing.failFirst = false;
      await new Promise<void>((_resolve, reject) => { trailing.rejectFirst = reject; });
      return;
    }
    await new Promise<void>(resolve => { trailing.releaseSecond = resolve; });
  });
  // Two-tick burst: tick 1 starts synchronously; tick 2 trigger() joins while triggerAuthoritative() queues 1 trailing run.
  const tp = trailingWake.trigger();
  expect(trailing.runs).toBe(1);
  await Promise.resolve();
  expect(trailingWake.trigger()).toBe(tp);
  expect(trailingWake.triggerAuthoritative()).toBe(tp);
  trailing.rejectFirst?.(new Error("transient fail"));
  await Promise.resolve();
  await Promise.resolve();
  expect(trailing.runs).toBe(2);
  expect(trailingWake.isRunning()).toBe(true);
  trailing.releaseSecond?.();
  await tp;
  expect(trailing.runs).toBe(2);
  expect(trailingWake.isRunning()).toBe(false);
});

void finish();
