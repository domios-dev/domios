import type {
  AgentEvent,
  ChatMsg,
  JsonValue,
  RuntimeCommand,
  RuntimeContext,
  RuntimeFrame,
  RuntimeRateLimit,
  RuntimeReduction,
  RuntimeSettings,
  TokenUsage,
} from "@codeterm/plugin-sdk";
import { accountAuthEvent } from "./runtimeAuth";
import { modelRefusalMessage } from "./models";
import { classifyAccessError, type AccessErrorClass } from "../../provider-shared/accessError";
import { billingRefusal } from "./signals";
import { isImageDisplayMetadata } from "./imageMetadata";
import { buildElicitationPromptEvent } from "./runtimeElicitation";
import { besideTurn, buildPermissionPromptEvent, buildQuestionPromptEvent } from "./runtimePrompts";
import type { ClaudeEntry } from "./session";

interface StreamItemState {
  seq: number;
  type: "assistant" | "thinking";
  turnId?: string;
  bytes: number;
  // Late text without an offset would otherwise start the finished message again.
  finalized: boolean;
}

interface ClaudeReduceState {
  epoch: number;
  bindingNonce: string;
  threadId?: string;
  seq: number;
  activeTurnId?: string;
  lastSuccessfulTurnId?: string;
  // Background work and agents: their updates build on the previous row and can resume after an end.
  items: Record<string, ChatMsg>;
  streamItems: Record<string, StreamItemState>;
  completedTurns: string[];
  evidencedSends: string[];
  withdrawnSends: string[];
  children: Record<string, { parentThreadId: string; ordinal: number }>;
  // The line of the retry Claude makes by itself; it goes away with the next sign of the answer.
  retryRow?: { id: string; turnId?: string };
  turnErrors?: { turnId: string; shown: string[] };
  seenNotices?: Record<string, { message: string; timestamp?: string }>;
}

const SEEN_NOTICES_CAP = 128;

// The host rejects a reducer state above 256 KiB, so every retained collection has a bound.
const STREAM_ITEM_CAP = 256;
const TURN_MARKER_CAP = 128;
const ACTIVITY_STATE_BUDGET_BYTES = 64 * 1024;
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

function isTerminalActivity(row: ChatMsg): boolean {
  const input = asObject(row.toolInput);
  const status = input.background_status ?? input.agent_state;
  return status !== "running";
}

function boundItems(state: ClaudeReduceState): void {
  const activity = Object.entries(state.items).map(([id, row]) => ({ id, bytes: utf8ByteLength(JSON.stringify(row)) }));
  let excess = activity.reduce((sum, row) => sum + row.bytes, 0) - ACTIVITY_STATE_BUDGET_BYTES;
  for (const { id, bytes } of activity) {
    if (excess <= 0) return;
    if (!isTerminalActivity(state.items[id])) continue;
    delete state.items[id];
    excess -= bytes;
  }
  // Running work keeps its identity; only the carried copy of its output preview goes.
  for (const { id } of activity) {
    if (excess <= 0) return;
    const row = state.items[id];
    const { background_output_tail: tail, ...toolInput } = asObject(row?.toolInput);
    if (!row || typeof tail !== "string") continue;
    state.items[id] = { ...row, toolInput: toolInput as ChatMsg["toolInput"] };
    excess -= utf8ByteLength(JSON.stringify(tail));
  }
  for (const { id } of activity) {
    if (excess <= 0) return;
    const row = state.items[id];
    if (!row) continue;
    delete state.items[id];
    excess -= utf8ByteLength(JSON.stringify(row));
  }
}

