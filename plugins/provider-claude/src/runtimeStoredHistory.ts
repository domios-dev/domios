import type { ChatAttachment, ChatMsg, JsonValue, ParsedSessionRecord } from "@codeterm/plugin-sdk";
import { isImageDisplayMetadata } from "./imageMetadata";
import { storedNotice, toolResultOutcome } from "../sdk-host/cliNotices.mjs";
import type { ClaudeEntry } from "./session";
import {
  splitMergedUserBlocks,
  userMessageUuids,
  unansweredTurnReplies,
  withQueuedPrompt,
  type UserContentPart,
} from "../sdk-host/transcriptRecords.mjs";

interface StoredRecord {
  row: number;
  offset?: number;
  value: unknown;
}

const MAX_TOOL_RESULT_CHARS = 32_768;
const NATIVE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isNativeClaudeAssistantUuid(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 && NATIVE_UUID_RE.test(value);
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function toJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value ?? {})) as JsonValue;
}

function isSidechainRecord(raw: Record<string, unknown>): boolean {
  return raw.isSidechain === true || raw.is_sidechain === true;
}

function isMetaRecord(raw: Record<string, unknown>): boolean {
  return raw.isMeta === true || raw.is_meta === true;
}

function isTranscriptOnlyRecord(raw: Record<string, unknown>): boolean {
  return raw.isVisibleInTranscriptOnly === true || raw.is_visible_in_transcript_only === true;
}

function isCompactSummaryRecord(raw: Record<string, unknown>): boolean {
  return raw.isCompactSummary === true || raw.is_compact_summary === true;
}

function isApiErrorRecord(raw: Record<string, unknown>): boolean {
  return raw.isApiErrorMessage === true || raw.is_api_error_message === true;
}

function toClaudeEntry(raw: Record<string, unknown>, messageContent?: string): ClaudeEntry {
  const rawMessage = raw.message && typeof raw.message === "object" && !Array.isArray(raw.message)
    ? asObject(raw.message)
    : undefined;
  const content = messageContent !== undefined
    ? messageContent
    : typeof rawMessage?.content === "string"
      ? rawMessage.content
      : typeof raw.content === "string"
        ? raw.content
        : undefined;
  const metaFlag = isMetaRecord(raw)
    ? true
    : typeof raw.isMeta === "boolean"
      ? raw.isMeta
      : typeof raw.is_meta === "boolean"
        ? raw.is_meta
        : undefined;
  return {
    ...(typeof raw.type === "string" ? { type: raw.type } : {}),
    ...(metaFlag !== undefined ? { isMeta: metaFlag } : {}),
    ...(content !== undefined ? { message: { content } } : {}),
  };
}

function summarizeTool(toolName: string, input: unknown): { toolKind: string; toolArgs?: string } {
  const lower = toolName.toLowerCase();
  let toolKind = "generic";
  if (["read", "glob", "grep", "ls", "webfetch", "websearch", "notebookread"].includes(lower)) {
    toolKind = "read";
  } else if (["edit", "write", "multiedit", "notebookedit"].includes(lower)) {
    toolKind = "edit";
  } else if (["bash", "bashoutput", "killshell"].includes(lower)) {
    toolKind = "command";
  } else if (["agent", "task"].includes(lower)) {
    toolKind = "agent";
  }
  const obj = asObject(input);
  const rawArg =
    asText(obj.command)
    ?? asText(obj.file_path)
    ?? asText(obj.path)
    ?? asText(obj.pattern)
    ?? asText(obj.url)
    ?? asText(obj.description);
  const toolArgs = rawArg ? rawArg.replace(/\s+/g, " ").slice(0, 140) : undefined;
  return { toolKind, ...(toolArgs ? { toolArgs } : {}) };
}

function extractToolResultText(content: unknown): string {
  let raw = "";
  if (typeof content === "string") {
    raw = content;
  } else if (Array.isArray(content)) {
    raw = content
      .map((entry) => {
        if (typeof entry === "string") return entry;
        const obj = asObject(entry);
        if (typeof obj.text === "string") return obj.text;
        return JSON.stringify(entry);
      })
      .join("\n");
  } else if (content && typeof content === "object") {
    raw = JSON.stringify(content);
  }
  return raw.length > MAX_TOOL_RESULT_CHARS
    ? `${raw.slice(0, MAX_TOOL_RESULT_CHARS)}\n[truncated]`
    : raw;
}

