export interface FrameScheduler {
  request: (callback: () => void) => number;
  cancel: (handle: number) => void;
  setTimer?: (callback: () => void, delayMs: number) => number;
  clearTimer?: (handle: number) => void;
  scheduleMicrotask?: (callback: () => void) => void;
  scheduleAfterFrame?: (callback: () => void) => void;
  now?: () => number;
  isHidden?: () => boolean;
}

/** Cap cooldown so an anomalous GC or debugger pause never stalls streaming for seconds. */
const MAX_COOLDOWN_MS = 500;
/** If a streamed chunk arrives within one frame of a key or tap, yield the current frame so input paints first. */
const INPUT_PAINT_WINDOW_MS = 16;

function defaultScheduleAfterFrame(callback: () => void): void {
  if (typeof MessageChannel === "function") {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.onmessage = null;
      channel.port1.close();
      channel.port2.close();
      callback();
    };
    channel.port2.postMessage(null);
  }
}

export function frameNotifications(notify: (key: string) => void, scheduler: FrameScheduler) {
  const now = scheduler.now ?? (() => (typeof performance !== "undefined" ? performance.now() : Date.now()));
  const setTimer = scheduler.setTimer ?? ((cb, ms) => globalThis.setTimeout(cb, ms) as unknown as number);
  const clearTimer = scheduler.clearTimer ?? ((handle) => globalThis.clearTimeout(handle as unknown as ReturnType<typeof setTimeout>));
  const scheduleMicrotask = scheduler.scheduleMicrotask ?? ((cb) => queueMicrotask(cb));
  const scheduleAfterFrame = scheduler.scheduleAfterFrame ?? (scheduler.now ? undefined : defaultScheduleAfterFrame);
  const isHidden = scheduler.isHidden ?? (() => false);

  const pending = new Set<string>();
  let frameHandle: number | null = null;
  let timerHandle: number | null = null;
  let nextAllowedAt = 0;
  let lastInputAt = -Infinity;
  let yieldInputFrame = false;
  let generation = 0;

  const cancelScheduled = () => {
    if (frameHandle !== null) {
      scheduler.cancel(frameHandle);
      frameHandle = null;
    }
    if (timerHandle !== null) {
      clearTimer(timerHandle);
      timerHandle = null;
    }
  };

  const applyCooldown = (start: number, end: number) => {
    const cost = Math.min(MAX_COOLDOWN_MS, Math.max(0, end - start));
    const allowed = end + cost;
    if (allowed > nextAllowedAt) nextAllowedAt = allowed;
    if (frameHandle !== null && nextAllowedAt > now()) {
      scheduler.cancel(frameHandle);
      frameHandle = null;
      schedule();
    }
  };

  const deliverAll = (measureDutyCycle: boolean) => {
    const keys = [...pending];
    pending.clear();
    if (keys.length === 0) return;
    const gen = generation;
    const start = measureDutyCycle ? now() : 0;
    for (const key of keys) notify(key);
    if (measureDutyCycle) {
      applyCooldown(start, now());
      // React 18+ flushes useSyncExternalStore commits in a microtask after notify() returns,
      // and the browser runs style/layout/paint before the next macrotask.
      scheduleMicrotask(() => {
        if (gen !== generation) return;
        applyCooldown(start, now());
      });
      scheduleAfterFrame?.(() => {
        if (gen !== generation) return;
        applyCooldown(start, now());
      });
    }
  };

  const onFrame = () => {
    frameHandle = null;
    if (pending.size === 0) return;
    if (isHidden()) {
      yieldInputFrame = false;
      deliverAll(false);
      return;
    }
    if (yieldInputFrame) {
      yieldInputFrame = false;
      schedule();
      return;
    }
    const remaining = nextAllowedAt - now();
    if (remaining > 0) {
      schedule();
      return;
    }
    deliverAll(true);
  };

  const onCooldown = () => {
    timerHandle = null;
    if (pending.size === 0) return;
    if (isHidden()) {
      yieldInputFrame = false;
      deliverAll(false);
      return;
    }
    schedule();
  };

  const schedule = () => {
    if (pending.size === 0 || frameHandle !== null || timerHandle !== null) return;
    const remaining = nextAllowedAt - now();
    if (remaining > 0) {
      timerHandle = setTimer(onCooldown, Math.ceil(remaining));
      return;
    }
    frameHandle = scheduler.request(onFrame);
  };

  const remove = (key: string) => {
    pending.delete(key);
    if (pending.size === 0) {
      cancelScheduled();
      yieldInputFrame = false;
    }
  };

  return {
    enqueue(key: string) {
      if (isHidden()) {
        remove(key);
        notify(key);
        return;
      }
      if (pending.size === 0 && now() - lastInputAt < INPUT_PAINT_WINDOW_MS) {
        yieldInputFrame = true;
      }
      pending.add(key);
      schedule();
    },
    immediate(key: string) {
      remove(key);
      notify(key);
    },
    flush(key: string) {
      if (!pending.has(key)) return;
      remove(key);
      notify(key);
    },
    flushAll() {
      cancelScheduled();
      yieldInputFrame = false;
      deliverAll(false);
    },
    deferForInteraction() {
      lastInputAt = now();
      if (pending.size > 0 || frameHandle !== null || timerHandle !== null) {
        yieldInputFrame = true;
      }
    },
    remove,
    clear() {
      generation++;
      pending.clear();
      cancelScheduled();
      nextAllowedAt = 0;
      lastInputAt = -Infinity;
      yieldInputFrame = false;
    },
  };
}
