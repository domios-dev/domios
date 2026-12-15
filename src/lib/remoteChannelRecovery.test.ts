import { describe, expect, finish, it } from "../test/standaloneTest";
import {
  createRemoteChannelRecovery,
  streamResponseFailureReason,
  createSilenceDeadline,
  parkStalledConnection,
  type SilenceDeadlineScheduler,
} from "./remoteChannelRecovery";
import type { RemoteTransportAvailability, RemoteTransportChannel } from "./remoteTabTransportState";

const advanced = (prev: number | null, next: number): boolean => prev === null || next > prev;

function build() {
  const emitted: Array<{ channel: RemoteTransportChannel; availability: RemoteTransportAvailability }> = [];
  const recovery = createRemoteChannelRecovery<number>({
    channel: "output",
    advanced,
    onAvailability: (channel, availability) => emitted.push({ channel, availability }),
  });
  return { recovery, emitted };
}

function manualScheduler() {
  let nextHandle = 0;
  const callbacks = new Map<number, () => void>();
  const scheduler: SilenceDeadlineScheduler = {
    schedule(callback) {
      nextHandle += 1;
      callbacks.set(nextHandle, callback);
      return nextHandle;
    },
    cancel(handle) {
      callbacks.delete(handle as number);
    },
  };
  return {
    scheduler,
    pending: () => callbacks.size,
    fire() {
      const queued = [...callbacks.values()];
      callbacks.clear();
      queued.forEach((callback) => callback());
    },
  };
}

