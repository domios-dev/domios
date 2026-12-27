export const PEER_INVENTORY_TIMEOUT_MS = 6_000;
export const PEER_INVENTORY_MAX_ATTEMPTS = 2;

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
