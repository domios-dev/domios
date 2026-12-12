import type { ChatAttachment, ChatMsg, JsonValue, ParsedSessionRecord } from "@codeterm/plugin-sdk";
import { isImageDisplayMetadata } from "./imageMetadata";
import type { ClaudeEntry } from "./session";

interface StoredRecord {
  row: number;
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
  return {
    ...(typeof raw.type === "string" ? { type: raw.type } : {}),
    ...(typeof raw.isMeta === "boolean" ? { isMeta: raw.isMeta } : {}),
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
    if (record.oversized) {
      normalized.push({
        row: record.row,
        value: {
          type: "oversized_record",
          uuid: `oversized-${record.row}`,
        },
      });
    } else {
      normalized.push({ row: record.row, value: record.value });
    }
  }
  return projectClaudeRecords(sessionId, normalized);
}

function isToolResultOnlyUserRecord(raw: Record<string, unknown>): boolean {
  if (raw.type !== "user" || raw.isCompactSummary === true) return false;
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
  const toolUseStopReason = rawMsg?.stop_reason === "tool_use";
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

function computeEligibleAssistantCursors(records: readonly StoredRecord[]): Map<number, { uuid: string; lastTextBlockIndex: number }> {
  const uuidCounts = new Map<string, number>();
  const byUuid = new Map<string, Record<string, unknown>>();
  const msgIdsWithToolUse = new Set<string>();
  const lastTextIndexByMsgId = new Map<string, number>();
  let hasChainLinks = false;
  let activeLeafUuid: string | undefined;

  for (let idx = 0; idx < records.length; idx++) {
    const raw = asObject(records[idx].value);
    if (raw.isSidechain === true) continue;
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
    if (raw.type === "assistant" && raw.isMeta !== true && raw.parent_tool_use_id == null) {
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
    if (raw.type !== "assistant" || raw.isSidechain === true || raw.isMeta === true || raw.parent_tool_use_id != null) {
      continue;
    }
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
      if (candidate.isSidechain === true || candidate.isMeta === true || candidate.type === "progress" || candidate.type === "system") {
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
  for (const { value } of parsed) {
    const raw = asObject(value);
    const recordSid = asText(raw.sessionId) ?? asText(raw.session_id);
    if (recordSid && recordSid !== sessionId) {
      throw new Error("Stored Claude session identity differs");
    }
  }
  const eligible = computeEligibleAssistantCursors(parsed);
  const byMessageKey = new Map<string, string>();
  const blockCursorByMsgId = new Map<string, number>();
  const seenUuidBlockByMsgId = new Map<string, number>();
  for (let idx = 0; idx < parsed.length; idx++) {
    const { row, value } = parsed[idx];
    const raw = asObject(value);
    if (raw.type !== "assistant" || raw.isSidechain === true || raw.isMeta === true) continue;
    const rawMsg = raw.message && typeof raw.message === "object" && !Array.isArray(raw.message)
      ? asObject(raw.message)
      : undefined;
    const msg = rawMsg ?? raw;
    const msgId = rawMsg ? asText(rawMsg.id) : undefined;
    const rawUuid = asText(raw.uuid);
    const baseId = rawUuid ?? `hist-${row}`;
    const cursorInfo = eligible.get(idx);
    if (typeof msg.content === "string") {
      if (msg.content && cursorInfo) {
        byMessageKey.set(msgId ? `${msgId}:text:0` : baseId, cursorInfo.uuid);
      }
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
        if (apiIdx !== undefined) singleBlockIdx = apiIdx;
        else if (uuidKey && seenUuidBlockByMsgId.has(uuidKey)) singleBlockIdx = seenUuidBlockByMsgId.get(uuidKey);
        else singleBlockIdx = blockCursorByMsgId.get(msgId) ?? 0;
        if (uuidKey && singleBlockIdx !== undefined) seenUuidBlockByMsgId.set(uuidKey, singleBlockIdx);
        blockCursorByMsgId.set(msgId, Math.max(blockCursorByMsgId.get(msgId) ?? 0, (singleBlockIdx ?? 0) + 1));
      } else if (msg.content.length > 1) {
        blockCursorByMsgId.set(msgId, Math.max(blockCursorByMsgId.get(msgId) ?? 0, msg.content.length));
      }
    }
    if (!cursorInfo) continue;
    const b = cursorInfo.lastTextBlockIndex;
    const blockIdx = singleBlockIdx !== undefined ? singleBlockIdx : b;
    const rowId = msgId
      ? `${msgId}:text:${blockIdx}`
      : (b === 0 && msg.content.length === 1 ? baseId : `${baseId}:text:${b}`);
    byMessageKey.set(rowId, cursorInfo.uuid);
  }
  return byMessageKey;
}

function projectClaudeRecords(sessionId: string, records: readonly StoredRecord[]): ChatMsg[] {
  const rows: ChatMsg[] = [];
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

  for (let idx = 0; idx < records.length; idx++) {
    const { row, value } = records[idx];
    const raw = asObject(value);
    if (raw.isSidechain === true || isImageDisplayMetadata(toClaudeEntry(raw)) || raw.isMeta === true) continue;

    const baseId = asText(raw.uuid) ?? `hist-${row}`;
    const timestamp = asText(raw.timestamp);

    if (raw.type === "oversized_record") {
      rows.push({
        id: baseId,
        seq: ++seq,
        type: "system",
        content: "[content truncated: history item exceeds display budget]",
      });
      continue;
    }

    if (raw.type === "system") {
      if (raw.subtype === "compact_boundary") {
        rows.push({
          id: baseId,
          seq: ++seq,
          type: "system",
          systemSubtype: "compact_boundary",
          content: "Context compacted",
          ...(timestamp ? { timestamp } : {}),
        });
      } else if (raw.subtype === "api_error" && typeof raw.error === "string") {
        rows.push({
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
      if (raw.isCompactSummary === true) {
        const text = typeof msg.content === "string" ? msg.content : "";
        if (text.trim()) {
          rows.push({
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
      if (typeof msg.content === "string") {
        if (!msg.content || isImageDisplayMetadata(toClaudeEntry(raw, msg.content))) continue;
        rows.push({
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
      let imageIndex = 0;
      for (const entry of msg.content) {
        const block = asObject(entry);
        if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
          const target = toolRowsById.get(block.tool_use_id);
          if (target) {
            target.toolResult = extractToolResultText(block.content);
            target.toolError = block.is_error === true;
            target.toolStatus = block.is_error === true ? "error" : "completed";
            target.toolPairing = "paired";
          }
          continue;
        }
        if (block.type === "text" && typeof block.text === "string") {
          if (!isImageDisplayMetadata(toClaudeEntry(raw, block.text))) textParts.push(block.text);
        } else if (block.type === "image") {
          imageIndex++;
          const source = asObject(block.source);
          attachments.push({
            id: `${baseId}:img:${imageIndex}`,
            mimeType: typeof source.media_type === "string" ? source.media_type : "image/png",
          });
        } else if (block.type === "document") {
          imageIndex++;
          const source = asObject(block.source);
          attachments.push({
            id: `${baseId}:doc:${imageIndex}`,
            mimeType: typeof source.media_type === "string" ? source.media_type : "application/pdf",
          });
        }
      }
      const content = textParts.join("\n").trim();
      if (content || attachments.length > 0) {
        rows.push({
          id: baseId,
          seq: ++seq,
          type: "user",
          content,
          ...(attachments.length > 0 ? { attachments } : {}),
          ...(timestamp ? { timestamp } : {}),
        });
      }
      continue;
    }

    if (raw.type === "assistant") {
      const rawMsg = raw.message && typeof raw.message === "object" && !Array.isArray(raw.message)
        ? asObject(raw.message)
        : undefined;
      const msg = rawMsg ?? raw;
      const msgId = rawMsg ? asText(rawMsg.id) : undefined;
      const rawUuid = asText(raw.uuid);
      if (typeof msg.content === "string") {
        if (!msg.content) continue;
        rows.push({
          id: msgId ? `${msgId}:text:0` : baseId,
          seq: ++seq,
          type: "assistant",
          content: msg.content,
          ...(timestamp ? { timestamp } : {}),
        });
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
        const block = asObject(msg.content[b]);
        const blockIdx = singleBlockIdx !== undefined ? singleBlockIdx : b;
        if (block.type === "thinking") {
          const thought = typeof block.thinking === "string"
            ? block.thinking
            : (typeof block.text === "string" ? block.text : "");
          if (!thought) continue;
          rows.push({
            id: msgId ? `${msgId}:thinking:${blockIdx}` : `${baseId}:thinking:${b}`,
            seq: ++seq,
            type: "thinking",
            content: thought,
            collapsed: true,
            ...(timestamp ? { timestamp } : {}),
          });
        } else if (block.type === "text" && typeof block.text === "string" && block.text) {
          rows.push({
            id: msgId
              ? `${msgId}:text:${blockIdx}`
              : (b === 0 && msg.content.length === 1 ? baseId : `${baseId}:text:${b}`),
            seq: ++seq,
            type: "assistant",
            content: block.text,
            ...(timestamp ? { timestamp } : {}),
          });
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
          rows.push(row);
        }
      }
    }
  }
  return rows;
}
