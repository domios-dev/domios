import { emitFullSnapshot, emitSubagentIfApplicable, hasLiveBackgroundTasks } from "./backgroundTasks.mjs";
import { newRequestId, worksOn } from "./askPerson.mjs";
import { UUID_RE, extractMsgSessionId } from "./messages.mjs";
import { makeRpcNotification, makeRpcRequest } from "./protocol.mjs";

// A failure of the ending turn is told once, with its end on the old thread.
const TURN_TROUBLE = new Set(["error", "api/retry"]);
const TASK_REPORTS = new Set(["task_progress", "task_updated", "task_notification"]);
const RESET_COMMAND = /^\s*\/(?:clear|new|reset)(?:\s|$)/i;
const ANSWER_TIMEOUT_MS = 30_000;

export function isResetCommand(text) {
  return typeof text === "string" && RESET_COMMAND.test(text);
}

/** Work that goes on after a reset may still report under the conversation that started it. */
export function reportsEarlierWork(session, msg) {
  return msg?.type === "system" && TASK_REPORTS.has(msg.subtype)
    && session?.formerIds?.has(extractMsgSessionId(msg)) === true
    && [...session.backgroundTasks.tasks.values()].some((task) => [task.nativeTaskId, task.taskId].includes(msg.task_id));
}

/** Puts the move to the host and settles at once with its answer, before anything the host sends next. */
export function askToMove({ params, pendingControls, emit, onAnswer }) {
  return new Promise((resolve) => {
    const requestId = newRequestId("move");
    const settle = (refusal) => {
      clearTimeout(timer);
      pendingControls.delete(requestId);
      onAnswer(refusal);
      resolve();
    };
    const timer = setTimeout(() => settle("Domios did not confirm it in time."), ANSWER_TIMEOUT_MS);
    pendingControls.set(requestId, {
      kind: "move",
      timer,
      outlivesTurn: () => true,
      settleFromClient: (_result, error) => settle(error ? error.message || "Domios refused it." : null),
      cancel: (reason) => settle(reason),
    });
    emit(makeRpcRequest(requestId, "session/replaced", params));
  });
}

function moveSession(session, id) {
  const previous = session.sessionId;
  (session.formerIds ??= new Set()).add(previous);
  Object.assign(session, { sessionId: id, nextSessionId: null, persisted: true, identityPinned: true, promptCache: null });
  for (const [childId, child] of session.knownChildren) {
    // What a sub-agent wrote stays with the conversation that started it.
    if (worksOn(session, childId)) Object.assign(child, { parentThreadId: id, sessionId: child.sessionId ?? previous });
    else session.knownChildren.delete(childId);
  }
}

function emitCarriedWork(emit, session) {
  if (!hasLiveBackgroundTasks(session)) return;
  emitFullSnapshot(emit, session, session.sessionId, null, "session_replaced");
  for (const task of session.backgroundTasks.tasks.values()) {
    if (session.knownChildren.has(task.agentId || task.taskId)) emitSubagentIfApplicable(emit, session, session.sessionId, null, task);
  }
}

/**
 * Follows Claude's own signal that it dropped the conversation. The init right after it names the new
 * session (`new_conversation_id` does not), and the session moves there only when the host agreed.
 */
export function createConversationReset({ session, emit, turnId, endsWithTurn, ask, continuedTurnId, onMoved, onRefused }) {
  let announced = false;
  let asked = null;
  let previousId = null;
  let refused = false;
  let held = null;

  const move = (outcome) => {
    const next = session.nextSessionId;
    const from = session.sessionId;
    const params = { threadId: from, newThreadId: next, turnId, ...outcome };
    asked = ask(params, (refusal) => {
      const waiting = held ?? [];
      held = null;
      if (refusal) {
        refused = true;
        session.nextSessionId = null;
        onRefused(refusal);
        return;
      }
      previousId = from;
      moveSession(session, next);
      const turn = endsWithTurn ? null : continuedTurnId();
      onMoved(turn);
      if (turn) emit(makeRpcNotification("turn/started", { threadId: next, turnId: turn }));
      emitCarriedWork(emit, session);
      for (const frame of waiting) {
        const here = { ...frame.params };
        for (const key of ["threadId", "sessionId", "parentThreadId"]) if (here[key] === from) here[key] = next;
        if (turn && here.turnId === turnId) here.turnId = turn;
        emit({ ...frame, params: here });
      }
    });
    return asked;
  };

  return {
    /** The thread this turn was sent on, when that thread ended with it. */
    endedThread: () => (endsWithTurn ? previousId : null),
    hasMoved: () => previousId !== null,
    /** Settles once an open question about the move is answered. */
    settled: () => asked,
    observe(msg) {
      const id = extractMsgSessionId(msg);
      if (msg?.type === "conversation_reset") {
        if (id === session.sessionId && !session.nextSessionId) announced = true;
        return;
      }
      if (!announced || msg?.type !== "system" || msg.subtype !== "init") return;
      announced = false;
      if (!id || !UUID_RE.test(id) || id === session.sessionId) return;
      session.nextSessionId = id;
      held = [];
      if (!endsWithTurn) void move({ status: "completed" });
    },
    /** What belongs to the new thread waits until both sides are there. */
    emit(frame) {
      if (!held || (endsWithTurn && frame.method === "user/delivered")) emit(frame);
      else if (!endsWithTurn || !TURN_TROUBLE.has(frame.method)) held.push(frame);
    },
    /** True when the old thread's turn already ended with the move, so no other end may follow. */
    async finish(outcome) {
      if (asked) await asked;
      else if (session.nextSessionId) await move(outcome);
      return refused || (endsWithTurn && previousId !== null);
    },
  };
}
