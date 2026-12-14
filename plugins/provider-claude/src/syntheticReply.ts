const COMMAND_TEXT = /^\s*<(?:local-command-|command-)/;

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function isCommandRecord(record: Record<string, unknown>): boolean {
  if (record.type === "system") return true;
  const content = record.type === "user" ? object(record.message)?.content : undefined;
  if (typeof content === "string") return COMMAND_TEXT.test(content);
  return Array.isArray(content) && content.some(block => {
    const text = object(block)?.text;
    return typeof text === "string" && COMMAND_TEXT.test(text);
  });
}

/** Recognizes the reply the CLI writes itself on resume to close a turn that never got an answer. No model ran:
 *  synthetic model, no tokens, not an API error, and not the output of a local command, which shares that shape. */
export function unansweredTurnReplies(): (entry: unknown) => boolean {
  const commands = new Set<string>();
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
