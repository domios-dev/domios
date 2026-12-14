const COMMAND_TEXT = /^\s*<(?:local-command-|command-)/;

function object(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function isCommandRecord(record) {
  if (record.type === "system") return true;
  const content = record.type === "user" ? object(record.message)?.content : undefined;
  if (typeof content === "string") return COMMAND_TEXT.test(content);
  return Array.isArray(content) && content.some((block) => {
    const text = object(block)?.text;
    return typeof text === "string" && COMMAND_TEXT.test(text);
  });
}

/** Recognizes the reply the CLI writes itself on resume to close a turn that never got an answer. No model ran:
 *  synthetic model, no tokens, not an API error, and not the output of a local command, which shares that shape.
 *  Needs records as stored: the SDK history reader drops the fields that tell these apart. */
export function unansweredTurnReplies() {
  const commands = new Set();
  return (entry) => {
    const record = object(entry);
    if (!record) return false;
    if (isCommandRecord(record)) {
      if (typeof record.uuid === "string") commands.add(record.uuid);
      return false;
    }
    const message = object(record.message);
    const usage = object(message?.usage);
    return record.type === "assistant" && message?.model === "<synthetic>" && record.isApiErrorMessage === false
      && record.error == null && usage?.input_tokens === 0 && usage.output_tokens === 0
      && !(typeof record.parentUuid === "string" && commands.has(record.parentUuid));
  };
}

/** A prompt sent during a turn is stored as an attachment; returns it as the user record it was sent as. */
export function withQueuedPrompt(entry) {
  const attachment = object(entry)?.type === "attachment" ? object(entry.attachment) : null;
  if (attachment?.type !== "queued_command" || (attachment.commandMode ?? "prompt") !== "prompt") return entry;
  const { prompt } = attachment;
  if (!(typeof prompt === "string" ? prompt : Array.isArray(prompt) && prompt.length)) return entry;
  const { attachment: _, ...record } = entry;
  return {
    ...record,
    type: "user",
    ...(attachment.commandMode ? { promptSource: "queued" } : {}),
    uuid: typeof attachment.source_uuid === "string" && attachment.source_uuid ? attachment.source_uuid : entry.uuid,
    message: { role: "user", content: prompt },
  };
}
