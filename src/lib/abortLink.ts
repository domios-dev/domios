import { censusSignalLink } from "./fetchCensus";

interface AbortLink {
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  /** Detaches from every source; idempotent. The linked signal keeps its state. */
  release: () => void;
}

/**
 * Follows `sources` into one fresh signal until released.
 * Unlike AbortSignal.any, which WebKit keeps attached to a long-lived source, a released link leaves nothing behind.
 */
export function linkAbortSignals(sources: ReadonlyArray<AbortSignal | undefined>): AbortLink {
  const controller = new AbortController();
  const attached: AbortSignal[] = [];
  const forward = (event: Event) => controller.abort((event.target as AbortSignal).reason);
  const settled = censusSignalLink(controller.signal);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    for (const source of attached.splice(0)) source.removeEventListener("abort", forward);
    settled();
  };
  for (const source of sources) {
    if (!source) continue;
    if (source.aborted) { controller.abort(source.reason); break; }
    source.addEventListener("abort", forward, { once: true });
    attached.push(source);
  }
  if (controller.signal.aborted) release();
  return { controller, signal: controller.signal, release };
}

/** Runs `run` under one linked signal, optionally bounded by `timeoutMs`, and releases link and timer on every exit path. */
export async function withLinkedSignal<T>(
  sources: ReadonlyArray<AbortSignal | undefined>,
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs?: number,
): Promise<T> {
  const link = linkAbortSignals(sources);
  const timer = timeoutMs === undefined ? undefined
    : setTimeout(() => link.controller.abort(new DOMException("The operation timed out.", "TimeoutError")), timeoutMs);
  try {
    return await run(link.signal);
  } finally {
    clearTimeout(timer);
    link.release();
  }
}
