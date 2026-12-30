import { withLinkedSignal } from "../../lib/abortLink";
import { REST_READ_TIMEOUT_MS } from "../../lib/restTimeoutPolicy";

export function readChatHistoryPage<T>(lifetime: AbortSignal, load: (signal: AbortSignal) => Promise<T>): Promise<T> {
  return withLinkedSignal([lifetime], async signal => {
    signal.throwIfAborted();
    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      // Native calls can ignore cancellation, so the reader must settle independently.
      return await Promise.race([aborted, Promise.resolve().then(() => {
        signal.throwIfAborted();
        return load(signal);
      })]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }, REST_READ_TIMEOUT_MS);
}