export function claudeStoredHistoryAvailable(sessionId: string, head: string | null): boolean {
  if (!sessionId || !head) return false;
  let matched = false;
  for (const line of head.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const obj = asObject(parsed);
    const sid = asText(obj.sessionId) ?? asText(obj.session_id);
    if (sid && sid !== sessionId) return false;
    if (sid === sessionId) matched = true;
  }
  return matched;
}

export function runtimeStoredHistory(sessionId: string, records: string): ChatMsg[] {
  const parsed: StoredRecord[] = [];
  const lines = String(records || "").split("\n");
  for (let row = 0; row < lines.length; row++) {
    const trimmed = lines[row].trim();
    if (!trimmed) continue;
    try {
      parsed.push({ row, value: JSON.parse(trimmed) });
    } catch {
      // Ignore malformed/partial lines at chunk boundaries.
    }
  }
  return projectClaudeRecords(sessionId, parsed);
}

export function runtimeStoredRecords(
  sessionId: string,
  records: readonly ParsedSessionRecord[],
): ChatMsg[] {
  const normalized: StoredRecord[] = [];
  for (const record of records) {
    const value = asObject(record.value);
    // The host keeps a large record's message with its long strings cut; without one only a placeholder is left.
    if (record.oversized && !value.message && !value.attachment) {
      normalized.push({
        row: record.row,
        offset: record.offset,
        value: { uuid: `oversized-${record.offset}`, ...value, type: "oversized_record" },
      });
    } else {
      normalized.push({ row: record.row, offset: record.offset, value: record.value });
    }
  }
  return projectClaudeRecords(sessionId, normalized);
}

function isToolResultOnlyUserRecord(raw: Record<string, unknown>): boolean {
  if (raw.type !== "user" || isCompactSummaryRecord(raw)) return false;
  const msg = raw.message && typeof raw.message === "object" && !Array.isArray(raw.message)
    ? asObject(raw.message)
    : raw;
  if (!Array.isArray(msg.content) || msg.content.length === 0) return false;
  let sawToolResult = false;
  for (const entry of msg.content) {
    const block = asObject(entry);
    if (block.type === "tool_result") {
      sawToolResult = true;
      continue;
    }
    if (block.type === "text" && typeof block.text === "string" && (!block.text.trim() || isImageDisplayMetadata(toClaudeEntry(raw, block.text)))) {
      continue;
    }
    return false;
  }
  return sawToolResult;
}

function assistantContentStats(raw: Record<string, unknown>): {
  hasText: boolean;
  lastTextBlockIndex: number;
  hasToolUse: boolean;
  msgId?: string;
  syntheticModel: boolean;
  toolUseStopReason: boolean;
} {
  const rawMsg = raw.message && typeof raw.message === "object" && !Array.isArray(raw.message)
    ? asObject(raw.message)
    : undefined;
  const msg = rawMsg ?? raw;
  const msgId = rawMsg ? asText(rawMsg.id) : undefined;
  const syntheticModel = rawMsg?.model === "<synthetic>";
  const toolUseStopReason = rawMsg?.stop_reason === "tool_use"
    || rawMsg?.stop_reason === "pause_turn"
    || rawMsg?.stop_reason === "refusal";
  if (typeof msg.content === "string") {
    return {
      hasText: msg.content.length > 0,
      lastTextBlockIndex: msg.content.length > 0 ? 0 : -1,
      hasToolUse: false,
      msgId,
      syntheticModel,
      toolUseStopReason,
    };
  }
  if (!Array.isArray(msg.content)) {
    return { hasText: false, lastTextBlockIndex: -1, hasToolUse: false, msgId, syntheticModel, toolUseStopReason };
  }
  let hasToolUse = false;
  let lastTextBlockIndex = -1;
  for (let b = 0; b < msg.content.length; b++) {
    const block = asObject(msg.content[b]);
    if (block.type === "tool_use") hasToolUse = true;
    if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
      lastTextBlockIndex = b;
    }
  }
  return {
    hasText: lastTextBlockIndex >= 0,
    lastTextBlockIndex,
    hasToolUse,
    msgId,
    syntheticModel,
    toolUseStopReason,
  };
}