describe("remote channel recovery", () => {
  it("stale generation isolation", () => {
    const { recovery, emitted } = build();
    const first = recovery.beginConnection();
    expect(recovery.noteProgress(first, 10)).toBe(true);
    expect(recovery.currentCursor()).toBe(10);
    expect(recovery.availability()).toBe("available");

    const second = recovery.beginConnection();
    expect(second).toBe(first + 1);

    // A callback tagged with the superseded generation must not mutate cursor or state.
    expect(recovery.noteProgress(first, 999)).toBe(false);
    expect(recovery.currentCursor()).toBe(10);
    expect(recovery.handleStreamEnd(first, "error")).toBe("stale");
    expect(recovery.availability()).toBe("available");
    // Only the current generation drives real progress.
    expect(recovery.noteProgress(second, 20)).toBe(true);
    expect(recovery.currentCursor()).toBe(20);
    // No transition ever left 'available' here, so neither the live nor the stale
    // callbacks emitted anything — stale generations never touch availability.
    expect(emitted).toEqual([]);
  });

  it("maps HTTP 400 refusal to unavailable and waits for an explicit recovery signal", () => {
    const { recovery, emitted } = build();
    const generation = recovery.beginConnection();
    expect(recovery.handleStreamEnd(generation, streamResponseFailureReason(400))).toBe("wait");
    expect(recovery.availability()).toBe("unavailable");
    expect(recovery.isAwaitingSignal()).toBe(true);
    expect(emitted).toEqual([{ channel: "output", availability: "unavailable" }]);
    expect(recovery.signal()).toBe("reconnect");
    expect(recovery.noteProgress(recovery.beginConnection(), 1)).toBe(true);
    expect(recovery.availability()).toBe("available");
    expect(streamResponseFailureReason(502)).toBe("error");
  });

  it("zero-progress clean EOF does not busy-reconnect", () => {
    const { recovery, emitted } = build();
    const gen = recovery.beginConnection();
    // No frame arrived: a clean EOF here must NOT auto-reconnect (no busy-loop).
    expect(recovery.handleStreamEnd(gen, "eof")).toBe("wait");
    expect(recovery.isAwaitingSignal()).toBe(true);
    expect(recovery.availability()).toBe("reconnecting");
    expect(emitted).toEqual([{ channel: "output", availability: "reconnecting" }]);
    // Only an explicit external signal resumes the channel.
    expect(recovery.signal()).toBe("reconnect");
    expect(recovery.isAwaitingSignal()).toBe(false);
  });

  it("clean EOF with progress re-arms on every stream end", () => {
    const { recovery } = build();
    const g1 = recovery.beginConnection();
    recovery.noteProgress(g1, 5);
    expect(recovery.handleStreamEnd(g1, "eof")).toBe("reconnect");
    // Re-arm: a second progress-making stream end reconnects again (never one-shot).
    const g2 = recovery.beginConnection();
    recovery.noteProgress(g2, 12);
    expect(recovery.handleStreamEnd(g2, "eof")).toBe("reconnect");
    expect(recovery.currentCursor()).toBe(12);
  });

  it("connection error waits for a signal even after progress", () => {
    const { recovery } = build();
    const gen = recovery.beginConnection();
    recovery.noteProgress(gen, 7);
    expect(recovery.handleStreamEnd(gen, "error")).toBe("wait");
    expect(recovery.isAwaitingSignal()).toBe(true);
    expect(recovery.availability()).toBe("reconnecting");
  });

  it("suppresses duplicate and regressed cursors", () => {
    const { recovery } = build();
    const gen = recovery.beginConnection();
    expect(recovery.noteProgress(gen, 30)).toBe(true);
    expect(recovery.noteProgress(gen, 30)).toBe(false);
    expect(recovery.noteProgress(gen, 20)).toBe(false);
    expect(recovery.currentCursor()).toBe(30);
  });

  it("drops all callbacks after dispose", () => {
    const { recovery } = build();
    const gen = recovery.beginConnection();
    recovery.dispose();
    expect(recovery.isCurrent(gen)).toBe(false);
    expect(recovery.noteProgress(gen, 100)).toBe(false);
    expect(recovery.handleStreamEnd(gen, "eof")).toBe("stale");
    expect(recovery.signal()).toBe("stale");
  });

  it("parkStalledConnection parks + aborts the current generation, no-ops otherwise", () => {
    const { recovery } = build();
    const gen = recovery.beginConnection();

    // Current generation -> park (awaiting signal) and tear down the socket.
    const silent = new AbortController();
    expect(parkStalledConnection(recovery, gen, silent)).toBe(true);
    expect(silent.signal.aborted).toBe(true);
    expect(recovery.isAwaitingSignal()).toBe(true);

    // Superseded generation -> no-op.
    const next = recovery.beginConnection();
    expect(next).toBe(gen + 1);
    const stale = new AbortController();
    expect(parkStalledConnection(recovery, gen, stale)).toBe(false);
    expect(stale.signal.aborted).toBe(false);
  });

  it("silence deadline parks after silence; re-arm resets it and clear cancels it", () => {
    {
      const { recovery } = build();
      const gen = recovery.beginConnection();
      const ctl = new AbortController();
      const clock = manualScheduler();
      const deadline = createSilenceDeadline(recovery, gen, ctl, 5, clock.scheduler);
      deadline.arm();
      expect(clock.pending()).toBe(1);
      clock.fire();
      expect(ctl.signal.aborted).toBe(true);
      expect(recovery.isAwaitingSignal()).toBe(true);
    }
    {
      const { recovery } = build();
      const gen = recovery.beginConnection();
      const ctl = new AbortController();
      const clock = manualScheduler();
      const deadline = createSilenceDeadline(recovery, gen, ctl, 30, clock.scheduler);
      deadline.arm();
      deadline.arm();
      deadline.arm();
      expect(clock.pending()).toBe(1);
      expect(ctl.signal.aborted).toBe(false);
      deadline.clear();
      expect(clock.pending()).toBe(0);
      clock.fire();
      expect(ctl.signal.aborted).toBe(false);
    }
  });

  it("clock-backed silence deadline avoids per-byte timer churn and still parks at lastActivityAt + timeoutMs", () => {
    const { recovery } = build();
    const gen = recovery.beginConnection();
    const ctl = new AbortController();
    let now = 1_000;
    let schedules = 0;
    let cancels = 0;
    let nextDelay = -1;
    let callback: (() => void) | null = null;
    const scheduler: SilenceDeadlineScheduler = {
      now: () => now,
      schedule(cb, ms) {
        schedules += 1;
        nextDelay = ms;
        callback = cb;
        return schedules;
      },
      cancel() {
        cancels += 1;
        callback = null;
      },
    };
    const deadline = createSilenceDeadline(recovery, gen, ctl, 30_000, scheduler);
    deadline.arm();
    expect(schedules).toBe(1);
    expect(nextDelay).toBe(30_000);

    // 50 activity ticks over 20s schedule zero additional timers.
    for (let i = 0; i < 50; i++) {
      now += 400;
      deadline.arm();
    }
    expect(schedules).toBe(1);
    expect(cancels).toBe(0);

    // First timer fires at t = 31_000 (10s after last activity at 21_000): re-arms for remaining 20s.
    now = 31_000;
    callback!();
    expect(ctl.signal.aborted).toBe(false);
    expect(schedules).toBe(2);
    expect(nextDelay).toBe(20_000);

    // Second timer fires at exact 51_000 (lastActivityAt 21_000 + 30_000): parks and aborts.
    now = 51_000;
    callback!();
    expect(ctl.signal.aborted).toBe(true);
    expect(recovery.isAwaitingSignal()).toBe(true);
  });
});

finish();