function rememberMarker(markers: string[], id: string): void {
  markers.push(id);
  if (markers.length > TURN_MARKER_CAP) markers.splice(0, markers.length - TURN_MARKER_CAP);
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
    const seenNotices: Record<string, { message: string; timestamp?: string }> = Object.create(null);
    for (const [k, rawNotice] of Object.entries(asObject(prev.seenNotices))) {
      const entry = asObject(rawNotice);
      if (typeof entry.message === "string" && entry.message) {
        seenNotices[k] = {
          message: entry.message,
          ...(typeof entry.timestamp === "string" && entry.timestamp ? { timestamp: entry.timestamp } : {}),
        };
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
      evidencedSends: Array.isArray(prev.evidencedSends) ? [...(prev.evidencedSends as string[])] : [],
      withdrawnSends: Array.isArray(prev.withdrawnSends) ? [...(prev.withdrawnSends as string[])] : [],
      children,
      ...(prev.retryRow ? { retryRow: prev.retryRow as ClaudeReduceState["retryRow"] } : {}),
      ...(prev.turnErrors ? { turnErrors: prev.turnErrors as ClaudeReduceState["turnErrors"] } : {}),
      ...(Object.keys(seenNotices).length > 0 ? { seenNotices } : {}),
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
    evidencedSends: [],
    withdrawnSends: [],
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

/** A row nothing later extends: the host keeps it, its place and its repeats. */
function stampSettled(state: ClaudeReduceState, row: ChatMsg, turnId?: string): ChatMsg {
  const stamped = stamp(state, row, turnId);
  delete state.items[row.id];
  return stamped;
}

const TURN_ERROR_CAP = 8;
const TURN_ERROR_TEXT = 300;

/** A row id for a new error of the turn, or nothing when Chat already shows this error. */
function turnErrorId(state: ClaudeReduceState, turnId: string, message: string): string | undefined {
  if (state.turnErrors?.turnId !== turnId) state.turnErrors = { turnId, shown: [] };
  const { shown } = state.turnErrors;
  if (shown.some(text => message.includes(text))) return undefined;
  if (shown.length < TURN_ERROR_CAP) shown.push(message.slice(0, TURN_ERROR_TEXT));
  return shown.length === 1 ? `${turnId}:error` : `${turnId}:error:${shown.length}`;
}

const ANSWER_FRAMES = new Set(["item/started", "item/completed", "item/delta", "error", "turn/started", "turn/completed"]);

const RETRY_REASONS: Partial<Record<AccessErrorClass, string>> = {
  authentication: "Claude did not accept the sign-in",
  auth_expiry: "Claude did not accept the sign-in",
  billing: "Claude reported a payment problem",
  usage_limit: "Claude reached a usage limit",
  rate_limit: "Claude is getting too many requests",
};

function retryReason(params: Record<string, unknown>, kind: AccessErrorClass): string {
  if (params.error === "overloaded" || params.errorStatus === 529) return "Claude is overloaded";
  return RETRY_REASONS[kind] ?? "Claude did not answer";
}

function retryText(reason: string, params: Record<string, unknown>): string {
  const delay = asNonNegInt(params.retryDelayMs);
  const attempt = asNonNegInt(params.attempt);
  const max = asNonNegInt(params.maxRetries);
  return `${reason}, trying again${delay ? ` in ${Math.ceil(delay / 1000)} s` : ""}${attempt && max ? `, ${attempt} of ${max}` : ""}`;
}

/** Ended turns refuse late text by turn id, so their finished messages need no mark of their own. */
function forgetTurnText(state: ClaudeReduceState, turnId: string): void {
  for (const [id, stream] of Object.entries(state.streamItems)) {
    if (stream.turnId === turnId && stream.finalized) delete state.streamItems[id];
  }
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
    if (out.length >= 8) break;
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

const BG_TASK_PREFIX = "bg:task:";
const TERMINAL_BG_STATES = new Set(["completed", "failed", "stopped"]);

function isTerminalBgState(value: unknown): boolean {
  return typeof value === "string" && TERMINAL_BG_STATES.has(value);
}

function projectBackgroundTaskRow(
  ctx: RuntimeContext,
  state: ClaudeReduceState,
  rawTask: Record<string, unknown>,
  turnId?: string,
): ChatMsg | null {
  const taskId = asText(rawTask.taskId);
  if (!taskId) return null;
  const rowId = `${BG_TASK_PREFIX}${taskId}`;
  const prev = state.items[rowId];
  const prevInput = asObject(prev?.toolInput);
  const incomingStatus = asText(rawTask.status) ?? "running";
  const incomingRunToken = asText(rawTask.runToken);
  const prevRunToken = asText(prevInput.background_run_token);
  const sameRun = prevRunToken && incomingRunToken
    ? prevRunToken === incomingRunToken
    : !prevRunToken && !incomingRunToken;
  // Late non-terminal progress must not revive a terminal background task for the same run.
  if (
    sameRun
    && isTerminalBgState(prevInput.background_status)
    && incomingStatus === "running"
    && (rawTask.toolUseId === undefined || rawTask.toolUseId === prevInput.background_tool_use_id)
    && rawTask.startedAtMs === prevInput.background_started_at_ms
  ) {
    return null;
  }
  const kind = rawTask.kind === "shell" || rawTask.kind === "subagent" ? rawTask.kind : "unknown";
  const nativeTaskId = asText(rawTask.nativeTaskId);
  const agentId = asText(rawTask.agentId);
  const toolUseId = asText(rawTask.toolUseId) ?? (sameRun ? asText(prevInput.background_tool_use_id) : undefined);
  const handleGeneration = asNonNegInt(rawTask.handleGeneration) ?? 0;
  const startedAtMs = asNonNegInt(rawTask.startedAtMs) ?? (sameRun ? asNonNegInt(prevInput.background_started_at_ms) : undefined);
  const completedAtMs = asNonNegInt(rawTask.completedAtMs);
  const recentSteps = Array.isArray(rawTask.recentSteps)
    ? rawTask.recentSteps.filter((step): step is string => typeof step === "string" && Boolean(step.trim())).slice(-12)
    : sameRun && Array.isArray(prevInput.background_recent_steps)
      ? prevInput.background_recent_steps
      : undefined;
  const incomingOutputSeq = asNonNegInt(rawTask.outputSeq);
  const prevOutputSeq = sameRun ? asNonNegInt(prevInput.background_output_seq) : undefined;
  let outputTail: string | undefined;
  let outputSeq: number | undefined;
  if (typeof rawTask.outputTail === "string") {
    if (prevOutputSeq !== undefined && incomingOutputSeq !== undefined && incomingOutputSeq < prevOutputSeq) {
      outputTail = typeof prevInput.background_output_tail === "string" ? prevInput.background_output_tail : rawTask.outputTail;
      outputSeq = prevOutputSeq;
    } else {
      outputTail = rawTask.outputTail;
      outputSeq = incomingOutputSeq ?? (prevOutputSeq !== undefined ? prevOutputSeq + 1 : 1);
    }
  } else if (sameRun && typeof prevInput.background_output_tail === "string") {
    outputTail = prevInput.background_output_tail;
    outputSeq = prevOutputSeq;
  }
  const nextInput: Record<string, unknown> = {
    background_task_id: taskId,
    ...(nativeTaskId ? { background_native_task_id: nativeTaskId } : {}),
    ...(incomingRunToken ? { background_run_token: incomingRunToken } : {}),
    ...(agentId ? { background_agent_id: agentId } : {}),
    ...(toolUseId ? { background_tool_use_id: toolUseId } : {}),
    background_kind: kind,
    background_status: incomingStatus,
    background_is_backgrounded: rawTask.isBackgrounded === true,
    background_can_stop: rawTask.canStop === true
      && incomingStatus === "running"
      && rawTask.stopping !== true
      && rawTask.stopUnconfirmed !== true
      && Boolean(nativeTaskId && incomingRunToken && handleGeneration > 0),
    background_stopping: rawTask.stopping === true && incomingStatus === "running",
    ...(rawTask.stopUnconfirmed === true && incomingStatus === "running" ? { background_stop_unconfirmed: true } : {}),
    ...(asText(rawTask.label) ? { background_label: asText(rawTask.label) } : {}),
    ...(asText(rawTask.command) ? { background_command: asText(rawTask.command) } : {}),
    ...(asText(rawTask.description) ? { background_description: asText(rawTask.description) } : {}),
    ...(asText(rawTask.progress) ? { background_progress: asText(rawTask.progress) } : {}),
    ...(asText(rawTask.summary) ? { background_summary: asText(rawTask.summary) } : {}),
    ...(asText(rawTask.model) ? { background_model: asText(rawTask.model) } : {}),
    ...(typeof rawTask.exitCode === "number" && Number.isSafeInteger(rawTask.exitCode) ? { background_exit_code: rawTask.exitCode } : {}),
    ...(startedAtMs !== undefined ? { background_started_at_ms: startedAtMs } : {}),
    ...(completedAtMs !== undefined ? { background_completed_at_ms: completedAtMs } : {}),
    ...(asText(rawTask.outputPath) ? { background_output_path: asText(rawTask.outputPath) } : {}),
    ...(outputTail !== undefined ? { background_output_tail: outputTail } : {}),
    ...(outputSeq !== undefined ? { background_output_seq: outputSeq } : {}),
    ...(recentSteps?.length ? { background_recent_steps: recentSteps } : {}),
    background_handle_generation: handleGeneration,
    background_binding_nonce: ctx.bindingNonce,
    background_runtime_epoch: ctx.epoch,
  };
  return stamp(state, {
    id: rowId,
    seq: prev?.seq ?? state.seq + 1,
    type: "custom",
    content: "",
    ...(startedAtMs !== undefined ? { timestamp: new Date(startedAtMs).toISOString() } : {}),
    toolName: "background_task",
    toolBackgroundTaskId: taskId,
    toolInput: nextInput,
  }, turnId);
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

const PROMPT_EVENTS: Record<string, typeof buildPermissionPromptEvent | undefined> = {
  "permission/request": buildPermissionPromptEvent,
  "question/request": buildQuestionPromptEvent,
  "elicitation/request": buildElicitationPromptEvent,
};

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
      const build = PROMPT_EVENTS[frame.method];
      const prompt = build?.(threadId, frame.requestId, params, turnId) ?? [];
      events.push(...(params.outlivesTurn === true ? besideTurn(prompt) : prompt));
      continue;
    }

    if (state.retryRow && ANSWER_FRAMES.has(frame.method)) {
      const { id, turnId: retriedTurn } = state.retryRow;
      delete state.retryRow;
      // Chat does not show a system row without text, so an empty one takes the line away.
      const row = stampSettled(state, { id, seq: state.seq + 1, type: "system", content: "", systemSubtype: "provider_retry" }, retriedTurn);
      events.push({ kind: "chatItem", threadId, item: row });
    }

    switch (frame.method) {
      case "session/updated": {
        const model = asText(params.model);
        const effort = asText(params.effort);
        const mode = asText(params.mode);
        const planReturnMode = asText(params.planReturnMode);
        const commands = normalizeCommands(params.commands);
        const models = Array.isArray(params.models) && params.models.length ? params.models as RuntimeSettings["models"] : undefined;
        const chosenModel = params.chosenModel === true && Boolean(model);
        const chosenEffort = params.chosenEffort === true && Boolean(effort);
        if (model || effort || mode || commands || models) {
          events.push({
            kind: "controlsConfirmed",
            threadId,
            settings: {
              ...(model ? { model } : {}),
              ...(effort ? { effort } : {}),
              ...(mode ? { mode } : {}),
              ...(planReturnMode ? { planReturnMode } : {}),
              ...(commands ? { commands } : {}),
              ...(models ? { models } : {}),
              ...(chosenModel ? { chosenModel: true } : {}),
              ...(chosenEffort ? { chosenEffort: true } : {}),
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
        rememberMarker(state.evidencedSends, sendId);
        const userRow = stampSettled(state, {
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
      case "user/withdrawn": {
        const sendId = asText(params.sendId);
        const key = turnId && sendId ? `${turnId}:${sendId}` : undefined;
        if (
          !turnId
          || !sendId
          || !key
          || state.evidencedSends.includes(sendId)
          || state.withdrawnSends.includes(key)
        ) break;
        if (!ctx.claimedSends.some((c) => c.sendId === sendId && c.threadId === threadId)) break;
        // Track withdrawal per (turn, send) so a re-queued send with the same sendId can still be delivered or withdrawn on a later turn.
        rememberMarker(state.withdrawnSends, key);
        events.push({ kind: "sendWithdrawn", threadId, sendId, turnId });
        break;
      }
      case "turn/completed": {
        if (!turnId || state.completedTurns.includes(turnId)) break;
        rememberMarker(state.completedTurns, turnId);
        forgetTurnText(state, turnId);
        if (state.activeTurnId === turnId) {
          delete state.activeTurnId;
        }
        const status = asText(params.status);
        const rawErrorText = asText(params.error);
        const errorText = rawErrorText && modelRefusalMessage(rawErrorText, ctx.settings.model, params.errorKind);
        const errorId = errorText && turnErrorId(state, turnId, errorText);
        if (errorText && errorId) {
          const row = stampSettled(state, {
            id: errorId,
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
        ) {
          break;
        }
        delete state.lastSuccessfulTurnId;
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
          const seq = stream?.seq ?? state.items[parsed.id]?.seq ?? ++state.seq;
          const ownerTurn = stream?.turnId ?? turnId;
          state.streamItems[parsed.id] = {
            seq,
            type: parsed.type,
            ...(ownerTurn ? { turnId: ownerTurn } : {}),
            bytes,
            finalized: true,
          };
          if (ownerTurn && state.completedTurns.includes(ownerTurn)) delete state.streamItems[parsed.id];
          boundStreamItems(state.streamItems);
          const row: ChatMsg = {
            ...parsed,
            seq,
            ...(ownerTurn && !parsed.toolFlowId ? { toolFlowId: ownerTurn } : {}),
          };
          events.push({ kind: "chatItem", threadId, item: row });
          break;
        }
        const row = stampSettled(state, parsed, turnId);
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
        const prevRow = state.items[`agent:${agentId}`];
        const prevInput = asObject(prevRow?.toolInput);
        const agentState = asText(params.state) ?? "running";
        const incomingRunToken = asText(params.runToken);
        const prevRunToken = asText(prevInput.background_run_token);
        const sameRun = prevRunToken && incomingRunToken
          ? prevRunToken === incomingRunToken
          : !prevRunToken && !incomingRunToken;
        const prevStarted = asNonNegInt(prevInput.background_started_at_ms);
        const incomingStarted = asNonNegInt(params.startedAtMs);
        if (
          sameRun
          && isTerminalBgState(prevInput.agent_state)
          && agentState === "running"
          && incomingStarted === prevStarted
        ) {
          break;
        }
        const description = asText(params.description) ?? (sameRun ? asText(prevInput.agent_description) : undefined);
        const model = asText(params.model) ?? (sameRun ? asText(prevInput.agent_model) : undefined);
        const summary = asText(params.summary);
        const nativeTaskId = asText(params.taskId) ?? (sameRun ? asText(prevInput.background_task_id) : undefined);
        const toolUseId = asText(params.toolUseId) ?? (sameRun ? asText(prevInput.background_tool_use_id) : undefined);
        const handleGeneration = asNonNegInt(params.handleGeneration) ?? 0;
        const progress = asText(params.progress);
        const recentSteps = Array.isArray(params.recentSteps)
          ? params.recentSteps.filter((step): step is string => typeof step === "string" && Boolean(step.trim())).slice(-12)
          : undefined;
        const startedAtMs = incomingStarted ?? (sameRun ? prevStarted : undefined);
        const completedAtMs = asNonNegInt(params.completedAtMs);
        const toolStatus = agentState === "running"
          ? "running"
          : agentState === "failed"
            ? "error"
            : agentState === "stopped"
              ? "interrupted"
              : "completed";
        const canStopAgent = params.canStop === true
          && agentState === "running"
          && params.stopping !== true
          && params.stopUnconfirmed !== true
          && Boolean(nativeTaskId && incomingRunToken && handleGeneration > 0);
        const item = stamp(state, {
          id: `agent:${agentId}`,
          seq: state.seq + 1,
          type: "tool_call",
          content: "",
          ...(startedAtMs !== undefined ? { timestamp: new Date(startedAtMs).toISOString() } : {}),
          toolId: agentId,
          toolKind: "agent",
          toolName: "agent_activity",
          toolStatus,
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
            ...(nativeTaskId ? { background_task_id: nativeTaskId } : {}),
            ...(incomingRunToken ? { background_run_token: incomingRunToken } : {}),
            ...(handleGeneration > 0 ? { background_handle_generation: handleGeneration } : {}),
            ...(toolUseId ? { background_tool_use_id: toolUseId } : {}),
            ...(typeof params.isBackgrounded === "boolean" ? { background_is_backgrounded: params.isBackgrounded } : {}),
            ...(canStopAgent ? { background_can_stop: true } : {}),
            ...(params.stopping === true && agentState === "running" ? { background_stopping: true } : {}),
            ...(params.stopUnconfirmed === true && agentState === "running" ? { background_stop_unconfirmed: true } : {}),
            ...(progress ? { background_progress: progress } : {}),
            ...(startedAtMs !== undefined ? { background_started_at_ms: startedAtMs } : {}),
            ...(completedAtMs !== undefined ? { background_completed_at_ms: completedAtMs } : {}),
            ...(recentSteps?.length ? { agent_actions: recentSteps.map((step, index) => ({ id: `${agentId}:step:${index}`, kind: "generic", summary: step, status: index === recentSteps.length - 1 && agentState === "running" ? "pending" : "success" })) } : {}),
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
            ...(agentState === "failed" ? { detail: "failed" } : agentState === "stopped" ? { detail: "interrupted" } : {}),
          },
        );
        break;
      }
      case "background/taskUpdated": {
        const rawTask = asObject(params.task);
        const row = projectBackgroundTaskRow(ctx, state, rawTask, turnId);
        if (row) {
          events.push({ kind: "chatItem", threadId, item: row });
        }
        break;
      }
      case "background/tasksChanged": {
        const list = Array.isArray(params.tasks) ? params.tasks : [];
        const presentRowIds = new Set<string>();
        for (const entry of list) {
          const rawTask = asObject(entry);
          const row = projectBackgroundTaskRow(ctx, state, rawTask, turnId);
          if (row) {
            presentRowIds.add(row.id);
            events.push({ kind: "chatItem", threadId, item: row });
          }
        }
        for (const [id, existingRow] of Object.entries(state.items)) {
          if (!id.startsWith(BG_TASK_PREFIX) || presentRowIds.has(id)) continue;
          const prevInput = asObject(existingRow.toolInput);
          if (prevInput.background_status !== "running") continue;
          const updated = stamp(state, {
            ...existingRow,
            toolInput: {
              ...prevInput,
              background_status: "unknown",
              background_can_stop: false,
              background_stopping: false,
              background_stop_unconfirmed: false,
            },
          }, turnId);
          events.push({ kind: "chatItem", threadId, item: updated });
        }
        break;
      }
      case "compaction/completed": {
        delete state.lastSuccessfulTurnId;
        for (const [id, existingRow] of Object.entries(state.items)) {
          if (!id.startsWith(BG_TASK_PREFIX)) continue;
          const prevInput = asObject(existingRow.toolInput);
          if (prevInput.background_status !== "running") continue;
          const updated = stamp(state, {
            ...existingRow,
            toolInput: {
              ...prevInput,
              background_status: "unknown",
              background_can_stop: false,
              background_stopping: false,
              background_stop_unconfirmed: false,
            },
          }, turnId);
          events.push({ kind: "chatItem", threadId, item: updated });
        }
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
      case "cache/updated": {
        const ttlMs = asNonNegInt(params.ttlMs);
        events.push({
          kind: "promptCache",
          threadId,
          contextTokens: asNonNegInt(params.contextTokens) ?? 0,
          ageMs: asNonNegInt(params.ageMs) ?? 0,
          ...(ttlMs ? { ttlMs } : {}),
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
          const source = params.source === "plan" || params.source === "turn" ? params.source : undefined;
          events.push({ kind: "rateLimits", threadId, rateLimits, ...(source ? { source } : {}) });
        }
        break;
      }
      case "action/denied": {
        const itemId = asText(params.itemId);
        const title = asText(params.title), subject = asText(params.subject), reason = asText(params.reason);
        if (itemId && title && subject) {
          const row = stampSettled(state, {
            id: `${itemId}:denied`,
            seq: state.seq + 1,
            type: "system",
            systemSubtype: "action_denied",
            content: [title, subject, reason && `Reason: ${reason}`].filter(Boolean).join("\n"),
            toolInput: { title, subject, ...(reason ? { reason } : {}) },
          }, turnId);
          events.push({ kind: "chatItem", threadId, item: row });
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
        const rawMessage = asText(params.message) ?? asText(asObject(params.error).message);
        const message = rawMessage && modelRefusalMessage(rawMessage, ctx.settings.model, params.errorKind);
        const errorId = message && (turnId ? turnErrorId(state, turnId, message) : "runtime:error");
        if (message && errorId) {
          const refusal = {error:params.errorKind, message:{content:[{type:"text", text:message}]}};
          const billing = billingRefusal(refusal);
          const kind = classifyAccessError(refusal.error, refusal);
          const row = stampSettled(state, {
            id: errorId,
            seq: state.seq + 1,
            type: "system",
            content: message,
            systemSubtype: "api_error",
            toolInput: {
              class: billing ? "billing" : kind,
              ...(!billing && (kind === "authentication" || kind === "auth_expiry") ? {apiError:kind} : {}),
              ...(billing ? {
                apiError: "billing",
                ...(billing.action_url ? { actionUrl: billing.action_url } : {}),
                remediation: {
                  code: "billing",
                  title: "There is a payment problem with your Claude account",
                  message: "Check the payment to continue.",
                  ...(billing.action_url ? { link: { url: billing.action_url, label: "Open billing" } } : {}),
                  rawDetail: message.slice(0, 4096),
                },
              } : {}),
            },
          }, turnId);
          events.push({ kind: "chatItem", threadId, item: row });
        }
        break;
      }
      case "turn/compacting": {
        if (!turnId || state.completedTurns.includes(turnId)) break;
        events.push({ kind: "turnState", threadId, turnId, state: "working", ...(params.compacting === true ? { detail: "compacting" } : {}) });
        break;
      }
      case "session/notice": {
        // At most three bytes a character, and the host takes 4096 bytes.
        const message = asText(params.message)?.slice(0, 1365).replace(/[\uD800-\uDBFF]$/, "");
        if (!message) break;
        const key = asText(params.key);
        const standing = params.standing === true && Boolean(key);
        const prior = standing && key ? state.seenNotices?.[key] : undefined;
        if (prior && prior.message === message) break;
        const timestamp = prior?.timestamp ?? asText(params.timestamp);
        if (standing && key) {
          const seen = (state.seenNotices ??= Object.create(null));
          if (!(key in seen)) {
            const keys = Object.keys(seen);
            if (keys.length >= SEEN_NOTICES_CAP) delete seen[keys[0]];
          }
          seen[key] = { message, ...(timestamp ? { timestamp } : {}) };
        }
        events.push({ kind: "notice", threadId, message });
        // The notice above is one slot that the next one takes; the row stays in the conversation.
        const row = stampSettled(state, {
          id: `notice:${key ?? `${ctx.epoch}:${state.seq + 1}`}`,
          seq: state.seq + 1,
          type: "system",
          systemSubtype: "runtime_warning",
          content: message,
          ...(timestamp ? { timestamp } : {}),
        }, turnId);
        events.push({ kind: "chatItem", threadId, item: row });
        break;
      }
      case "api/retry": {
        if (!turnId || state.completedTurns.includes(turnId)) break;
        state.retryRow ??= { id: `${turnId}:retry:${state.seq + 1}`, turnId };
        const kind = classifyAccessError(params.error, { status: params.errorStatus });
        const row = stampSettled(state, {
          id: state.retryRow.id,
          seq: state.seq + 1,
          type: "system",
          content: retryText(retryReason(params, kind), params),
          systemSubtype: "provider_retry",
          toolInput: { class: kind },
        }, turnId);
        events.push({ kind: "chatItem", threadId, item: row });
        break;
      }
      default:
        break;
    }
  }

  boundItems(state);
  return {
    state: toJson(state),
    events,
  };
}
