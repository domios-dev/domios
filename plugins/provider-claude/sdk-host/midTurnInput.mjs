import crypto from "node:crypto";

/** Without it the CLI can drop a queued message silently, and a turn waiting on it would never end. */
const LIFECYCLE_CAPABILITY = "msg_lifecycle_v1";
const OPEN_STATES = new Set(["queued", "started"]);
const CAPABILITY_TIMEOUT_MS = 5_000;

/**
 * Messages written into one running turn. The CLI reads them at its next tool boundary; one still
 * unread when the native turn ends is answered by a native turn of its own, which this turn owns too.
 */
export function createMidTurnInput({ capabilityTimeoutMs = CAPABILITY_TIMEOUT_MS } = {}) {
  const inputs = new Map();
  const waiters = new Set();
  let supported = null;
  let closed = false;
  let heldForUnread = false;

  const wake = () => {
    for (const resolve of waiters) resolve();
    waiters.clear();
  };
  const unread = () => [...inputs.values()].filter((input) => input.state === "unread");
  const drop = (uuid) => {
    const input = inputs.get(uuid);
    if (input?.state === "unread") input.state = "unconfirmed";
  };

  return {
    noteInit: (msg) => {
      if (Array.isArray(msg?.capabilities)) supported = msg.capabilities.includes(LIFECYCLE_CAPABILITY);
      else supported ??= false;
      wake();
    },
    /** Resolves true once this CLI proved it reports what happens to queued messages. */
    ready: async () => {
      if (supported === null && !closed) {
        let timer;
        await new Promise((resolve) => {
          waiters.add(resolve);
          timer = setTimeout(resolve, capabilityTimeoutMs);
        });
        clearTimeout(timer);
      }
      return supported === true && !closed;
    },
    write: (uuid, input, push) => {
      if (closed) return false;
      // Registered first: the CLI may read it and end the turn before anything else runs here.
      inputs.set(uuid, { ...input, state: "unread" });
      if (push()) return true;
      inputs.delete(uuid);
      return false;
    },
    /** Messages the CLI says it cancelled and that no echo ever confirmed. */
    cancelledUnread: (uuids) => uuids
      .filter((uuid) => inputs.has(uuid) && inputs.get(uuid).state !== "read")
      .map((uuid) => ({ uuid, sendId: inputs.get(uuid).sendId })),
    hasUnread: () => unread().length > 0,
    owns: (uuid) => inputs.has(uuid),
    /** The own-uuid echo: the only proof of delivery, accepted once. */
    read: (uuid) => {
      const input = inputs.get(uuid);
      if (!input || input.state === "read") return null;
      input.state = "read";
      const startsAnswer = heldForUnread;
      heldForUnread = false;
      return { ...input, startsAnswer };
    },
    /** True when the CLI dropped the last message an ended native turn was waiting for. */
    noteLifecycle: (msg) => {
      if (OPEN_STATES.has(msg?.state)) return false;
      drop(msg?.command_uuid);
      if (!heldForUnread || unread().length > 0) return false;
      heldForUnread = false;
      return true;
    },
    /** True when this native result also ends the turn: no written message is left unread. */
    settles: (answeredUuids) => {
      for (const uuid of answeredUuids) drop(uuid);
      heldForUnread = !closed && unread().length > 0;
      return !heldForUnread;
    },
    close: () => {
      closed = true;
      wake();
    },
  };
}

/** Writes one message into the running turn, or declines before any byte was written. */
export async function steerRunningTurn({ params, getTurn, session, buildMessage, describeAttachments, decline }) {
  const turn = getTurn();
  if (!turn || params.threadId !== session?.sessionId || params.turnId !== turn.turnId) {
    decline("The addressed Claude turn is not running");
  }
  const text = typeof params.prompt === "string" ? params.prompt : "";
  if (text.trimStart().startsWith("/")) decline("A command waits for the running turn to end");
  if (!(await turn.midTurn.ready()) || getTurn() !== turn) {
    decline("The running Claude turn takes no more input");
  }
  const attachments = Array.isArray(params.attachments) ? params.attachments : [];
  const uuid = crypto.randomUUID();
  const message = { ...buildMessage(text, attachments, uuid), priority: "next" };
  const sendId = typeof params.sendId === "string" ? params.sendId : "";
  const input = { sendId, userText: text, attachments: describeAttachments(attachments) };
  if (!turn.midTurn.write(uuid, input, () => turn.push(message))) {
    decline("The running Claude turn takes no more input");
  }
  return { threadId: session.sessionId, sendId, queued: true };
}