function withForkCursor(row: ChatMsg, cursor?: string): ChatMsg {
  return cursor ? ({ ...row, forkCursor: cursor } as ChatMsg) : row;
}

function computeEligibleAssistantCursors(
  records: readonly StoredRecord[],
  sessionId: string,
): Map<number, { uuid: string; lastTextBlockIndex: number }> {
  const uuidCounts = new Map<string, number>();
  const byUuid = new Map<string, Record<string, unknown>>();
  const msgIdsWithToolUse = new Set<string>();
  const lastTextIndexByMsgId = new Map<string, number>();
  let hasChainLinks = false;
  let activeLeafUuid: string | undefined;

  for (let idx = 0; idx < records.length; idx++) {
    const raw = asObject(records[idx].value);
    if (isSidechainRecord(raw)) continue;
    const uuid = asText(raw.uuid);
    if (uuid) {
      uuidCounts.set(uuid, (uuidCounts.get(uuid) ?? 0) + 1);
      if (raw.type !== "progress") {
        byUuid.set(uuid, raw);
        const hasParentLink = Boolean(asText(raw.parentUuid) || asText(raw.logicalParentUuid));
        if (hasParentLink) hasChainLinks = true;
        const isChainNode = raw.type === "user"
          || raw.type === "assistant"
          || raw.type === "attachment"
          || (raw.type === "system" && raw.subtype === "compact_boundary");
        if (isChainNode && hasParentLink) {
          activeLeafUuid = uuid;
        }
      }
    }
    if (
      raw.type === "assistant"
      && !isMetaRecord(raw)
      && !isTranscriptOnlyRecord(raw)
      && !isCompactSummaryRecord(raw)
      && !isApiErrorRecord(raw)
      && raw.parent_tool_use_id == null
      && !raw.parent_agent_id
    ) {
      const stats = assistantContentStats(raw);
      if (stats.msgId) {
        if (stats.hasToolUse || stats.toolUseStopReason) msgIdsWithToolUse.add(stats.msgId);
        if (stats.hasText) lastTextIndexByMsgId.set(stats.msgId, idx);
      }
    }
  }

  let activeChainUuids: Set<string> | null = null;
  if (hasChainLinks && activeLeafUuid) {
    activeChainUuids = new Set<string>();
    let current: string | undefined = activeLeafUuid;
    while (current && !activeChainUuids.has(current)) {
      activeChainUuids.add(current);
      const node = byUuid.get(current);
      if (!node) break;
      current = asText(node.parentUuid) ?? asText(node.logicalParentUuid);
    }
  }

  const eligible = new Map<number, { uuid: string; lastTextBlockIndex: number }>();
  for (let idx = 0; idx < records.length; idx++) {
    const raw = asObject(records[idx].value);
    if (
      raw.type !== "assistant"
      || isSidechainRecord(raw)
      || isMetaRecord(raw)
      || isCompactSummaryRecord(raw)
      || isTranscriptOnlyRecord(raw)
      || isApiErrorRecord(raw)
      || raw.parent_tool_use_id != null
      || Boolean(raw.parent_agent_id)
    ) {
      continue;
    }
    const recordSid = asText(raw.sessionId) ?? asText(raw.session_id);
    if (!recordSid || recordSid !== sessionId) continue;
    const rawUuid = asText(raw.uuid);
    if (!isNativeClaudeAssistantUuid(rawUuid)) continue;
    if (uuidCounts.get(rawUuid) !== 1) continue;
    if (activeChainUuids !== null && !activeChainUuids.has(rawUuid)) continue;
    const stats = assistantContentStats(raw);
    if (stats.syntheticModel || stats.toolUseStopReason || stats.hasToolUse || !stats.hasText) continue;
    if (stats.msgId && (msgIdsWithToolUse.has(stats.msgId) || lastTextIndexByMsgId.get(stats.msgId) !== idx)) continue;

    let followedByToolResult = false;
    for (let next = idx + 1; next < records.length; next++) {
      const candidate = asObject(records[next].value);
      if (
        isSidechainRecord(candidate)
        || isMetaRecord(candidate)
        || isTranscriptOnlyRecord(candidate)
        || isCompactSummaryRecord(candidate)
        || candidate.type === "progress"
        || candidate.type === "system"
      ) {
        continue;
      }
      if (isToolResultOnlyUserRecord(candidate)) followedByToolResult = true;
      break;
    }
    if (followedByToolResult) continue;
    eligible.set(idx, { uuid: rawUuid, lastTextBlockIndex: stats.lastTextBlockIndex });
  }
  return eligible;
}

