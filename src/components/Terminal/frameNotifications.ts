export interface FrameScheduler {
  request: (callback: () => void) => number;
  cancel: (handle: number) => void;
  setTimer?: (callback: () => void, delayMs: number) => number;
  clearTimer?: (handle: number) => void;
  scheduleMicrotask?: (callback: () => void) => void;
  scheduleAfterFrame?: (callback: () => void) => void;
  now?: () => number;
  isHidden?: () => boolean;
  /** When true, holds DOM notifications while hidden (0 rAF, 0 timers, 0 paints) until flushAll() on return. */
  holdWhenHidden?: boolean;
}

/** Cap cooldown so an anomalous GC or debugger pause never stalls streaming for seconds. */
const MAX_COOLDOWN_MS = 500;
/** Cap consecutive input-yield deferral per pending batch so continuous typing or a held key never starves streaming. */
const MAX_INPUT_DEFER_MS = 500;
/** Max window after a key/tap during which an unpainted frame may still be pending on a slow/throttled display. */
const MAX_INPUT_PAINT_WINDOW_MS = 100;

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
  const holdWhenHidden = scheduler.holdWhenHidden === true;

  const pending = new Set<string>();
  const nextFrame = new Set<string>();
  let frameHandle: number | null = null;
  let timerHandle: number | null = null;
  let postPaintPending = false;
  let postPaintSeq = 0;
  let nextAllowedAt = 0;
  let pendingSince: number | null = null;
  let lastInputAt = -Infinity;
  let lastFrameAt = -Infinity;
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
    if (postPaintPending) {
      postPaintPending = false;
      postPaintSeq++;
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
    nextFrame.clear();
    pendingSince = null;
    postPaintPending = false;
    postPaintSeq++;
    if (keys.length === 0) return;
    const gen = ++generation;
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

  const schedulePostPaintDelivery = () => {
    postPaintPending = true;
    const seq = ++postPaintSeq;
    const run = () => {
      if (seq !== postPaintSeq) return;
      postPaintPending = false;
      if (pending.size === 0) return;
      if (isHidden()) {
        yieldInputFrame = false;
        if (holdWhenHidden) return;
        deliverAll(false);
        return;
      }
      if (now() < nextAllowedAt) {
        schedule();
        return;
      }
      deliverAll(true);
    };
    if (scheduleAfterFrame) {
      scheduleAfterFrame(run);
    } else {
      timerHandle = setTimer(() => {
        timerHandle = null;
        run();
      }, 0);
    }
  };

  const onFrame = () => {
    frameHandle = null;
    lastFrameAt = now();
    if (pending.size === 0) return;
    if (isHidden()) {
      yieldInputFrame = false;
      if (holdWhenHidden) return;
      deliverAll(false);
      return;
    }
    if (nextFrame.size > 0 && (yieldInputFrame || now() < nextAllowedAt)) {
      const urgentKeys = [...nextFrame];
      nextFrame.clear();
      for (const key of urgentKeys) pending.delete(key);
      for (const key of urgentKeys) notify(key);
      if (pending.size > 0) schedule();
      else {
        pendingSince = null;
        yieldInputFrame = false;
      }
      return;
    }
    if (yieldInputFrame) {
      yieldInputFrame = false;
      const overdue = pendingSince !== null && now() - pendingSince >= MAX_INPUT_DEFER_MS;
      if (overdue && now() >= nextAllowedAt) {
        // Deferral bound reached: still yield this frame so the current key/tap paints first,
        // then deliver right after that paint finishes.
        schedulePostPaintDelivery();
        return;
      }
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
      if (holdWhenHidden) return;
      deliverAll(false);
      return;
    }
    schedule();
  };

  const schedule = () => {
    if (pending.size === 0 || frameHandle !== null || timerHandle !== null || postPaintPending) return;
    if (nextFrame.size > 0) {
      frameHandle = scheduler.request(onFrame);
      return;
    }
    const remaining = nextAllowedAt - now();
    if (remaining > 0) {
      timerHandle = setTimer(onCooldown, Math.ceil(remaining));
      return;
    }
    frameHandle = scheduler.request(onFrame);
  };

  const remove = (key: string) => {
    pending.delete(key);
    nextFrame.delete(key);
    if (pending.size === 0) {
      pendingSince = null;
      cancelScheduled();
      yieldInputFrame = false;
    }
  };

  return {
    enqueue(key: string) {
      if (isHidden()) {
        if (holdWhenHidden) {
          cancelScheduled();
          yieldInputFrame = false;
          pending.add(key);
          return;
        }
        remove(key);
        notify(key);
        return;
      }
      const timestamp = now();
      if (pending.size === 0) {
        pendingSince = timestamp;
        if (lastInputAt >= lastFrameAt && timestamp - lastInputAt < MAX_INPUT_PAINT_WINDOW_MS) {
          yieldInputFrame = true;
        }
      }
      pending.add(key);
      schedule();
    },
    enqueueNextFrame(key: string) {
      if (isHidden()) {
        if (holdWhenHidden) {
          cancelScheduled();
          yieldInputFrame = false;
          pending.add(key);
          nextFrame.add(key);
          return;
        }
        remove(key);
        notify(key);
        return;
      }
      if (pending.size === 0) pendingSince = now();
      pending.add(key);
      nextFrame.add(key);
      if (timerHandle !== null || postPaintPending) cancelScheduled();
      if (frameHandle === null) frameHandle = scheduler.request(onFrame);
    },
    immediate(key: string) {
      generation++;
      if (holdWhenHidden && isHidden()) {
        cancelScheduled();
        yieldInputFrame = false;
        pending.add(key);
        return;
      }
      remove(key);
      notify(key);
    },
    pause() {
      generation++;
      cancelScheduled();
      yieldInputFrame = false;
    },
    flush(key: string) {
      generation++;
      if (!pending.has(key)) return;
      remove(key);
      notify(key);
    },
    flushAll() {
      generation++;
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
      nextFrame.clear();
      pendingSince = null;
      cancelScheduled();
      nextAllowedAt = 0;
      lastInputAt = -Infinity;
      lastFrameAt = -Infinity;
      yieldInputFrame = false;
    },
  };
}
