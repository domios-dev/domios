import { emitReplacedSessionTasks } from "./backgroundTasks.mjs";
import { extractMsgSessionId } from "./messages.mjs";
import { makeRpcNotification } from "./protocol.mjs";

// A failure of the ending turn is told once, with its end on the old thread.
const TURN_TROUBLE = new Set(["error", "api/retry"]);
const RESET_COMMAND = /^\s*\/(?:clear|new|reset)(?:\s|$)/i;

export function isResetCommand(text) {
  return typeof text === "string" && RESET_COMMAND.test(text);
}

/**
 * Follows Claude's own signal that it dropped the conversation and went on in a new session. Only the
 * init right after that signal may name the new session; any other foreign id stays foreign.
 */
export function createConversationReset({ session, emit, turnId, endsWithTurn }) {
  let announced = false;
  let previousId = null;
  let deferred = null;

  const announce = (outcome = {}) => {
    emit(makeRpcNotification("session/replaced", {
      threadId: previousId, newThreadId: session.sessionId, turnId, status: "completed", ...outcome,
    }));
    emitReplacedSessionTasks(emit, session);
  };

  return {
    /** The thread this turn was sent on, once Claude has left it. */
    previousId: () => previousId,
    /** True when `msg` moved the session to a new id. */
    observe(msg) {
      const id = extractMsgSessionId(msg);
      if (msg?.type === "conversation_reset") {
        if (session && id === session.sessionId) announced = true;
        return false;
      }
      if (!announced || msg?.type !== "system" || msg.subtype !== "init" || !id) return false;
      announced = false;
      if (id === session.sessionId) return false;
      previousId = session.sessionId;
      Object.assign(session, {
        sessionId: id, persisted: true, identityPinned: true, promptCache: null, childOrdinal: 0,
      });
      session.knownChildren.clear();
      if (endsWithTurn) {
        deferred = [];
      } else {
        announce();
        emit(makeRpcNotification("turn/started", { threadId: id, turnId }));
      }
      return true;
    },
    /** The old thread ends with this turn, so what belongs to the new one waits until it is announced. */
    emit(notification) {
      if (!deferred) emit(notification);
      else if (notification.method === "user/delivered") {
        emit({ ...notification, params: { ...notification.params, threadId: previousId } });
      } else if (!TURN_TROUBLE.has(notification.method)) deferred.push(notification);
    },
    /** True when the replaced thread took the place of an ordinary turn end. */
    finish(outcome) {
      if (!deferred) return false;
      const waiting = deferred;
      deferred = null;
      announce(outcome);
      for (const notification of waiting) emit(notification);
      return true;
    },
  };
}
