export const PEER_INVENTORY_TIMEOUT_MS = 6_000;
export const PEER_INVENTORY_MAX_ATTEMPTS = 2;
export const PEER_INVENTORY_UNREACHABLE_BACKOFF_MS = [15_000, 30_000, 60_000] as const;

export function peerInventoryUnreachableDelayMs(attempt: number): number {
  const index = Math.min(Math.max(0, attempt), PEER_INVENTORY_UNREACHABLE_BACKOFF_MS.length - 1);
  return PEER_INVENTORY_UNREACHABLE_BACKOFF_MS[index];
}

export interface PeerInventoryTimeoutScheduler {
  schedule(callback: () => void, timeoutMs: number): unknown;
  cancel(handle: unknown): void;
}

const defaultScheduler: PeerInventoryTimeoutScheduler = {
  schedule(callback, timeoutMs) {
    const timer = setTimeout(callback, timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    return timer;
  },
  cancel(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export interface UnreachableRetryControllerOptions {
  onRetry: (peerId: string) => void;
  isVisible?: () => boolean;
  scheduler?: PeerInventoryTimeoutScheduler;
}

export interface UnreachableRetryController {
  schedule(peerId: string): void;
  pauseForRetry(peerId: string): void;
  clear(peerId: string): void;
  retain(keep: (peerId: string) => boolean): void;
  setVisible(visible: boolean): void;
  dispose(): void;
}

/** Growing retry cadence (15s, 30s, 60s, then 60s) for unreachable peer inventory while visible. */
export function createUnreachableRetryController(
  options: UnreachableRetryControllerOptions,
): UnreachableRetryController {
  const scheduler = options.scheduler ?? defaultScheduler;
  const entries = new Map<string, { attempts: number; timer: unknown | null }>();
  let visible = options.isVisible ? options.isVisible() : true;
  let disposed = false;

  const cancelEntryTimer = (entry: { timer: unknown | null }) => {
    if (entry.timer === null) return;
    scheduler.cancel(entry.timer);
    entry.timer = null;
  };

  const armEntry = (peerId: string, entry: { attempts: number; timer: unknown | null }) => {
    if (disposed || !visible || entry.timer !== null) return;
    const delayMs = peerInventoryUnreachableDelayMs(entry.attempts);
    entry.timer = scheduler.schedule(() => {
      entry.timer = null;
      if (disposed || !visible || entries.get(peerId) !== entry) return;
      entry.attempts += 1;
      options.onRetry(peerId);
    }, delayMs);
  };

  return {
    schedule(peerId) {
      if (disposed) return;
      let entry = entries.get(peerId);
      if (!entry) {
        entry = { attempts: 0, timer: null };
        entries.set(peerId, entry);
      } else {
        cancelEntryTimer(entry);
      }
      armEntry(peerId, entry);
    },
    pauseForRetry(peerId) {
      const entry = entries.get(peerId);
      if (entry) cancelEntryTimer(entry);
    },
    clear(peerId) {
      const entry = entries.get(peerId);
      if (!entry) return;
      cancelEntryTimer(entry);
      entries.delete(peerId);
    },
    retain(keep) {
      for (const [peerId, entry] of [...entries]) {
        if (keep(peerId)) continue;
        cancelEntryTimer(entry);
        entries.delete(peerId);
      }
    },
    setVisible(nextVisible) {
      if (disposed || visible === nextVisible) return;
      visible = nextVisible;
      if (!visible) {
        for (const entry of entries.values()) cancelEntryTimer(entry);
        return;
      }
      for (const [peerId, entry] of entries) armEntry(peerId, entry);
    },
    dispose() {
      disposed = true;
      for (const entry of entries.values()) cancelEntryTimer(entry);
      entries.clear();
    },
  };
}

export type PeerInventoryFailureDecision =
  | { retry: true; availability: "reconnecting" }
  | { retry: false; availability: "unreachable" };

export function peerInventoryAttemptFailure(
  attempt: number,
  maxAttempts = PEER_INVENTORY_MAX_ATTEMPTS,
): PeerInventoryFailureDecision {
  const boundedMax = Math.max(1, maxAttempts);
  return attempt < boundedMax
    ? { retry: true, availability: "reconnecting" }
    : { retry: false, availability: "unreachable" };
}

export interface RunPeerInventoryReadOptions<T> {
  execute: (signal: AbortSignal, attempt: number) => Promise<T>;
  signal: AbortSignal;
  timeoutMs?: number;
  maxAttempts?: number;
  scheduler?: PeerInventoryTimeoutScheduler;
  onRetry?: (attempt: number, error: unknown) => void;
}

function abortedError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Peer inventory read aborted", "AbortError");
}

export async function runPeerInventoryRead<T>(options: RunPeerInventoryReadOptions<T>): Promise<T> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? PEER_INVENTORY_MAX_ATTEMPTS);
  const timeoutMs = options.timeoutMs ?? PEER_INVENTORY_TIMEOUT_MS;
  const scheduler = options.scheduler ?? defaultScheduler;

  for (let attempt = 1; ; attempt += 1) {
    if (options.signal.aborted) throw abortedError(options.signal);
    const attemptController = new AbortController();
    const abortFromOuter = () => attemptController.abort(abortedError(options.signal));
    options.signal.addEventListener("abort", abortFromOuter, { once: true });
    const timer = scheduler.schedule(() => {
      attemptController.abort(new DOMException("Peer inventory timed out", "TimeoutError"));
    }, timeoutMs);
    try {
      const result = await options.execute(attemptController.signal, attempt);
      if (options.signal.aborted) throw abortedError(options.signal);
      return result;
    } catch (error) {
      if (options.signal.aborted) throw abortedError(options.signal);
      const decision = peerInventoryAttemptFailure(attempt, maxAttempts);
      if (!decision.retry) throw error;
      options.onRetry?.(attempt, error);
    } finally {
      scheduler.cancel(timer);
      options.signal.removeEventListener("abort", abortFromOuter);
    }
  }
}
