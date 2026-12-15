import crypto from "node:crypto";

/** Without it the CLI can drop a queued message silently, and a turn waiting on it would never end. */
const LIFECYCLE_CAPABILITY = "msg_lifecycle_v1";
const OPEN_STATES = new Set(["queued", "started"]);
const CAPABILITY_TIMEOUT_MS = 5_000;

/** What one CLI process said about queued messages; every turn of that process shares it. */
export function createMidTurnCapability({ timeoutMs = CAPABILITY_TIMEOUT_MS } = {}) {
  const waiters = new Set();
  let supported = null;
  return {
    note: (msg) => {
      if (Array.isArray(msg?.capabilities)) supported = msg.capabilities.includes(LIFECYCLE_CAPABILITY);
      else supported ??= false;
      for (const resolve of waiters) resolve();
      waiters.clear();
    },
    /** True once this CLI proved it reports what happens to queued messages. */
    proven: async (turnClosed) => {
      if (supported === null) {
        let timer;
        await Promise.race([turnClosed, new Promise((resolve) => {
          waiters.add(resolve);
          timer = setTimeout(resolve, timeoutMs);
        })]);
        clearTimeout(timer);
      }
      return supported === true;
    },
  };
}

/**
 * Messages written into one running turn. The CLI reads them at its next tool boundary; one still
 * unread when the native turn ends is answered by a native turn of its own, which this turn owns too.
 */
export function createMidTurnInput({ capability = createMidTurnCapability() } = {}) {
  const inputs = new Map();
  let closed = false;
  let heldForUnread = false;
  let signalClosed;
  let signalAbandoned;
  let signalAccounted;
  const turnClosed = new Promise((resolve) => { signalClosed = resolve; });
  const abandoned = new Promise((resolve) => { signalAbandoned = resolve; });
  const allAccounted = new Promise((resolve) => { signalAccounted = resolve; });

  const hasUnread = () => [...inputs.values()].some((input) => input.state === "unread");
  const settle = (uuid, state) => {
    const input = inputs.get(uuid);
    if (input?.state === "unread" || (input && state === "read")) input.state = state;
    if (closed && !hasUnread()) signalAccounted(true);
  };
  const releaseHeld = () => {
    if (!heldForUnread || hasUnread()) return false;
    heldForUnread = false;
    return true;
  };

  return {
    noteInit: capability.note,
    ready: async () => (await capability.proven(turnClosed)) && !closed,
    write: (uuid, input, push) => {
      if (closed) return false;
      // Registered first: the CLI may read it and end the turn before anything else runs here.
      inputs.set(uuid, { ...input, state: "unread" });
      if (push()) return true;
      inputs.delete(uuid);
      return false;
    },
    /** True when the cancellation also ends a native turn that only waited for these messages. */
    noteCancelled: (uuids) => {
      for (const uuid of uuids) settle(uuid, "unconfirmed");
      return releaseHeld();
    },
    /** Messages the CLI says it cancelled and that no echo ever confirmed. */
    cancelledUnread: (uuids) => uuids
      .filter((uuid) => inputs.has(uuid) && inputs.get(uuid).state !== "read")
      .map((uuid) => ({ uuid, sendId: inputs.get(uuid).sendId, mark: inputs.get(uuid).mark })),
    /** After close: true once none of the messages can still run, false when the CLI never said so. */
    accounted: () => {
      if (!hasUnread()) {
        signalAccounted(true);
        return Promise.resolve(true);
      }
      return Promise.race([allAccounted, abandoned.then(() => false)]);
    },
    abandoned,
    abandon: () => signalAbandoned(),
    hasUnread,
    unread: () => [...inputs].filter(([, input]) => input.state === "unread").map(([uuid]) => uuid),
    /** True when Claude's answer is over and the turn only waits for messages Claude has not read. */
    waitsForUnread: () => heldForUnread,
    owns: (uuid) => inputs.has(uuid),
    /** The own-uuid echo: the only proof of delivery, accepted once. */
    read: (uuid) => {
      const input = inputs.get(uuid);
      if (!input || input.state === "read") return null;
      settle(uuid, "read");
      const startsAnswer = heldForUnread;
      heldForUnread = false;
      return { ...input, startsAnswer };
    },
    /** True when the CLI dropped the last message an ended native turn was waiting for. */
    noteLifecycle: (msg) => {
      if (OPEN_STATES.has(msg?.state)) return false;
      settle(msg?.command_uuid, "unconfirmed");
      return releaseHeld();
    },
    /** True when this native result also ends the turn: no written message can still run. */
    settles: (answeredUuids) => {
      for (const uuid of answeredUuids) settle(uuid, "unconfirmed");
      heldForUnread = hasUnread();
      return !heldForUnread;
    },
    close: () => {
      closed = true;
      signalClosed();
    },
  };
}

/** Writes one message into the running turn, or declines before any byte was written. */
export async function steerRunningTurn({ params, getTurn, session, buildMessage, describeAttachments, markTranscript, decline }) {
  const turn = getTurn();
  if (!turn || params.threadId !== session?.sessionId || params.turnId !== turn.turnId) {
    decline("The addressed Claude turn is not running");
  }
  const text = typeof params.prompt === "string" ? params.prompt : "";
  if (text.trimStart().startsWith("/")) decline("A command waits for the running turn to end");
  const prepared = Promise.all([turn.midTurn.ready(), markTranscript().catch(() => null)]);
  const write = async () => {
    const [ready, mark] = await prepared;
    if (!ready || getTurn() !== turn) {
      decline("The running Claude turn takes no more input");
    }
    const attachments = Array.isArray(params.attachments) ? params.attachments : [];
    const uuid = crypto.randomUUID();
    const message = { ...buildMessage(text, attachments, uuid), priority: "next" };
    const sendId = typeof params.sendId === "string" ? params.sendId : "";
    const input = { sendId, userText: text, attachments: describeAttachments(attachments), mark };
    if (!turn.midTurn.write(uuid, input, () => turn.push(message))) {
      decline("The running Claude turn takes no more input");
    }
    return { threadId: session.sessionId, sendId, queued: true };
  };
  // Messages reach Claude in the order they were sent, however long each one took to prepare.
  const written = (turn.lastSteer ?? Promise.resolve()).then(write);
  turn.lastSteer = written.catch(() => {});
  return written;
}
