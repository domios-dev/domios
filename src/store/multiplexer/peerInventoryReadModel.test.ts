import { expect, finish, it } from "../../test/standaloneTest";
import {
  createUnreachableRetryController,
  PEER_INVENTORY_TIMEOUT_MS,
  peerInventoryAttemptFailure,
  peerInventoryUnreachableDelayMs,
  runPeerInventoryRead,
  type PeerInventoryTimeoutScheduler,
} from "./peerInventoryReadModel";

function createFakeClock() {
  let now = 0;
  let nextId = 0;
  const timers = new Map<number, { dueAt: number; callback: () => void }>();
  const scheduler: PeerInventoryTimeoutScheduler = {
    schedule(callback, timeoutMs) {
      const id = ++nextId;
      timers.set(id, { dueAt: now + timeoutMs, callback });
      return id;
    },
    cancel(handle) {
      timers.delete(handle as number);
    },
  };
  const advance = async (ms: number) => {
    now += ms;
    for (const [id, timer] of [...timers]) {
      if (timer.dueAt <= now) {
        timers.delete(id);
        timer.callback();
      }
    }
    await Promise.resolve();
    await Promise.resolve();
  };
  return { scheduler, advance, pendingTimers: () => timers.size };
}

it("single 6s timeout aborts attempt 1, marks reconnecting, and recovers online on bounded retry", async () => {
  const clock = createFakeClock();
  const outer = new AbortController();
  const signals: AbortSignal[] = [];
  const statuses: string[] = [];

  const readPromise = runPeerInventoryRead({
    signal: outer.signal,
    scheduler: clock.scheduler,
    onRetry: (attempt) => {
      statuses.push(peerInventoryAttemptFailure(attempt).availability);
    },
    execute: (signal, attempt) => {
      signals.push(signal);
      if (attempt === 1) {
        return new Promise<string>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      return Promise.resolve("fresh-inventory");
    },
  });

  await Promise.resolve();
  expect(signals.length).toBe(1);
  expect(signals[0].aborted).toBe(false);

  await clock.advance(PEER_INVENTORY_TIMEOUT_MS - 1);
  expect(signals.length).toBe(1);
  expect(statuses).toEqual([]);

  await clock.advance(1);
  const result = await readPromise;
  expect(result).toBe("fresh-inventory");
  expect(signals.length).toBe(2);
  expect(signals[0].aborted).toBe(true);
  expect(signals[1].aborted).toBe(false);
  expect(statuses).toEqual(["reconnecting"]);
  expect(clock.pendingTimers()).toBe(0);
});

it("two consecutive misses report unreachable and stop after 2 bounded attempts", async () => {
  const clock = createFakeClock();
  const outer = new AbortController();
  const attempts: number[] = [];
  const statuses: string[] = [];

  const readPromise = runPeerInventoryRead({
    signal: outer.signal,
    scheduler: clock.scheduler,
    onRetry: (attempt) => {
      statuses.push(peerInventoryAttemptFailure(attempt).availability);
    },
    execute: (signal, attempt) => {
      attempts.push(attempt);
      return new Promise<string>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  });

  await Promise.resolve();
  await clock.advance(PEER_INVENTORY_TIMEOUT_MS);
  expect(attempts).toEqual([1, 2]);
  expect(statuses).toEqual(["reconnecting"]);

  let caught: unknown;
  await clock.advance(PEER_INVENTORY_TIMEOUT_MS);
  try {
    await readPromise;
  } catch (error) {
    caught = error;
  }
  expect(caught instanceof DOMException && caught.name === "TimeoutError").toBe(true);
  expect(attempts).toEqual([1, 2]);
  expect(peerInventoryAttemptFailure(2)).toEqual({ retry: false, availability: "unreachable" });
  expect(clock.pendingTimers()).toBe(0);
});

it("miss-success-miss resets attempts per read so the next single miss retries instead of going unreachable", async () => {
  const clock = createFakeClock();
  const runOnce = async (failFirst: boolean) => {
    const outer = new AbortController();
    const retries: number[] = [];
    const value = await runPeerInventoryRead({
      signal: outer.signal,
      scheduler: clock.scheduler,
      onRetry: (attempt) => retries.push(attempt),
      execute: async (_signal, attempt) => {
        if (failFirst && attempt === 1) throw new Error("transient relay drop");
        return `ok-attempt-${attempt}`;
      },
    });
    return { value, retries };
  };

  const first = await runOnce(true);
  const second = await runOnce(false);
  const third = await runOnce(true);

  expect(first).toEqual({ value: "ok-attempt-2", retries: [1] });
  expect(second).toEqual({ value: "ok-attempt-1", retries: [] });
  expect(third).toEqual({ value: "ok-attempt-2", retries: [1] });
});

it("outer abort (daemon offline or invalidation) cancels in-flight attempt with zero retries", async () => {
  const clock = createFakeClock();
  const outer = new AbortController();
  const observed = { attemptCount: 0, retries: 0, signals: [] as AbortSignal[] };

  const readPromise = runPeerInventoryRead({
    signal: outer.signal,
    scheduler: clock.scheduler,
    onRetry: () => { observed.retries += 1; },
    execute: (signal) => {
      observed.attemptCount += 1;
      observed.signals.push(signal);
      return new Promise<string>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  });

  await Promise.resolve();
  expect(observed.attemptCount).toBe(1);
  outer.abort(new DOMException("Peer offline", "AbortError"));

  let caught: unknown;
  try {
    await readPromise;
  } catch (error) {
    caught = error;
  }
  expect(observed.signals[0]?.aborted).toBe(true);
  expect(caught instanceof DOMException && caught.name === "AbortError").toBe(true);
  expect(observed.attemptCount).toBe(1);
  expect(observed.retries).toBe(0);
  expect(clock.pendingTimers()).toBe(0);
});

it("unreachable recovery retries with 15s, 30s, 60s, 60s pauses only while visible and resets on recovery", async () => {
  expect(peerInventoryUnreachableDelayMs(0)).toBe(15_000);
  expect(peerInventoryUnreachableDelayMs(1)).toBe(30_000);
  expect(peerInventoryUnreachableDelayMs(2)).toBe(60_000);
  expect(peerInventoryUnreachableDelayMs(5)).toBe(60_000);

  const clock = createFakeClock();
  const retried: string[] = [];
  const controller = createUnreachableRetryController({
    scheduler: clock.scheduler,
    isVisible: () => true,
    onRetry: (peerId) => retried.push(peerId),
  });

  // First unreachable -> 15s pause.
  controller.schedule("rog");
  await clock.advance(14_999);
  expect(retried).toEqual([]);
  await clock.advance(1);
  expect(retried).toEqual(["rog"]);

  // Second unreachable -> 30s pause; hiding cancels timer without losing step, showing re-arms 30s.
  controller.schedule("rog");
  await clock.advance(10_000);
  controller.setVisible(false);
  expect(clock.pendingTimers()).toBe(0);
  await clock.advance(60_000);
  expect(retried).toEqual(["rog"]);

  controller.setVisible(true);
  await clock.advance(29_999);
  expect(retried).toEqual(["rog"]);
  await clock.advance(1);
  expect(retried).toEqual(["rog", "rog"]);

  // Third and fourth unreachable -> 60s then 60s.
  controller.schedule("rog");
  await clock.advance(59_999);
  expect(retried.length).toBe(2);
  await clock.advance(1);
  expect(retried.length).toBe(3);

  controller.schedule("rog");
  await clock.advance(60_000);
  expect(retried.length).toBe(4);

  // Recovery clears attempts back to 15s for any future unreachable state.
  controller.clear("rog");
  controller.schedule("rog");
  await clock.advance(15_000);
  expect(retried.length).toBe(5);
  controller.dispose();
  expect(clock.pendingTimers()).toBe(0);
});

void finish();
