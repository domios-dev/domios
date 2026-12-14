// Records the CLI writes under the user role itself: the marker of a Stop and reports of background tasks.

const WHOLE_NOTIFICATION = /^\s*<task-notification>[\s\S]*<\/task-notification>\s*$/;
const TURN_INTERRUPTED = /^\[Request interrupted by user(?:[ \t]+for[ \t]+([A-Za-z0-9](?:[A-Za-z0-9 _-]{0,46}[A-Za-z0-9_-])?))?\]$/;

/** A record that names its source says who wrote it; only an unnamed one is judged by its whole text. */
function namesNoSource(record) {
  return typeof record?.origin?.kind !== "string" && typeof record?.promptSource !== "string";
}

/** Text the CLI wrote to report a background task, as opposed to a message quoting one. */
export function isTaskNotification(record, content) {
  if (record?.origin?.kind === "task-notification") return true;
  return namesNoSource(record) && WHOLE_NOTIFICATION.test(content);
}

export function isQueuedTaskNotification(attachment, prompt) {
  if (typeof attachment?.commandMode === "string") return attachment.commandMode === "task-notification";
  return isTaskNotification(attachment, prompt);
}

export function taskNotificationLabel(content) {
  const status = /<status>([\s\S]*?)<\/status>/.exec(content)?.[1].trim();
  return status ? `Task ${status}` : "Task notification";
}

export function parseTurnInterruptedText(text) {
  const match = TURN_INTERRUPTED.exec(text.trim());
  if (!match) return null;
  return match[1] ? { reason: match[1] } : {};
}

/** Where a user record carries the marker of a Stop: the whole record, or one block beside tool results. */
export function interruptionIn(record, content) {
  if (!namesNoSource(record)) return {};
  if (typeof content === "string") {
    const standalone = parseTurnInterruptedText(content);
    return standalone ? { standalone } : {};
  }
  if (!Array.isArray(content)) return {};
  const texts = [];
  let hasOther = false;
  content.forEach((block, index) => {
    if (!block || typeof block.type !== "string") return;
    if (block.type !== "text") hasOther = true;
    else if (typeof block.text === "string" && block.text.trim()) texts.push(index);
  });
  if (texts.length !== 1) return {};
  const event = parseTurnInterruptedText(content[texts[0]].text);
  if (!event) return {};
  return hasOther ? { trailing: event, skipIndex: texts[0] } : { standalone: event };
}

function interruptedRow(id, event, timestamp) {
  return {
    id, type: "system", systemSubtype: "turn_interrupted", content: "",
    ...(event.reason ? { toolInput: { reason: event.reason } } : {}), ...timestamp,
  };
}

/**
 * How a stored user record reads in the chat: `row` stands for all of it, `after` follows what is left
 * without the block at `skipIndex`.
 */
export function storedNotice(record, content, id, at) {
  const timestamp = at ? { timestamp: at } : {};
  if (typeof content === "string" && isTaskNotification(record, content)) {
    return { row: {
      id, type: "status", systemSubtype: "task_notification",
      content: taskNotificationLabel(content), ...timestamp,
    } };
  }
  const { standalone, trailing, skipIndex } = interruptionIn(record, content);
  if (standalone) return { row: interruptedRow(id, standalone, timestamp) };
  return trailing ? { skipIndex, after: interruptedRow(`${id}:interrupted`, trailing, timestamp) } : {};
}

/**
 * How a recorded result settles its call. The CLI says by field, not text, that a Stop or the end of its
 * process cut the call off; the text it writes then is an instruction to the model, not output.
 */
export function toolResultOutcome(record, block, resultText) {
  const failed = block.is_error === true;
  if (failed && (record?.toolDenialKind === "interrupted" || record?.toolCallEnded === "stopped_during_run")) {
    return { toolStatus: "interrupted", toolInterrupted: true, toolError: false, toolPairing: "paired" };
  }
  return { toolStatus: failed ? "error" : "completed", toolResult: resultText, toolError: failed, toolPairing: "paired" };
}
