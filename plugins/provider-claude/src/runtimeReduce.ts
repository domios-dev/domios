import type {
  AgentEvent,
  ChatMsg,
  JsonValue,
  RuntimeCommand,
  RuntimeContext,
  RuntimeFrame,
  RuntimeRateLimit,
  RuntimeReduction,
  TokenUsage,
} from "@codeterm/plugin-sdk";
import { accountAuthEvent } from "./runtimeAuth";
import { isImageDisplayMetadata } from "./imageMetadata";
import { buildPermissionPromptEvent, buildQuestionPromptEvent } from "./runtimePrompts";
import type { ClaudeEntry } from "./session";

interface StreamItemState {
  seq: number;
  type: "assistant" | "thinking";
  turnId?: string;
  bytes: number;
  finalized: boolean;
  finalDigest?: string;
}

interface ClaudeReduceState {
  epoch: number;
  bindingNonce: string;
  threadId?: string;
  seq: number;
  activeTurnId?: string;
  lastSuccessfulTurnId?: string;
  items: Record<string, ChatMsg>;
  streamItems: Record<string, StreamItemState>;
  completedTurns: string[];
  suggestedTurns: string[];
  evidencedSends: string[];
  children: Record<string, { parentThreadId: string; ordinal: number }>;
}

const STREAM_ITEM_CAP = 512;
const ASCII_ONLY = /^[\x00-\x7f]*$/;
// 2-byte UTF-8 and valid surrogate pairs add +1 byte per UTF-16 unit; 3-byte BMP and lone surrogates add +2.
const NON_ASCII_RUN = /[\x80-\u07ff]+|(?:[\ud800-\udbff][\udc00-\udfff])+|[\u0800-\ud7ff\ue000-\uffff]+|[\ud800-\udfff]/g;

export function utf8ByteLength(value: string): number {
  if (ASCII_ONLY.test(value)) return value.length;
  let bytes = value.length;
  NON_ASCII_RUN.lastIndex = 0;
  for (let match = NON_ASCII_RUN.exec(value); match; match = NON_ASCII_RUN.exec(value)) {
    const code = match[0].charCodeAt(0);
    bytes += code <= 0x07ff || (code >= 0xd800 && code <= 0xdbff && match[0].length >= 2)
      ? match[0].length
      : match[0].length * 2;
  }
  return bytes;
}

function textDigest(value: string): string {
  let a = 0x811c9dc5;
  let b = 0x7f4a7c15;
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    a = Math.imul(a ^ unit, 0x01000193) >>> 0;
    const mixed = Math.imul(b ^ unit, 0x9e3779b1) >>> 0;
    b = (mixed ^ (mixed >>> 15)) >>> 0;
  }
  return `${a.toString(16).padStart(8, "0")}${b.toString(16).padStart(8, "0")}`;
}

function boundStreamItems(map: Record<string, StreamItemState>): void {
  const keys = Object.keys(map);
  if (keys.length <= STREAM_ITEM_CAP) return;
  let excess = keys.length - STREAM_ITEM_CAP;
  for (const key of keys) {
    if (excess <= 0) break;
    if (map[key].finalized) {
      delete map[key];
      excess--;
    }
  }
  if (excess > 0) {
    for (const key of Object.keys(map)) {
      if (excess <= 0) break;
      delete map[key];
      excess--;
    }
  }
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function asNonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
}

function toJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function initState(ctx: RuntimeContext, raw: JsonValue): ClaudeReduceState {
  const prev = asObject(raw);
  if (
    prev.epoch === ctx.epoch
    && prev.bindingNonce === ctx.bindingNonce
    && prev.threadId === ctx.threadId
  ) {
    const items: Record<string, ChatMsg> = Object.create(null);
    const prevItems = asObject(prev.items);
    for (const [id, item] of Object.entries(prevItems)) {
      items[id] = { ...(item as ChatMsg) };
    }
    const streamItems: Record<string, StreamItemState> = Object.create(null);
    const prevStreamItems = asObject(prev.streamItems);
    for (const [id, rawStream] of Object.entries(prevStreamItems)) {
      const s = asObject(rawStream);
      const kind = s.type === "thinking" ? "thinking" : s.type === "assistant" ? "assistant" : undefined;
      if (
        kind
        && typeof s.seq === "number"
        && Number.isSafeInteger(s.seq)
        && typeof s.bytes === "number"
        && Number.isSafeInteger(s.bytes)
        && s.bytes >= 0
      ) {
        streamItems[id] = {
          seq: s.seq,
          type: kind,
          ...(typeof s.turnId === "string" && s.turnId ? { turnId: s.turnId } : {}),
          bytes: s.bytes,
          finalized: s.finalized === true,
          ...(typeof s.finalDigest === "string" ? { finalDigest: s.finalDigest } : {}),
        };
      }
    }
    const children: Record<string, { parentThreadId: string; ordinal: number }> = Object.create(null);
    const prevChildren = asObject(prev.children);
    for (const [id, child] of Object.entries(prevChildren)) {
      const c = asObject(child);
      if (typeof c.parentThreadId === "string" && typeof c.ordinal === "number") {
        children[id] = { parentThreadId: c.parentThreadId, ordinal: c.ordinal };
      }
    }
    return {
      epoch: ctx.epoch,
      bindingNonce: ctx.bindingNonce,
      threadId: ctx.threadId,
      seq: typeof prev.seq === "number" ? prev.seq : 0,
      activeTurnId: typeof prev.activeTurnId === "string" ? prev.activeTurnId : ctx.activeTurnId,
      ...(typeof prev.lastSuccessfulTurnId === "string" ? { lastSuccessfulTurnId: prev.lastSuccessfulTurnId } : {}),
      items,
      streamItems,
      completedTurns: Array.isArray(prev.completedTurns) ? [...(prev.completedTurns as string[])] : [],
      suggestedTurns: Array.isArray(prev.suggestedTurns) ? [...(prev.suggestedTurns as string[])] : [],
      evidencedSends: Array.isArray(prev.evidencedSends) ? [...(prev.evidencedSends as string[])] : [],
      children,
    };
  }
  return {
    epoch: ctx.epoch,
    bindingNonce: ctx.bindingNonce,
    threadId: ctx.threadId,
    seq: 0,
    activeTurnId: ctx.activeTurnId,
    items: Object.create(null),
    streamItems: Object.create(null),
    completedTurns: [],
    suggestedTurns: [],
    evidencedSends: [],
    children: Object.create(null),
  };
}

function stamp(state: ClaudeReduceState, row: ChatMsg, turnId?: string): ChatMsg {
  const prev = state.items[row.id];
  const stamped: ChatMsg = {
    ...row,
    seq: prev?.seq ?? ++state.seq,
    ...(turnId && !row.toolFlowId ? { toolFlowId: turnId } : {}),
  };
  state.items[row.id] = stamped;
  return stamped;
}

function normalizeCommands(raw: unknown): RuntimeCommand[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: RuntimeCommand[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (out.length >= 128) break;
    const obj = asObject(entry);
    const name = asText(obj.name);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const description = typeof obj.description === "string" ? obj.description.trim().slice(0, 256) : "";
    const argumentHint = asText(obj.argumentHint);
    out.push({ name, description, ...(argumentHint ? { argumentHint } : {}) });
  }
  return out;
}

function parseUsage(params: Record<string, unknown>, threadId: string, turnId?: string): TokenUsage | undefined {
  const u = asObject(params.usage);
  const inputTokens = asNonNegInt(u.input_tokens);
  const outputTokens = asNonNegInt(u.output_tokens);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const cacheRead = asNonNegInt(u.cache_read_tokens ?? u.cache_read_input_tokens);
  const cacheWrite = asNonNegInt(u.cache_write_tokens ?? u.cache_creation_input_tokens);
  const costMicros = asNonNegInt(u.cost_micros) ?? (
    typeof params.totalCostUsd === "number" && Number.isFinite(params.totalCostUsd) && params.totalCostUsd >= 0
      ? Math.round(params.totalCostUsd * 1e6)
      : undefined
  );
  const responseId = asText(params.responseId) ?? (turnId ? `${threadId}:${turnId}` : undefined);
  const usedTokens = asNonNegInt(params.used_tokens ?? u.used_tokens);
  const windowTokens = asNonNegInt(params.window_tokens ?? u.window_tokens);
  const threshold = asNonNegInt(params.compaction_threshold_tokens ?? u.compaction_threshold_tokens);
  return {
    ...(responseId ? { response_id: responseId } : {}),
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    ...(costMicros !== undefined ? { cost_micros: costMicros } : {}),
    ...(cacheRead !== undefined ? { cache_read_tokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cache_write_tokens: cacheWrite } : {}),
    ...(usedTokens !== undefined ? { used_tokens: usedTokens } : {}),
    ...(windowTokens !== undefined ? { window_tokens: windowTokens } : {}),
    ...(threshold !== undefined ? { compaction_threshold_tokens: threshold } : {}),
  };
}

