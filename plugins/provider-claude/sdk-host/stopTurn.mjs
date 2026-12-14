import { hasLiveBackgroundTasks, settleStoppedTasks } from "./backgroundTasks.mjs";
import { makeRpcNotification } from "./protocol.mjs";
import { withTimeout } from "./reusableQuery.mjs";
import { userMessagesSince } from "./transcriptWindow.mjs";

/** Not read is claimed only when the CLI cancelled the message and its transcript never recorded it. */
async function reportWithdrawn(active, receipt, { env, session, emit, isClosed }) {
  try {
    const answer = await Promise.race([receipt, active.midTurn.abandoned]);
    const cancelled = Array.isArray(answer?.cancelled) ? answer.cancelled : [];
    if (active.midTurn.noteCancelled(cancelled)) active.endHeldTurn?.();
    if (!(await active.midTurn.accounted())) return;
    const unread = active.midTurn.cancelledUnread(cancelled);
    if (unread.length === 0) return;
    const { sessionId } = session;
    // Messages are written in order, so the first one's mark covers them all.
    const { mark } = unread[0];
    const recorded = mark && await userMessagesSince(env, session, mark, unread.map(({ uuid }) => uuid));
    if (!recorded || isClosed()) return;
    for (const { uuid, sendId } of unread) {
      if (recorded.has(uuid)) continue;
      emit(makeRpcNotification("user/withdrawn", { threadId: sessionId, turnId: active.turnId, sendId }));
    }
  } catch {
    // Without this proof the message stays unconfirmed.
  }
}

export async function stopTurn(active, host) {
  active.midTurn.close();
  active.controller.abort();
  // The query outlives Stop, and a plain interrupt would let it run a still unread message.
  const cancelQueued = active.midTurn.hasUnread();
  // One that Claude could not take back any more is stopped as soon as it starts.
  if (cancelQueued) active.reusable.stopInputs(active.midTurn.unread());
  const receipt = Promise.resolve().then(() => active.query?.interrupt?.({ cancelQueued }));
  if (cancelQueued) active.withdrawal = reportWithdrawn(active, receipt, host);
  const interrupted = receipt.then(() => active.settled);
  try {
    await withTimeout(interrupted, host.settleTimeoutMs, "Claude interrupt");
  } catch {
    if (!host.isActive() || host.isClosed()) return;
    if (active.midTurn.waitsForUnread() && host.keepsQuery() && hasLiveBackgroundTasks(host.session)) {
      // Nothing is running, so closing Claude would only end the background work.
      active.midTurn.abandon();
      active.endHeldTurn();
      return;
    }
    const ended = settleStoppedTasks(host.session, host.emit, host.session?.sessionId, active.turnId, { includeBackground: true });
    active.stopNote = "Claude did not stop in time, so Domios closed its session."
      + (ended > 0 ? ` ${ended} background ${ended === 1 ? "task" : "tasks"} ended too.` : "");
    active.midTurn.abandon();
    host.closeQuery();
  }
}