export function extractVerifiedAssistantCursors(
  sessionId: string,
  records: string,
): Map<string, string> {
  const byMessageKey = new Map<string, string>();
  for (const row of runtimeStoredHistory(sessionId, records)) {
    const cursor = (row as ChatMsg & { forkCursor?: string }).forkCursor;
    if (row.type === "assistant" && isNativeClaudeAssistantUuid(cursor)) {
      byMessageKey.set(row.id, cursor);
    }
  }
  return byMessageKey;
}

function projectClaudeRecords(sessionId: string, records: readonly StoredRecord[]): ChatMsg[] {
  const rows: ChatMsg[] = [];
  let offset: number | undefined, ordinal = 0;
  const beginnings = new Map<string, NonNullable<ChatMsg["sourceRecord"]>>();
  const append = (...incoming: ChatMsg[]) => {
    for (const row of incoming) {
      if (offset !== undefined) {
        const source = beginnings.get(row.id) ?? { kind: "jsonl" as const, incarnation: "", record_start: offset, record_row: ordinal };
        ordinal++;
        beginnings.set(row.id, source);
        row.sourceRecord = source;
      }
      rows.push(row);
    }
  };
  const toolRowsById = new Map<string, ChatMsg>();
  const blockCursorByMsgId = new Map<string, number>();
  const seenUuidBlockByMsgId = new Map<string, number>();
  let seq = 0;
  let childOrdinal = 0;

  for (const { value } of records) {
    const raw = asObject(value);
    const recordSid = asText(raw.sessionId) ?? asText(raw.session_id);
    if (recordSid && recordSid !== sessionId) {
      throw new Error("Stored Claude session identity differs");
    }
  }
  const eligibleCursors = computeEligibleAssistantCursors(records, sessionId);
  const isUnansweredTurnReply = unansweredTurnReplies();

  for (let idx = 0; idx < records.length; idx++) {
    const { row, value } = records[idx];
    offset = records[idx].offset; ordinal = 0;
    const raw = withQueuedPrompt(asObject(value));
    if (
      isSidechainRecord(raw)
      || isImageDisplayMetadata(toClaudeEntry(raw))
      || (isMetaRecord(raw) && !isCompactSummaryRecord(raw))
      || isUnansweredTurnReply(raw)
    ) continue;

    const baseId = asText(raw.uuid) ?? `hist-${row}`;
    const timestamp = asText(raw.timestamp);

    if (raw.type === "oversized_record") {
      append({
        id: baseId,
        seq: ++seq,
        type: "system",
        content: "[content truncated: history item exceeds display budget]",
        ...(timestamp ? { timestamp } : {}),
      });
      continue;
    }

    if (raw.type === "system") {
      if (raw.subtype === "compact_boundary") {
        append({
          id: baseId,
          seq: ++seq,
          type: "system",
          systemSubtype: "compact_boundary",
          content: "Context compacted",
          ...(timestamp ? { timestamp } : {}),
        });
      } else if (raw.subtype === "api_error" && typeof raw.error === "string") {
        append({
          id: baseId,
          seq: ++seq,
          type: "system",
          systemSubtype: "api_error",
          content: raw.error,
          ...(timestamp ? { timestamp } : {}),
        });
      }
      continue;
    }

    if (raw.type === "user") {
      const msg = raw.message && typeof raw.message === "object" ? asObject(raw.message) : raw;
      if (isCompactSummaryRecord(raw)) {
        const text = typeof msg.content === "string" ? msg.content : "";
        if (text.trim()) {
          append({
            id: baseId,
            seq: ++seq,
            type: "system",
            systemSubtype: "compact_summary",
            content: text,
            collapsed: true,
            ...(timestamp ? { timestamp } : {}),
          });
        }
        continue;
      }
      const notice = storedNotice(raw, msg.content, baseId, timestamp);
      if (notice.row) {
        append({ ...notice.row, seq: ++seq });
        continue;
      }
      if (typeof msg.content === "string") {
        if (!msg.content || isImageDisplayMetadata(toClaudeEntry(raw, msg.content))) continue;
        append({
          id: baseId,
          seq: ++seq,
          type: "user",
          content: msg.content,
          ...(timestamp ? { timestamp } : {}),
        });
        continue;
      }
      if (!Array.isArray(msg.content)) continue;
      const textParts: string[] = [];
      const attachments: ChatAttachment[] = [];
      const userParts: UserContentPart[] = [];
      const userOrdinals: number[] = [];
      let userOrdinal: number | undefined;
      const reserveUser = () => {
        userOrdinal ??= ordinal;
        userOrdinals.push(ordinal++);
      };
      let imageIndex = 0;
      for (const [index, entry] of msg.content.entries()) {
        ordinal = index;
        if (index === notice.skipIndex) { ordinal++; continue; }
        const block = asObject(entry);
        if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
          let target = toolRowsById.get(block.tool_use_id);
          if (!target) {
            // The call is in an earlier window; the chat joins them by tool id.
            target = {
              id: `${block.tool_use_id}:result`,
              seq: ++seq,
              type: "tool_result",
              content: "",
              toolId: block.tool_use_id,
              ...(timestamp ? { timestamp } : {}),
            };
            append(target);
            delete target.sourceRecord;
            beginnings.delete(target.id);
          } else {
            ordinal++;
          }
          Object.assign(target, toolResultOutcome(raw, block, extractToolResultText(block.content)));
          continue;
        }
        if (block.type === "text" && typeof block.text === "string") {
          if (!isImageDisplayMetadata(toClaudeEntry(raw, block.text))) {
            reserveUser();
            textParts.push(block.text);
            userParts.push({ kind: "text", text: block.text });
          } else { ordinal++; }
        } else if (block.type === "image") {
          reserveUser();
          imageIndex++;
          const source = asObject(block.source);
          const mimeType = typeof source.media_type === "string" ? source.media_type : "image/png";
          attachments.push({
            id: `${baseId}:img:${imageIndex}`,
            mimeType,
          });
          userParts.push({ kind: "attachment", tag: "img", mimeType });
        } else if (block.type === "document") {
          reserveUser();
          imageIndex++;
          const source = asObject(block.source);
          const mimeType = typeof source.media_type === "string" ? source.media_type : "application/pdf";
          attachments.push({
            id: `${baseId}:doc:${imageIndex}`,
            mimeType,
          });
          userParts.push({ kind: "attachment", tag: "doc", mimeType });
        } else { ordinal++; }
      }
      const nextOrdinal = msg.content.length;
      ordinal = userOrdinal ?? ordinal;
      const splitRows = splitMergedUserBlocks(raw, baseId, userParts);
      if (splitRows) {
        const starts: number[] = [];
        let bucket = 0;
        for (const [index, part] of userParts.entries()) {
          starts[bucket] ??= userOrdinals[index];
          if (part.kind === "text") bucket++;
        }
        const slots = new Map(userMessageUuids({ ...raw, uuid: baseId }).map((id, index) => [id, starts[index]]));
        for (const entry of splitRows) {
          ordinal = slots.get(entry.id) ?? nextOrdinal;
          append({
            id: entry.id,
            seq: ++seq,
            type: "user",
            content: entry.content,
            ...(entry.attachments.length > 0 ? { attachments: entry.attachments } : {}),
            ...(timestamp ? { timestamp } : {}),
          });
        }
      } else {
        const content = textParts.join("\n").trim();
        if (content || attachments.length > 0) {
          append({
            id: baseId,
            seq: ++seq,
            type: "user",
            content,
            ...(attachments.length > 0 ? { attachments } : {}),
            ...(timestamp ? { timestamp } : {}),
          });
        }
      }
      ordinal = Math.max(ordinal, nextOrdinal);
      if (notice.after) append({ ...notice.after, seq: ++seq });
      continue;
    }

    if (raw.type === "assistant") {
      const rawMsg = raw.message && typeof raw.message === "object" && !Array.isArray(raw.message)
        ? asObject(raw.message)
        : undefined;
      const msg = rawMsg ?? raw;
      const msgId = rawMsg ? asText(rawMsg.id) : undefined;
      const rawUuid = asText(raw.uuid);
      const cursorInfo = eligibleCursors.get(idx);
      if (typeof msg.content === "string") {
        if (!msg.content) continue;
        append(withForkCursor({
          id: msgId ? `${msgId}:text:0` : baseId,
          seq: ++seq,
          type: "assistant",
          content: msg.content,
          ...(timestamp ? { timestamp } : {}),
        }, cursorInfo?.uuid));
        continue;
      }
      if (!Array.isArray(msg.content)) continue;
      let singleBlockIdx: number | undefined;
      if (msgId) {
        if (msg.content.length === 1) {
          const apiIdx = typeof raw.apiBlockIndex === "number"
            && Number.isSafeInteger(raw.apiBlockIndex)
            && raw.apiBlockIndex >= 0
            ? raw.apiBlockIndex
            : undefined;
          const uuidKey = rawUuid ? `${msgId}:${rawUuid}` : undefined;
          if (apiIdx !== undefined) {
            singleBlockIdx = apiIdx;
          } else if (uuidKey && seenUuidBlockByMsgId.has(uuidKey)) {
            singleBlockIdx = seenUuidBlockByMsgId.get(uuidKey);
          } else {
            singleBlockIdx = blockCursorByMsgId.get(msgId) ?? 0;
          }
          if (uuidKey && singleBlockIdx !== undefined) {
            seenUuidBlockByMsgId.set(uuidKey, singleBlockIdx);
          }
          blockCursorByMsgId.set(msgId, Math.max(blockCursorByMsgId.get(msgId) ?? 0, (singleBlockIdx ?? 0) + 1));
        } else if (msg.content.length > 1) {
          blockCursorByMsgId.set(msgId, Math.max(blockCursorByMsgId.get(msgId) ?? 0, msg.content.length));
        }
      }
      for (let b = 0; b < msg.content.length; b++) {
        ordinal = b;
        const block = asObject(msg.content[b]);
        const blockIdx = singleBlockIdx !== undefined ? singleBlockIdx : b;
        if (block.type === "thinking") {
          const thought = typeof block.thinking === "string"
            ? block.thinking
            : (typeof block.text === "string" ? block.text : "");
          if (!thought) continue;
          append({
            id: msgId ? `${msgId}:thinking:${blockIdx}` : `${baseId}:thinking:${b}`,
            seq: ++seq,
            type: "thinking",
            content: thought,
            collapsed: true,
            ...(timestamp ? { timestamp } : {}),
          });
        } else if (block.type === "text" && typeof block.text === "string" && block.text) {
          append(withForkCursor({
            id: msgId
              ? `${msgId}:text:${blockIdx}`
              : (b === 0 && msg.content.length === 1 ? baseId : `${baseId}:text:${b}`),
            seq: ++seq,
            type: "assistant",
            content: block.text,
            ...(timestamp ? { timestamp } : {}),
          }, cursorInfo && cursorInfo.lastTextBlockIndex === b ? cursorInfo.uuid : undefined));
        } else if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
          const { toolKind, toolArgs } = summarizeTool(block.name, block.input);
          const inputObj = asObject(block.input);
          const row: ChatMsg = toolKind === "agent"
            ? {
                id: block.id,
                seq: ++seq,
                type: "tool_call",
                content: "",
                toolId: block.id,
                toolKind: "agent",
                toolName: "agent_activity",
                toolStatus: "completed",
                ...(toolArgs ? { toolArgs } : {}),
                // Historical child rows never carry live binding markers so replay cannot invent active work.
                toolInput: toJson({
                  agent_ordinal: ++childOrdinal,
                  agent_state: "completed",
                  ...(typeof inputObj.description === "string" ? { agent_description: inputObj.description } : {}),
                  ...(typeof inputObj.model === "string" ? { agent_model: inputObj.model } : {}),
                }),
                collapsed: true,
                ...(timestamp ? { timestamp } : {}),
              }
            : {
                id: block.id,
                seq: ++seq,
                type: "tool_call",
                content: "",
                toolId: block.id,
                toolKind,
                toolName: block.name,
                toolStatus: "completed",
                ...(toolArgs ? { toolArgs } : {}),
                toolInput: toJson(inputObj),
                collapsed: true,
                ...(timestamp ? { timestamp } : {}),
              };
          toolRowsById.set(block.id, row);
          append(row);
        }
      }
    }
  }
  return rows;
}