function parseRateLimits(raw: unknown): RuntimeRateLimit[] {
  if (!Array.isArray(raw)) return [];
  const out: RuntimeRateLimit[] = [];
  for (const item of raw) {
    if (out.length >= 4) break;
    const obj = asObject(item);
    const window = asText(obj.window);
    const usedPercent = typeof obj.usedPercent === "number" && Number.isFinite(obj.usedPercent)
      ? Math.max(0, Math.min(100, obj.usedPercent))
      : undefined;
    if (!window || usedPercent === undefined) continue;
    const resetsAt = asNonNegInt(obj.resetsAt);
    const windowMinutes = asNonNegInt(obj.windowMinutes);
    out.push({
      window,
      usedPercent,
      ...(resetsAt !== undefined && resetsAt > 0 ? { resetsAt } : {}),
      ...(windowMinutes !== undefined && windowMinutes > 0 ? { windowMinutes } : {}),
    });
  }
  return out;
}

function extractLegacyDeltaText(message: Record<string, unknown>): string {
  if (typeof message.text === "string") return message.text;
  if (typeof message.delta === "string") return message.delta;
  const nested = asObject(message.message);
  if (typeof nested.content === "string") return nested.content;
  if (Array.isArray(nested.content)) {
    return nested.content
      .map((part) => {
        const block = asObject(part);
        return block.type === "text" && typeof block.text === "string" ? block.text : "";
      })
      .join("");
  }
  return "";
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

function normalizeIncomingItem(raw: Record<string, unknown>, state: ClaudeReduceState): ChatMsg | null {
  const id = asText(raw.id) ?? asText(raw.uuid);
  const type = asText(raw.type);
  if (!id || !type) return null;
  const rawMessage = raw.message && typeof raw.message === "object" && !Array.isArray(raw.message)
    ? asObject(raw.message)
    : undefined;
  const content = typeof raw.content === "string"
    ? raw.content
    : typeof rawMessage?.content === "string"
      ? rawMessage.content
      : "";
  if (type === "user" && isImageDisplayMetadata(toClaudeEntry(raw, content || undefined))) return null;
  const cleaned: Record<string, unknown> = { ...raw };
  delete cleaned.isMeta;
  delete cleaned.message;
  delete cleaned.uuid;
  const row: ChatMsg = {
    ...(cleaned as unknown as ChatMsg),
    id,
    type,
    content,
    seq: state.streamItems[id]?.seq ?? state.items[id]?.seq ?? state.seq + 1,
  };
  return row;
}

export function runtimeReduce(
  ctx: RuntimeContext,
  raw: JsonValue,
  frames: readonly RuntimeFrame[],
): RuntimeReduction {
  const state = initState(ctx, raw);
  const events: AgentEvent[] = [];

  for (const frame of frames) {
    const params = asObject(frame.params);

    if (frame.kind === "notification" && frame.method === "account/updated") {
      events.push(accountAuthEvent(params));
      continue;
    }

    const frameThreadId = asText(params.threadId) ?? asText(params.sessionId);
    if (!ctx.threadId || frameThreadId !== ctx.threadId) {
      continue;
    }
    const threadId = ctx.threadId;
    const turnId = asText(params.turnId);

    if (frame.kind === "request") {
      if (frame.method === "permission/request") {
        events.push(...buildPermissionPromptEvent(threadId, frame.requestId, params, turnId));
      } else if (frame.method === "question/request") {
        events.push(...buildQuestionPromptEvent(threadId, frame.requestId, params, turnId));
      }
      continue;
    }

    switch (frame.method) {
      case "session/updated": {
        const model = asText(params.model);
        const effort = asText(params.effort);
        const mode = asText(params.mode);
        const commands = normalizeCommands(params.commands);
        if (model || effort || mode || commands) {
          events.push({
            kind: "controlsConfirmed",
            threadId,
            settings: {
              ...(model ? { model } : {}),
              ...(effort ? { effort } : {}),
              ...(mode ? { mode } : {}),
              ...(commands ? { commands } : {}),
            },
          });
        }
        break;
      }
      case "turn/started": {
        if (!turnId || state.completedTurns.includes(turnId)) break;
        state.activeTurnId = turnId;
        delete state.lastSuccessfulTurnId;
        events.push({ kind: "turnState", threadId, turnId, state: "working" });
        break;
      }
      case "user/delivered": {
        const sendId = asText(params.sendId);
        const itemId = asText(params.itemId);
        if (!turnId || !sendId || !itemId || state.evidencedSends.includes(sendId)) break;
        const claim = ctx.claimedSends.find((c) => c.sendId === sendId && c.threadId === threadId);
        if (!claim) break;
        state.evidencedSends.push(sendId);
        const userRow = stamp(state, {
          id: itemId,
          seq: state.seq + 1,
          type: "user",
          content: claim.input.text,
          ...(claim.input.attachments.length > 0
            ? { attachments: [...claim.input.attachments] }
            : {}),
        }, turnId);
        events.push(
          { kind: "chatItem", threadId, item: userRow },
          { kind: "sendEvidence", threadId, sendId, turnId, itemId },
        );
        break;
      }
      case "turn/completed": {
        if (!turnId || state.completedTurns.includes(turnId)) break;
        state.completedTurns.push(turnId);
        if (state.activeTurnId === turnId) {
          delete state.activeTurnId;
        }
        const status = asText(params.status);
        const errorText = asText(params.error);
        if (errorText) {
          const row = stamp(state, {
            id: `${turnId}:error`,
            seq: state.seq + 1,
            type: "system",
            content: errorText,
            systemSubtype: "api_error",
          }, turnId);
          events.push({ kind: "chatItem", threadId, item: row });
        }
        const detail = status === "interrupted" ? "interrupted" : status === "failed" ? "failed" : undefined;
        if (detail) {
          delete state.lastSuccessfulTurnId;
        } else {
          state.lastSuccessfulTurnId = turnId;
        }
        events.push({
          kind: "turnState",
          threadId,
          turnId,
          state: "idle",
          ...(detail ? { detail } : {}),
        });
        break;
      }
      case "prompt/suggestion": {
        const suggestion = asText(params.suggestion)?.trim();
        if (
          !turnId
          || !suggestion
          || state.activeTurnId
          || state.lastSuccessfulTurnId !== turnId
          || state.suggestedTurns.includes(turnId)
        ) {
          break;
        }
        state.suggestedTurns.push(turnId);
        if (state.suggestedTurns.length > 64) {
          state.suggestedTurns.splice(0, state.suggestedTurns.length - 64);
        }
        events.push({
          kind: "promptSuggestion",
          threadId,
          turnId,
          suggestion: suggestion.slice(0, 512),
        });
        break;
      }
      case "item/started":
      case "item/completed": {
        const rawItem = asObject(params.item);
        const parsed = normalizeIncomingItem(rawItem, state);
        if (!parsed) break;
        if (parsed.type === "assistant" || parsed.type === "thinking") {
          const stream = state.streamItems[parsed.id];
          if (stream?.turnId && turnId && stream.turnId !== turnId) {
            break;
          }
          const bytes = utf8ByteLength(parsed.content);
          if (frame.method === "item/started") {
            if (turnId && state.completedTurns.includes(turnId)) break;
            if (stream && (stream.finalized || stream.bytes > bytes || (stream.type === parsed.type && stream.bytes === bytes))) {
              break;
            }
            const seq = stream?.seq ?? state.items[parsed.id]?.seq ?? ++state.seq;
            const ownerTurn = stream?.turnId ?? turnId;
            state.streamItems[parsed.id] = {
              seq,
              type: parsed.type,
              ...(ownerTurn ? { turnId: ownerTurn } : {}),
              bytes,
              finalized: false,
            };
            boundStreamItems(state.streamItems);
            const row: ChatMsg = {
              ...parsed,
              seq,
              ...(ownerTurn && !parsed.toolFlowId ? { toolFlowId: ownerTurn } : {}),
            };
            events.push({ kind: "chatItem", threadId, item: row });
            break;
          }
          const digest = textDigest(parsed.content);
          // Emit the first authoritative final even when local deltas matched length so Rust repairs any missed append.
          if (
            stream?.finalized
            && stream.type === parsed.type
            && stream.bytes === bytes
            && stream.finalDigest === digest
          ) {
            break;
          }
          const seq = stream?.seq ?? state.items[parsed.id]?.seq ?? ++state.seq;
          const ownerTurn = stream?.turnId ?? turnId;
          state.streamItems[parsed.id] = {
            seq,
            type: parsed.type,
            ...(ownerTurn ? { turnId: ownerTurn } : {}),
            bytes,
            finalized: true,
            finalDigest: digest,
          };
          boundStreamItems(state.streamItems);
          const row: ChatMsg = {
            ...parsed,
            seq,
            ...(ownerTurn && !parsed.toolFlowId ? { toolFlowId: ownerTurn } : {}),
          };
          events.push({ kind: "chatItem", threadId, item: row });
          break;
        }
        const prev = state.items[parsed.id];
        if (
          prev
          && prev.type === parsed.type
          && prev.content === parsed.content
          && prev.toolStatus === parsed.toolStatus
          && prev.toolResult === parsed.toolResult
          && prev.toolError === parsed.toolError
          && JSON.stringify(prev.fileDiffs ?? null) === JSON.stringify(parsed.fileDiffs ?? null)
        ) {
          break;
        }
        const row = stamp(state, parsed, turnId);
        events.push({ kind: "chatItem", threadId, item: row });
        break;
      }
      case "item/delta": {
        const structuredItemId = asText(params.itemId);
        const deltaText = typeof params.delta === "string" ? params.delta : undefined;
        if (structuredItemId && deltaText) {
          if (turnId && state.completedTurns.includes(turnId)) break;
          if (
            params.offset !== undefined
            && (typeof params.offset !== "number" || !Number.isSafeInteger(params.offset) || params.offset < 0)
          ) {
            break;
          }
          const stream = state.streamItems[structuredItemId];
          if (stream) {
            if (stream.finalized) break;
            if (stream.turnId && turnId && stream.turnId !== turnId) break;
            const expectedOffset = stream.bytes;
            const reportedOffset = typeof params.offset === "number" ? params.offset : expectedOffset;
            if (reportedOffset === expectedOffset) {
              stream.bytes = expectedOffset + utf8ByteLength(deltaText);
              events.push({
                kind: "chatItemAppend",
                threadId,
                itemId: structuredItemId,
                content: deltaText,
                offset: expectedOffset,
              });
            }
            break;
          }
          const prev = state.items[structuredItemId];
          const itemType = asText(params.itemType) ?? prev?.type ?? "assistant";
          if (!prev) {
            if (params.offset !== undefined && params.offset !== 0) break;
            const seq = ++state.seq;
            const deltaBytes = utf8ByteLength(deltaText);
            if (itemType === "assistant" || itemType === "thinking") {
              state.streamItems[structuredItemId] = {
                seq,
                type: itemType,
                ...(turnId ? { turnId } : {}),
                bytes: deltaBytes,
                finalized: false,
              };
              boundStreamItems(state.streamItems);
              events.push({
                kind: "chatItem",
                threadId,
                item: {
                  id: structuredItemId,
                  seq,
                  type: itemType,
                  content: deltaText,
                  ...(itemType === "thinking" ? { collapsed: true } : {}),
                  ...(turnId ? { toolFlowId: turnId } : {}),
                },
              });
            } else {
              const row = stamp(state, {
                id: structuredItemId,
                seq,
                type: itemType,
                content: deltaText,
              }, turnId);
              events.push({ kind: "chatItem", threadId, item: row });
            }
          } else {
            if (prev.toolFlowId && turnId && prev.toolFlowId !== turnId) break;
            const expectedOffset = utf8ByteLength(prev.content);
            const reportedOffset = typeof params.offset === "number" ? params.offset : expectedOffset;
            if (reportedOffset === expectedOffset) {
              prev.content += deltaText;
              events.push({
                kind: "chatItemAppend",
                threadId,
                itemId: structuredItemId,
                content: deltaText,
                offset: expectedOffset,
              });
            }
          }
          break;
        }

        if (turnId && state.completedTurns.includes(turnId)) break;
        const msg = asObject(params.message);
        const text = extractLegacyDeltaText(msg);
        if (!text || isImageDisplayMetadata(toClaudeEntry(msg, text))) break;
        const nested = asObject(msg.message);
        const itemId = asText(msg.id) ?? asText(msg.uuid) ?? asText(nested.id) ?? `${turnId ?? "turn"}:assistant`;
        const prev = state.items[itemId];
        const msgType = asText(msg.type);
        const itemType = prev?.type ?? (msgType === "user" ? "user" : msgType === "thinking" ? "thinking" : "assistant");
        const row = stamp(state, {
          ...(prev ?? { id: itemId, seq: state.seq + 1, type: itemType, content: "" }),
          content: (prev?.content ?? "") + text,
        }, turnId);
        events.push({ kind: "chatItem", threadId, item: row });
        break;
      }
      case "subagent/updated": {
        const agentId = asText(params.agentId);
        const parentThreadId = asText(params.parentThreadId) ?? threadId;
        const ordinal = asNonNegInt(params.ordinal);
        if (!agentId || agentId === threadId || agentId === parentThreadId || !ordinal || ordinal > 64) {
          break;
        }
        const existing = state.children[agentId];
        if (existing && existing.parentThreadId !== parentThreadId) {
          break;
        }
        if (!existing && Object.keys(state.children).length >= 64) {
          break;
        }
        state.children[agentId] = { parentThreadId, ordinal };
        const agentState = asText(params.state) ?? "running";
        const description = asText(params.description);
        const model = asText(params.model);
        const summary = asText(params.summary);
        const item = stamp(state, {
          id: `agent:${agentId}`,
          seq: state.seq + 1,
          type: "tool_call",
          content: "",
          toolId: agentId,
          toolKind: "agent",
          toolName: "agent_activity",
          toolStatus: agentState === "running" ? "running" : agentState === "failed" ? "error" : "completed",
          ...(summary ? { toolResult: summary } : {}),
          toolInput: {
            agent_id: agentId,
            agent_parent_thread_id: parentThreadId,
            agent_ordinal: ordinal,
            agent_state: agentState,
            agent_binding_nonce: ctx.bindingNonce,
            agent_runtime_epoch: ctx.epoch,
            ...(description ? { agent_description: description } : {}),
            ...(model ? { agent_model: model } : {}),
          },
          collapsed: true,
        }, turnId);
        events.push(
          { kind: "chatItem", threadId, item },
          {
            kind: "turnState",
            threadId: agentId,
            parentThreadId,
            state: agentState === "running" ? "working" : "idle",
            ...(agentState === "failed" ? { detail: "failed" } : {}),
          },
        );
        break;
      }
      case "compaction/completed": {
        delete state.lastSuccessfulTurnId;
        const itemId = asText(params.itemId);
        if (itemId) {
          events.push({ kind: "contextCompacted", threadId, itemId });
        }
        break;
      }
      case "context/updated": {
        const used = asNonNegInt(params.used_tokens);
        const windowTokens = asNonNegInt(params.window_tokens) ?? 0;
        if (used === undefined) break;
        const threshold = asNonNegInt(params.compaction_threshold_tokens);
        const costMicros = asNonNegInt(params.cost_micros);
        events.push({
          kind: "context",
          threadId,
          used_tokens: used,
          window_tokens: windowTokens,
          ...(threshold !== undefined ? { compaction_threshold_tokens: threshold } : {}),
          ...(costMicros !== undefined ? { cost_micros: costMicros } : {}),
        });
        break;
      }
      case "usage/updated": {
        const usage = parseUsage(params, threadId, turnId);
        if (usage) {
          events.push({ kind: "usage", threadId, usage });
        }
        break;
      }
      case "rateLimits/updated": {
        const rateLimits = parseRateLimits(params.rateLimits);
        if (rateLimits.length > 0) {
          events.push({ kind: "rateLimits", threadId, rateLimits });
        }
        break;
      }
      case "request/resolved": {
        const requestId = params.requestId;
        if (typeof requestId === "string" || typeof requestId === "number") {
          events.push({ kind: "promptResolved", threadId, requestId });
        }
        break;
      }
      case "error": {
        delete state.lastSuccessfulTurnId;
        const message = asText(params.message) ?? asText(asObject(params.error).message);
        if (message) {
          const row = stamp(state, {
            id: `${turnId ?? "runtime"}:error`,
            seq: state.seq + 1,
            type: "system",
            content: message,
            systemSubtype: "api_error",
          }, turnId);
          events.push({ kind: "chatItem", threadId, item: row });
        }
        break;
      }
      default:
        break;
    }
  }

  return {
    state: toJson(state),
    events,
  };
}
