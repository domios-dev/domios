import { hasLiveBackgroundTasks, settleStoppedTasks } from "./backgroundTasks.mjs";
import { makeRpcNotification } from "./protocol.mjs";
import { withTimeout } from "./reusableQuery.mjs";
import { userMessagesSince } from "./transcriptWindow.mjs";

/** Tracks turns currently in async setup so Stop binds to them before `activeTurn` exists. */
export function createStartingTurns() {
  const pending = new Set();
  return {
    begin(params, sessionRef, { waitingForCompaction = false } = {}) {
      const turnId = typeof params?.turnId === "string" && params.turnId.trim()
        ? params.turnId.trim()
        : `turn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const sendId = typeof params?.sendId === "string" ? params.sendId : "";
      let resolveFinished;
      let resolveStopped;
      const entry = {
        turnId, sendId, sessionRef, stopped: false, waitingForCompaction, turn: null,
        finished: new Promise((resolve) => { resolveFinished = resolve; }),
        stopSignal: new Promise((resolve) => { resolveStopped = resolve; }),
        markStopped: () => { entry.stopped = true; resolveStopped(); },
        done: () => { pending.delete(entry); resolveStopped(); resolveFinished(); },
      };
      pending.add(entry);
      return entry;
    },
    hasUnblocked() { return [...pending].some((entry) => !entry.waitingForCompaction && !entry.stopped); },
    stopAll() { for (const entry of pending) entry.markStopped(); },
    markMatching(requestedTurnId) {
      const matching = [...pending].filter((entry) => !requestedTurnId || entry.turnId === requestedTurnId);
      for (const entry of matching) entry.markStopped();
      return matching;
    },
    async awaitMarked(matching, getActive) {
      if (matching.length === 0) return null;
      await Promise.all(matching.map((entry) => entry.finished));
      const promoted = matching.find((entry) => entry.turn && getActive() === entry.turn);
      return promoted ? { turn: promoted.turn } : { turnId: matching[0].turnId };
    },
  };
}

/** Tracks the turn's own prompt while Claude has not accepted it yet. */
export function createOwnPrompt({ uuid, sendId, mark, isAccepted, hasOutput = () => false }) {
  if (!uuid) return null;
  let cancelled = false;
  let withdrawn = false;
  return {
    unreadUuid: () => (!isAccepted() && !cancelled ? uuid : null),
    isWaitingUnread: () => !isAccepted() && !hasOutput() && !cancelled,
    noteCancelled: (uuids) => {
      if (isAccepted() || cancelled || !uuids.includes(uuid)) return false;
      cancelled = true;
      return true;
    },
    cancelledUnread: () => (cancelled && !isAccepted() && sendId
      ? { uuid, sendId, mark, isAccepted, markWithdrawn: () => { withdrawn = true; } }
      : null),
    isWithdrawn: () => withdrawn,
  };
}

/** Cancels a turn whose prompt never left the host, before any CLI query or write. */
export function cancelStartingTurn(starting, { emit, session, isClosed, revert = null }) {
  revert?.();
  const threadId = session?.sessionId || "";
  if (!isClosed() && session === starting.sessionRef && threadId) {
    if (starting.sendId) {
      emit(makeRpcNotification("user/withdrawn", { threadId, turnId: starting.turnId, sendId: starting.sendId }));
    }
    emit(makeRpcNotification("turn/completed", { threadId, turnId: starting.turnId, status: "interrupted" }));
  }
  return { turnId: starting.turnId, sendId: starting.sendId, threadId, withdrawn: true };
}

/** Sends a follow-up interrupt when a stopped input starts anyway, folding its receipt into withdrawal. */
export function stopStartedInput({ active, queryHandle, interruptActive, stopHost }) {
  if (active && !active.stopping) { void interruptActive().catch(() => {}); return; }
  const receipt = Promise.resolve(queryHandle.interrupt?.({ cancelQueued: true })).catch(() => undefined);
  if (active && (active.ownPrompt?.unreadUuid() || active.midTurn.hasUnread())) {
    const followUp = reportWithdrawn(active, receipt, stopHost(active));
    active.withdrawal = Promise.all([active.withdrawal, followUp]);
  }
}

/** Not read is claimed only when the CLI cancelled the message and its transcript never recorded it. */
export async function reportWithdrawn(active, receipt, { env, session, emit, isClosed }) {
  try {
    const answer = await Promise.race([receipt, active.midTurn.abandoned]);
    const cancelled = Array.isArray(answer?.cancelled) ? answer.cancelled : [];
    const midReleased = active.midTurn.noteCancelled(cancelled);
    const ownCancelled = active.ownPrompt?.noteCancelled(cancelled) === true;
    if (midReleased || (ownCancelled && !active.midTurn.hasUnread())) active.endHeldTurn?.();
    if (!(await active.midTurn.accounted())) return;
    const ownUnread = ownCancelled ? active.ownPrompt?.cancelledUnread() : null;
    const unread = [
      ...(ownUnread ? [ownUnread] : []),
      ...active.midTurn.cancelledUnread(cancelled),
    ];
    if (unread.length === 0) return;
    const { sessionId } = session;
    // Messages are written in order, so the first one's mark covers them all.
    const { mark } = unread[0];
    const recorded = mark && await userMessagesSince(env, session, mark, unread.map(({ uuid }) => uuid));
    if (!recorded || isClosed()) return;
    active.withdrawnUuids ??= new Set();
    for (const { uuid, sendId, isAccepted, markWithdrawn } of unread) {
      if (recorded.has(uuid) || isAccepted?.() || !sendId || active.withdrawnUuids.has(uuid)) continue;
      active.withdrawnUuids.add(uuid);
      markWithdrawn?.();
      emit(makeRpcNotification("user/withdrawn", { threadId: sessionId, turnId: active.turnId, sendId }));
    }
  } catch {
    // Without this proof the message stays unconfirmed.
  }
}

export async function interruptSessionTurn({
  params, getActive, getCompaction = () => null, startingTurns, session, cancelIdleTail, stopHost,
}) {
  const requestedTurnId = typeof params?.turnId === "string" && params.turnId.trim() ? params.turnId.trim() : null;
  let active = getActive();
  const matchingStarting = startingTurns.markMatching(requestedTurnId);
  if (!active) {
    const compaction = !requestedTurnId ? getCompaction() : null;
    if (compaction) {
      compaction.controller.abort("interrupted");
      await Promise.all([compaction.done, startingTurns.awaitMarked(matchingStarting, getActive)]);
      return { interrupted: true };
    }
    const stopped = await startingTurns.awaitMarked(matchingStarting, getActive);
    if (!stopped) {
      if (!hasLiveBackgroundTasks(session)) cancelIdleTail();
      return { interrupted: false };
    }
    if (!stopped.turn) return { interrupted: true, turnId: stopped.turnId };
    active = stopped.turn;
  } else if (requestedTurnId && active.turnId !== requestedTurnId && matchingStarting.length > 0) {
    const stopped = await startingTurns.awaitMarked(matchingStarting, getActive);
    if (!stopped?.turn) return { interrupted: true, turnId: stopped?.turnId ?? requestedTurnId };
    active = stopped.turn;
  }
  active.stopping ??= stopTurn(active, stopHost(active));
  await active.stopping;
  if (matchingStarting.length > 0) {
    const stopped = await startingTurns.awaitMarked(matchingStarting, getActive);
    if (stopped?.turn && stopped.turn !== active) {
      stopped.turn.stopping ??= stopTurn(stopped.turn, stopHost(stopped.turn));
      await stopped.turn.stopping;
    }
  }
  return { interrupted: true, turnId: active.turnId };
}

export async function stopTurn(active, host) {
  active.midTurn.close();
  active.controller.abort();
  const ownUuid = active.ownPrompt?.unreadUuid() ?? null;
  // The query outlives Stop, and a plain interrupt would let it run a still unread message.
  const unreadUuids = [...(ownUuid ? [ownUuid] : []), ...active.midTurn.unread()];
  const cancelQueued = unreadUuids.length > 0;
  // One that Claude could not take back any more is stopped as soon as it starts.
  if (cancelQueued) active.reusable.stopInputs(unreadUuids);
  const receipt = Promise.resolve().then(() => active.query?.interrupt?.({ cancelQueued }));
  if (cancelQueued) active.withdrawal = reportWithdrawn(active, receipt, host);
  const interrupted = receipt.then(() => active.settled);
  try {
    await withTimeout(interrupted, host.settleTimeoutMs, "Claude interrupt");
  } catch {
    if (!host.isActive() || host.isClosed()) return;
    const onlyWaitingForUnread = active.midTurn.waitsForUnread() || Boolean(active.ownPrompt?.isWaitingUnread());
    if (onlyWaitingForUnread && host.keepsQuery() && hasLiveBackgroundTasks(host.session)) {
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
