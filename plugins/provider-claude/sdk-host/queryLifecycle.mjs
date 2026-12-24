export const QUERY_TEARDOWN_TIMEOUT_MS = 2_000;

export function withTimeout(promise, ms, label, signal) {
  let timer;
  let abort;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(`${label} timed out after ${ms}ms`), { timedOut: true })), ms);
      if (signal) {
        abort = () => reject(signal.reason);
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      }
    }),
  ]).finally(() => {
    clearTimeout(timer);
    if (abort) signal.removeEventListener("abort", abort);
  });
}

export async function teardownQueryHandle(iterator, queryHandle) {
  const ops = [];
  if (typeof iterator?.return === "function") {
    ops.push(Promise.resolve().then(() => iterator.return()).catch(() => {}));
  }
  if (typeof queryHandle?.close === "function") {
    ops.push(Promise.resolve().then(() => queryHandle.close()).catch(() => {}));
  }
  if (ops.length === 0) return;
  await withTimeout(Promise.allSettled(ops), QUERY_TEARDOWN_TIMEOUT_MS, "Query teardown").catch(() => {});
}
