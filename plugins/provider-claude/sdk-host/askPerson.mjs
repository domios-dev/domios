import { makeRpcNotification, makeRpcRequest } from "./protocol.mjs";

/**
 * Puts one request to the person and waits for exactly one outcome: their answer, Stop, a closed
 * session, or the time limit of a run with nobody to ask. `refused(cause, reason)` words the last three.
 */
export function askPerson({
  requestId, kind, method, params, signal, parseReply, refused, onAnswered = () => {},
  controller, getSession, isClosed, pendingControls, controlTimeoutMs, emit,
}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      controller.signal.removeEventListener("abort", onAbort);
      signal?.removeEventListener("abort", onAbort);
      clearTimeout(timer);
      pendingControls.delete(requestId);
      resolve(outcome);
    };
    const withdraw = (cause) => {
      const session = getSession();
      if (!isClosed() && session) {
        emit(makeRpcNotification("request/resolved", { threadId: session.sessionId, requestId, reason: cause }));
      }
      finish(refused(cause));
    };
    const onAbort = () => withdraw("aborted");
    // A person may take any time to answer; only a run with nobody to ask carries a limit.
    const timer = controlTimeoutMs == null ? undefined : setTimeout(() => withdraw("expired"), controlTimeoutMs);
    if (controller.signal.aborted || signal?.aborted) {
      finish(refused("aborted"));
      return;
    }
    controller.signal.addEventListener("abort", onAbort, { once: true });
    signal?.addEventListener("abort", onAbort, { once: true });
    pendingControls.set(requestId, {
      kind,
      timer,
      settleFromClient: (result, error) => {
        const outcome = parseReply(result, error);
        finish(outcome);
        onAnswered(outcome);
      },
      cancel: (reason) => finish(refused("cancelled", reason)),
    });
    emit(makeRpcRequest(requestId, method, params));
  });
}

export function newRequestId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
