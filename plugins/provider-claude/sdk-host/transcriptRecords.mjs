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

/** Every user message uuid represented by one stored or streamed user record, in arrival order.
 *  Claude CLI keeps earlier merged sends in `mergedSendUuids` and places the last send's uuid on `record.uuid`. */
export function userMessageUuids(record) {
  const out = [];
  const seen = new Set();
  const add = (value) => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  if (Array.isArray(record?.mergedSendUuids)) {
    for (const id of record.mergedSendUuids) add(id);
  }
  add(record?.uuid);
  return out;
}

/** Splits a CLI-merged user record (`mergedSendUuids`) back into one row per original send when blocks align 1:1. */
export function splitMergedUserBlocks(raw, baseId, parts) {
  if (!Array.isArray(raw?.mergedSendUuids) || raw.mergedSendUuids.length === 0) return null;
  const ids = [];
  const seen = new Set();
  for (const candidate of raw.mergedSendUuids) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    ids.push(trimmed);
  }
  if (baseId && !seen.has(baseId)) ids.push(baseId);
  if (ids.length <= 1) return null;
  const textCount = parts.reduce((count, part) => count + (part.kind === "text" ? 1 : 0), 0);
  if (textCount !== ids.length) return null;
  const buckets = ids.map((id) => ({ id, content: "", attachments: [] }));
  let bucketIndex = 0;
  for (const part of parts) {
    if (part.kind === "attachment") {
      buckets[Math.min(bucketIndex, ids.length - 1)].attachments.push(part);
    } else if (part.kind === "text") {
      const text = bucketIndex < ids.length - 1 && part.text.endsWith("\n")
        ? part.text.slice(0, -1)
        : part.text;
      buckets[bucketIndex].content = text.trim();
      bucketIndex++;
    }
  }
  return buckets
    .map((bucket) => ({
      id: bucket.id,
      content: bucket.content,
      attachments: bucket.attachments.map((att, index) => ({
        id: `${bucket.id}:${att.tag}:${index + 1}`,
        mimeType: att.mimeType,
      })),
    }))
    .filter((bucket) => bucket.content || bucket.attachments.length > 0);
}
