export const PEER_WAKE_EVENT = "codeterm-peer-wake";
export const HIDDEN_WAKE_THRESHOLD_MS = 30_000;
export const PEER_WAKE_CONCURRENCY = 2;
export const PEER_WAKE_SLOT_TIMEOUT_MS = 3_000;

export interface WakeScheduler {
  schedule(callback: () => void, timeoutMs: number): unknown;
  cancel(handle: unknown): void;
}

const defaultWakeScheduler: WakeScheduler = {
  schedule(callback, timeoutMs) {
    const timer = setTimeout(callback, timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    return timer;
  },
  cancel(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export interface HiddenWakeTrackerOptions {
  now?: () => number;
  thresholdMs?: number;
  onWake: () => void;
}

export interface HiddenWakeTracker {
  onVisibilityChange(hidden: boolean): boolean;
  reset(): void;
}

/** Fires one wake when a page returns visible after being hidden longer than `thresholdMs` (30s). */
export function createHiddenWakeTracker(options: HiddenWakeTrackerOptions): HiddenWakeTracker {
  const now = options.now ?? (() => Date.now());
  const thresholdMs = options.thresholdMs ?? HIDDEN_WAKE_THRESHOLD_MS;
  let hiddenSince: number | null = null;

  return {
    onVisibilityChange(hidden) {
      if (hidden) {
        if (hiddenSince === null) hiddenSince = now();
        return false;
      }
      if (hiddenSince === null) return false;
      const elapsed = now() - hiddenSince;
      hiddenSince = null;
      if (elapsed > thresholdMs) {
        options.onWake();
        return true;
      }
      return false;
    },
    reset() {
      hiddenSince = null;
    },
  };
}

export interface StaggeredPeerWakeOptions {
  concurrency?: number;
  slotTimeoutMs?: number;
  scheduler?: WakeScheduler;
  /** Returns true when a reconnect actually started (occupies a slot until settled), false if no-op. */
  wakeOne: (peerId: string) => boolean;
}

export interface StaggeredPeerWake {
  enqueue(peerIds: Iterable<string>, prioritizedPeerId?: string | null): void;
  settle(peerId: string): void;
  remove(peerId: string): void;
  dispose(): void;
}

/** Bounds concurrent wake-resumed peer rails (default 2 at a time), prioritizing the visible peer first. */
export function createStaggeredPeerWake(options: StaggeredPeerWakeOptions): StaggeredPeerWake {
  const concurrency = Math.max(1, options.concurrency ?? PEER_WAKE_CONCURRENCY);
  const slotTimeoutMs = options.slotTimeoutMs ?? PEER_WAKE_SLOT_TIMEOUT_MS;
  const scheduler = options.scheduler ?? defaultWakeScheduler;
  const inFlight = new Map<string, unknown>();
  const queue: string[] = [];
  let disposed = false;

  const cancelSlot = (peerId: string): boolean => {
    if (!inFlight.has(peerId)) return false;
    const timer = inFlight.get(peerId);
    inFlight.delete(peerId);
    scheduler.cancel(timer);
    return true;
  };

  const pump = () => {
    if (disposed) return;
    while (inFlight.size < concurrency && queue.length > 0) {
      const peerId = queue.shift()!;
      if (inFlight.has(peerId)) continue;
      if (!options.wakeOne(peerId)) continue;
      const timer = scheduler.schedule(() => {
        if (disposed || !inFlight.has(peerId)) return;
        inFlight.delete(peerId);
        pump();
      }, slotTimeoutMs);
      inFlight.set(peerId, timer);
    }
  };

  return {
    enqueue(peerIds, prioritizedPeerId) {
      if (disposed) return;
      const all = [...peerIds];
      const ordered: string[] = [];
      const seen = new Set<string>();
      if (prioritizedPeerId && all.includes(prioritizedPeerId)) {
        ordered.push(prioritizedPeerId);
        seen.add(prioritizedPeerId);
      }
      for (const peerId of all) {
        if (seen.has(peerId)) continue;
        seen.add(peerId);
        ordered.push(peerId);
      }
      for (const peerId of ordered) {
        if (inFlight.has(peerId)) continue;
        const existingIndex = queue.indexOf(peerId);
        if (peerId === prioritizedPeerId) {
          if (existingIndex >= 0) queue.splice(existingIndex, 1);
          queue.unshift(peerId);
        } else if (existingIndex < 0) {
          queue.push(peerId);
        }
      }
      pump();
    },
    settle(peerId) {
      if (cancelSlot(peerId)) pump();
    },
    remove(peerId) {
      const idx = queue.indexOf(peerId);
      if (idx >= 0) queue.splice(idx, 1);
      if (cancelSlot(peerId)) pump();
    },
    dispose() {
      disposed = true;
      for (const timer of inFlight.values()) scheduler.cancel(timer);
      inFlight.clear();
      queue.length = 0;
    },
  };
}

export interface CoalescedWake {
  /** Joins simultaneous or in-flight wake signals into one refresh. */
  trigger(): Promise<void>;
  /** Joins a queued pre-start burst, or schedules one trailing refresh if a fetch is already in flight. */
  triggerAuthoritative(): Promise<void>;
  isRunning(): boolean;
}

/** Joins simultaneous or overlapping wake triggers into one roster refresh, never dropping live changes mid-flight. */
export function createCoalescedWake(run: () => Promise<void> | void): CoalescedWake {
  let inFlight: Promise<void> | null = null;
  let burstActive = false;
  let burstToken = 0;
  let dirty = false;

  const launch = (): Promise<void> => {
    if (inFlight) return inFlight;
    dirty = false;
    burstActive = true;
    const token = ++burstToken;
    queueMicrotask(() => {
      if (burstToken === token) burstActive = false;
    });

    let resolveOuter!: () => void;
    let rejectOuter!: (error: unknown) => void;
    const current = new Promise<void>((resolve, reject) => {
      resolveOuter = resolve;
      rejectOuter = reject;
    });
    inFlight = current;

    const finish = (error?: { value: unknown }) => {
      if (inFlight === current) {
        inFlight = null;
        dirty = false;
      }
      if (error) rejectOuter(error.value);
      else resolveOuter();
    };

    const runStep = () => {
      dirty = false;
      let outcome: Promise<void> | void;
      try {
        outcome = run();
      } catch (value) {
        if (dirty) {
          runStep();
          return;
        }
        finish({ value });
        return;
      }
      Promise.resolve(outcome).then(
        () => {
          if (dirty) runStep();
          else finish();
        },
        (value: unknown) => {
          if (dirty) runStep();
          else finish({ value });
        },
      );
    };

    runStep();
    return current;
  };

  return {
    trigger() {
      return launch();
    },
    triggerAuthoritative() {
      if (inFlight) {
        if (!burstActive) dirty = true;
        return inFlight;
      }
      return launch();
    },
    isRunning: () => inFlight !== null,
  };
}
