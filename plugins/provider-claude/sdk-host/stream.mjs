import { makeRpcNotification, redactText } from "./protocol.mjs";
import {
  compareQueryFingerprints,
  matchesReusableModel,
  matchesReusablePermissionMode,
} from "./controls.mjs";
import {
  compactionThresholdFromWindow,
  computeToolDiffs,
  extractContextTokens,
  extractModelUsageTotals,
  extractToolResultText,
  isImageDisplayMetadata,
  mapRateLimitEvent,
  promptCacheTtlMs,
  summarizeToolCall,
} from "./messages.mjs";

import {
  createBackgroundTaskLedger,
  handleSdkTaskMessage,
  hasLiveBackgroundTasks,
  reconcileToolResultBackgroundWork,
  recordObservedToolCall,
} from "./backgroundTasks.mjs";
import { resolveLiveAssistantForkCursor } from "./forkCursor.mjs";
import { createMidTurnInput } from "./midTurnInput.mjs";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function extractMsgSessionId(msg) {
  return typeof msg?.session_id === "string" && msg.session_id.trim()
    ? msg.session_id.trim()
    : null;
}

// Pin root session identity strictly from guarded initial init/deferred-fork proof,
// and reject any foreign-session frame before it can mutate state or consume acceptance.
export function validateAndBindRootSession(session, msg, {
  allowFreshInitBind = false,
  allowDeferredForkBind = false,
  forkSourceId = null,
  expectedUserUuid = null,
  onSessionUpdated = () => {},
} = {}) {
  if (!session) return { accepted: false, threadId: "", msgSessionId: null };
  const msgSessionId = extractMsgSessionId(msg);

  if (!session.identityPinned && msgSessionId && UUID_RE.test(msgSessionId)) {
    const isSystemInit = msg?.type === "system" && msg?.subtype === "init";
    const isOwnUserEcho = msg?.type === "user"
      && msg?.parent_tool_use_id == null
      && typeof msg?.uuid === "string"
      && Boolean(expectedUserUuid)
      && msg.uuid.trim() === expectedUserUuid
      && !isLocalCommandEcho(msg);

    if (allowFreshInitBind && isSystemInit) {
      const changed = session.sessionId !== msgSessionId;
      session.sessionId = msgSessionId;
      session.identityPinned = true;
      if (changed) onSessionUpdated();
      return { accepted: true, threadId: session.sessionId, msgSessionId };
    }

    if (
      allowDeferredForkBind
      && msgSessionId !== forkSourceId
      && (isSystemInit || isOwnUserEcho)
    ) {
      const changed = session.sessionId !== msgSessionId;
      session.sessionId = msgSessionId;
      session.identityPinned = true;
      if (changed) onSessionUpdated();
      return { accepted: true, threadId: session.sessionId, msgSessionId };
    }
  }

  if (msgSessionId !== null && msgSessionId !== session.sessionId) {
    return { accepted: false, threadId: session.sessionId, msgSessionId };
  }
  return { accepted: true, threadId: session.sessionId, msgSessionId };
}

export function normalizeCommandsList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of raw) {
    if (out.length >= 128) break;
    if (typeof entry === "string" && entry.trim()) {
      const name = entry.trim().replace(/^\/+/, "");
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push({ name });
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const rawName = typeof entry.name === "string" ? entry.name.trim().replace(/^\/+/, "") : "";
    if (!rawName || seen.has(rawName)) continue;
    seen.add(rawName);
    const cmd = { name: rawName };
    if (typeof entry.description === "string" && entry.description.trim()) {
      cmd.description = entry.description.trim().slice(0, 256);
    }
    if (typeof entry.argumentHint === "string" && entry.argumentHint.trim()) {
      cmd.argumentHint = entry.argumentHint.trim().slice(0, 128);
    }
    out.push(cmd);
  }
  return out;
}

export function createTurnStreamState({
  expectedUserUuid = null, sendId = "", userText = "", attachments = [], midTurn = createMidTurnInput(),
  cliStarted = false,
} = {}) {
  return {
    cliStarted, interrupted: false,
    msgOrdinal: 0, currentMessageId: null, currentStopReason: null,
    blocksByIndex: new Map(), finalizedBlockIndices: new Set(),
    blockCursorByMsgId: new Map(), seenUuidBlockByMsgId: new Map(),
    toolUseMsgIds: new Set(), seenAssistantCursorUuids: new Set(),
    streamedItemIds: new Set(), toolsById: new Map(),
    latestContextTokens: null, emittedResultUsage: false,
    expectedUserUuid, sendId, userText, attachments, midTurn,
    sawUserAccepted: false, sawSubstantiveOutput: false, sawResult: false,
    preResultSuggestionCount: 0, resultOutcome: null, resultError: null, errorKind: null,
  };
}

function isLocalCommandEcho(msg) {
  const content = msg?.message?.content;
  return typeof content === "string" && content.startsWith("<local-command-stdout>");
}

function handleStreamEvent(ctx, threadId, turnId, event, streamState) {
  if (!event || typeof event !== "object") return;
  const { emit, session, onSessionUpdated } = ctx;
  if (event.type === "message_start") {
    const msg = event.message && typeof event.message === "object" ? event.message : {};
    streamState.currentMessageId = typeof msg.id === "string" && msg.id
      ? msg.id
      : `${turnId}:msg:${++streamState.msgOrdinal}`;
    streamState.currentStopReason = null;
    streamState.blocksByIndex.clear();
    streamState.finalizedBlockIndices.clear();
    if (typeof msg.model === "string" && msg.model) {
      ctx.onObservedRuntimeState?.({ model: msg.model });
      if (session && msg.model !== session.model) {
        session.model = msg.model;
        onSessionUpdated();
      }
    }
    if (msg.usage) {
      const used = extractContextTokens(msg.usage);
      if (used !== null) {
        streamState.latestContextTokens = used;
        emit(makeRpcNotification("context/updated", {
          threadId,
          used_tokens: used,
          window_tokens: session?.lastContextWindow || 0,
          ...(session?.lastAutoCompactWindow
            ? { compaction_threshold_tokens: compactionThresholdFromWindow(session.lastAutoCompactWindow, session.lastContextWindow) }
            : {}),
        }));
      }
    }
    return;
  }

  if (event.type === "content_block_start") {
    const index = Number(event.index);
    const block = event.content_block && typeof event.content_block === "object" ? event.content_block : {};
    const msgId = streamState.currentMessageId || `${turnId}:msg:0`;
    if (block.type === "text") {
      const itemId = `${msgId}:text:${index}`;
      const initialText = typeof block.text === "string" ? block.text : "";
      const rec = {
        itemId,
        kind: "assistant",
        text: initialText,
        bytes: Buffer.byteLength(initialText, "utf8"),
      };
      streamState.blocksByIndex.set(index, rec);
      streamState.streamedItemIds.add(itemId);
      emit(makeRpcNotification("item/started", {
        threadId,
        turnId,
        item: { id: itemId, type: "assistant", content: rec.text },
      }));
    } else if (block.type === "thinking") {
      const itemId = `${msgId}:thinking:${index}`;
      const initialThinking = typeof block.thinking === "string" ? block.thinking : "";
      const rec = {
        itemId,
        kind: "thinking",
        text: initialThinking,
        bytes: Buffer.byteLength(initialThinking, "utf8"),
      };
      streamState.blocksByIndex.set(index, rec);
      streamState.streamedItemIds.add(itemId);
      emit(makeRpcNotification("item/started", {
        threadId,
        turnId,
        item: { id: itemId, type: "thinking", content: rec.text, collapsed: true },
      }));
    } else if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
      streamState.toolUseMsgIds.add(msgId);
      const { toolKind, toolArgs } = summarizeToolCall(block.name, block.input);
      const rec = {
        itemId: block.id,
        kind: "tool_call",
        toolName: block.name,
        toolKind,
        inputJson: "",
        input: block.input && typeof block.input === "object" ? block.input : {},
      };
      streamState.blocksByIndex.set(index, rec);
      streamState.streamedItemIds.add(block.id);
      streamState.toolsById.set(block.id, rec);
      emit(makeRpcNotification("item/started", {
        threadId,
        turnId,
        item: {
          id: block.id,
          type: "tool_call",
          content: "",
          toolId: block.id,
          toolName: block.name,
          toolKind,
          toolStatus: "running",
          ...(toolArgs ? { toolArgs } : {}),
          toolInput: rec.input,
          collapsed: true,
        },
      }));
    }
    return;
  }

  if (event.type === "content_block_delta") {
    const index = Number(event.index);
    const rec = streamState.blocksByIndex.get(index);
    const delta = event.delta && typeof event.delta === "object" ? event.delta : {};
    if (!rec) return;
    if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text) {
      const offset = rec.bytes;
      rec.bytes += Buffer.byteLength(delta.text, "utf8");
      rec.text += delta.text;
      emit(makeRpcNotification("item/delta", {
        threadId,
        turnId,
        itemId: rec.itemId,
        itemType: rec.kind,
        delta: delta.text,
        offset,
      }));
    } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking) {
      const offset = rec.bytes;
      rec.bytes += Buffer.byteLength(delta.thinking, "utf8");
      rec.text += delta.thinking;
      emit(makeRpcNotification("item/delta", {
        threadId,
        turnId,
        itemId: rec.itemId,
        itemType: "thinking",
        delta: delta.thinking,
        offset,
      }));
    } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
      rec.inputJson += delta.partial_json;
    }
    return;
  }

  if (event.type === "message_delta") {
    if (typeof event.delta?.stop_reason === "string" && event.delta.stop_reason) streamState.currentStopReason = event.delta.stop_reason;
    return;
  }

  if (event.type === "content_block_stop") {
    const index = Number(event.index);
    const rec = streamState.blocksByIndex.get(index);
    if (!rec || rec.kind !== "tool_call" || !rec.inputJson) return;
    try {
      const parsed = JSON.parse(rec.inputJson);
      if (parsed && typeof parsed === "object") {
        rec.input = parsed;
        recordObservedToolCall(session, rec.itemId, rec.toolName, parsed);
        const { toolKind, toolArgs } = summarizeToolCall(rec.toolName, parsed);
        const diffs = computeToolDiffs(rec.toolName, parsed, null);
        emit(makeRpcNotification("item/completed", {
          threadId,
          turnId,
          item: {
            id: rec.itemId,
            type: "tool_call",
            content: "",
            toolId: rec.itemId,
            toolName: rec.toolName,
            toolKind,
            toolStatus: "running",
            ...(toolArgs ? { toolArgs } : {}),
            toolInput: parsed,
            ...(diffs?.length ? { fileDiffs: diffs } : {}),
            collapsed: true,
          },
        }));
      }
    } catch {
      // Final assistant block will supply the complete parsed input.
    }
  }
}

function resolveAssistantSingleBlockIndex(msgId, msg, block, streamState) {
  const rawUuid = typeof msg.uuid === "string" && msg.uuid.trim() ? msg.uuid.trim() : null;
  const uuidKey = rawUuid ? `${msgId}:${rawUuid}` : null;
  const apiIdx = typeof msg.apiBlockIndex === "number"
    && Number.isSafeInteger(msg.apiBlockIndex)
    && msg.apiBlockIndex >= 0
    ? msg.apiBlockIndex
    : null;
  if (apiIdx !== null) {
    if (uuidKey) streamState.seenUuidBlockByMsgId.set(uuidKey, apiIdx);
    streamState.blockCursorByMsgId.set(msgId, Math.max(streamState.blockCursorByMsgId.get(msgId) ?? 0, apiIdx + 1));
    if (msgId === streamState.currentMessageId) streamState.finalizedBlockIndices.add(apiIdx);
    return apiIdx;
  }
  if (uuidKey && streamState.seenUuidBlockByMsgId.has(uuidKey)) {
    return streamState.seenUuidBlockByMsgId.get(uuidKey);
  }
  if (msgId === streamState.currentMessageId && streamState.blocksByIndex.size > 0) {
    const expectedKind = block?.type === "thinking"
      ? "thinking"
      : block?.type === "text"
        ? "assistant"
        : block?.type === "tool_use"
          ? "tool_call"
          : null;
    if (expectedKind) {
      const entries = [...streamState.blocksByIndex.entries()].sort((a, b) => a[0] - b[0]);
      const matches = entries.filter(([, rec]) => (
        expectedKind === "tool_call" ? rec.kind === "tool_call" && rec.itemId === block.id : rec.kind === expectedKind
      ));
      const unfinalized = matches.find(([idx]) => !streamState.finalizedBlockIndices.has(idx));
      const chosen = unfinalized ?? (matches.length === 1 ? matches[0] : null);
      if (chosen) {
        const [idx] = chosen;
        streamState.finalizedBlockIndices.add(idx);
        if (uuidKey) streamState.seenUuidBlockByMsgId.set(uuidKey, idx);
        streamState.blockCursorByMsgId.set(msgId, Math.max(streamState.blockCursorByMsgId.get(msgId) ?? 0, idx + 1));
        return idx;
      }
    }
  }
  if (uuidKey) {
    const idx = streamState.blockCursorByMsgId.get(msgId) ?? 0;
    streamState.seenUuidBlockByMsgId.set(uuidKey, idx);
    streamState.blockCursorByMsgId.set(msgId, idx + 1);
    return idx;
  }
  return 0;
}

function handleAssistantMessage(ctx, threadId, turnId, msg, streamState) {
  const { emit, session, onSessionUpdated } = ctx;
  const isSubagentMessage = Boolean(msg.parent_tool_use_id);
  const inner = msg.message && typeof msg.message === "object" ? msg.message : {};
  const msgId = typeof inner.id === "string" && inner.id
    ? inner.id
    : streamState.currentMessageId || `${turnId}:msg:${++streamState.msgOrdinal}`;

  if (!isSubagentMessage && typeof inner.model === "string" && inner.model && inner.model !== "<synthetic>") {
    ctx.onObservedRuntimeState?.({ model: inner.model });
    if (session && session.model !== inner.model) {
      session.model = inner.model;
      onSessionUpdated();
    }
  }

  if (!isSubagentMessage && inner.usage) {
    const used = extractContextTokens(inner.usage);
    if (used !== null) {
      streamState.latestContextTokens = used;
      emit(makeRpcNotification("context/updated", {
        threadId,
        used_tokens: used,
        window_tokens: session?.lastContextWindow || 0,
        ...(session?.lastAutoCompactWindow
          ? { compaction_threshold_tokens: compactionThresholdFromWindow(session.lastAutoCompactWindow, session.lastContextWindow) }
          : {}),
      }));
    }
  }

  if (isSubagentMessage) return;
  if (typeof msg.error === "string") streamState.errorKind = msg.error;
  const cursorInfo = resolveLiveAssistantForkCursor(msg, threadId, streamState);

  if (typeof inner.content === "string") {
    if (inner.content) {
      emit(makeRpcNotification("item/completed", {
        threadId, turnId,
        item: { id: `${msgId}:text:0`, type: "assistant", content: inner.content, ...(cursorInfo ? { forkCursor: cursorInfo.uuid } : {}) },
      }));
    }
    return;
  }

  const blocks = Array.isArray(inner.content) ? inner.content : [];
  const singleIdx = blocks.length === 1
    ? resolveAssistantSingleBlockIndex(msgId, msg, blocks[0], streamState)
    : null;
  if (blocks.length > 1) {
    streamState.blockCursorByMsgId.set(
      msgId,
      Math.max(streamState.blockCursorByMsgId.get(msgId) ?? 0, blocks.length),
    );
  }
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (!block || typeof block !== "object") continue;
    const blockIdx = singleIdx !== null ? singleIdx : i;
    if (blocks.length > 1 && msgId === streamState.currentMessageId) {
      streamState.finalizedBlockIndices.add(blockIdx);
    }
    if (block.type === "thinking") {
      const thought = typeof block.thinking === "string" ? block.thinking : "";
      if (!thought) continue;
      emit(makeRpcNotification("item/completed", {
        threadId,
        turnId,
        item: { id: `${msgId}:thinking:${blockIdx}`, type: "thinking", content: thought, collapsed: true },
      }));
    } else if (block.type === "text" && typeof block.text === "string" && block.text) {
      const forkCursor = cursorInfo && cursorInfo.lastTextBlockIndex === i ? cursorInfo.uuid : undefined;
      emit(makeRpcNotification("item/completed", {
        threadId,
        turnId,
        item: { id: `${msgId}:text:${blockIdx}`, type: "assistant", content: block.text, ...(forkCursor ? { forkCursor } : {}) },
      }));
    } else if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
      const inputObj = block.input && typeof block.input === "object" ? block.input : {};
      recordObservedToolCall(session, block.id, block.name, inputObj);
      const { toolKind, toolArgs } = summarizeToolCall(block.name, inputObj);
      const diffs = computeToolDiffs(block.name, inputObj, null);
      streamState.toolsById.set(block.id, {
        itemId: block.id,
        toolName: block.name,
        toolKind,
        input: inputObj,
      });
      emit(makeRpcNotification("item/completed", {
        threadId,
        turnId,
        item: {
          id: block.id,
          type: "tool_call",
          content: "",
          toolId: block.id,
          toolName: block.name,
          toolKind,
          toolStatus: "running",
          ...(toolArgs ? { toolArgs } : {}),
          toolInput: inputObj,
          ...(diffs?.length ? { fileDiffs: diffs } : {}),
          collapsed: true,
        },
      }));
    }
  }
}

function handleUserMessage(ctx, threadId, turnId, msg, streamState) {
  const { emit, secrets, session } = ctx;
  const msgSessionId = extractMsgSessionId(msg);
  if (msgSessionId !== null && threadId && msgSessionId !== threadId) {
    return;
  }

  const msgUuid = typeof msg.uuid === "string" && msg.uuid.trim() ? msg.uuid.trim() : null;
  const isRoot = msg.parent_tool_use_id == null;
  // Live delivery proof requires exact own non-empty session_id AND exact own message uuid.
  if (
    isRoot
    && !streamState.sawUserAccepted
    && Boolean(threadId)
    && msgSessionId === threadId
    && streamState.expectedUserUuid
    && msgUuid === streamState.expectedUserUuid
    && !isLocalCommandEcho(msg)
  ) {
    streamState.sawUserAccepted = true;
    if (session) {
      session.persisted = true;
      session.identityPinned = true;
    }
    emit(makeRpcNotification("user/delivered", {
      threadId,
      turnId,
      sendId: streamState.sendId || null,
      itemId: msgUuid,
      userText: streamState.userText,
      attachments: streamState.attachments,
    }));
  }
  const joined = isRoot && threadId && msgSessionId === threadId && msgUuid && !isLocalCommandEcho(msg)
    ? streamState.midTurn.read(msgUuid)
    : null;
  if (joined) {
    if (joined.startsAnswer) {
      // The CLI now answers this message in a native turn of its own, and that result ends ours.
      streamState.resultOutcome = null;
      streamState.resultError = null;
    }
    emit(makeRpcNotification("user/delivered", {
      threadId,
      turnId,
      sendId: joined.sendId || null,
      itemId: msgUuid,
      userText: joined.userText,
      attachments: joined.attachments,
    }));
  }

  const inner = msg.message && typeof msg.message === "object" ? msg.message : {};
  if (!Array.isArray(inner.content)) return;
  for (const block of inner.content) {
    if (!block || typeof block !== "object" || block.type !== "tool_result") continue;
    const toolUseId = typeof block.tool_use_id === "string" ? block.tool_use_id : null;
    if (!toolUseId) continue;
    const rawToolResult = msg.tool_use_result ?? msg.toolUseResult;
    const bgTaskId = reconcileToolResultBackgroundWork(
      ctx,
      threadId,
      turnId,
      toolUseId,
      block,
      rawToolResult,
      ctx.handleGeneration || 0,
    );
    const known = streamState.toolsById.get(toolUseId);
    if (!known) continue;
    const resultText = extractToolResultText(block.content, secrets);
    const stopped = block.is_error === true && streamState.interrupted;
    const isError = block.is_error === true && !stopped;
    const diffs = computeToolDiffs(known.toolName, known.input, rawToolResult);
    const { toolArgs } = summarizeToolCall(known.toolName, known.input);
    emit(makeRpcNotification("item/completed", {
      threadId,
      turnId,
      item: {
        id: toolUseId,
        type: "tool_call",
        content: "",
        toolId: toolUseId,
        toolName: known.toolName,
        toolKind: known.toolKind,
        toolStatus: stopped ? "interrupted" : isError ? "error" : "completed",
        // The text of a stopped call is an instruction to the model, not output.
        ...(stopped ? { toolInterrupted: true } : { toolResult: resultText }),
        toolError: isError,
        toolPairing: "paired",
        ...(bgTaskId ? { toolBackgroundTaskId: bgTaskId } : {}),
        ...(toolArgs ? { toolArgs } : {}),
        toolInput: known.input,
        ...(diffs?.length ? { fileDiffs: diffs } : {}),
        collapsed: true,
      },
    }));
  }
}

export function handleSystemMessage(ctx, threadId, turnId, msg) {
  const { emit, session, secrets, setCommands, onSessionUpdated } = ctx;
  const subtype = typeof msg.subtype === "string" ? msg.subtype : "";
  if (subtype === "init") {
    const cmds = normalizeCommandsList(msg.commands ?? msg.slash_commands);
    if (cmds.length > 0) setCommands(cmds);
    if (typeof msg.model === "string" && msg.model) {
      ctx.onObservedRuntimeState?.({ model: msg.model });
      if (session) session.model = msg.model;
    }
    if (typeof msg.permissionMode === "string" && msg.permissionMode) {
      ctx.onObservedRuntimeState?.({ permissionMode: msg.permissionMode });
      if (session) session.permissionMode = msg.permissionMode;
    }
    onSessionUpdated();
    return;
  }

  if (subtype === "compact_boundary") {
    const itemId = typeof msg.uuid === "string" && msg.uuid ? msg.uuid : `${turnId}:compact`;
    const meta = msg.compact_metadata && typeof msg.compact_metadata === "object" ? msg.compact_metadata : {};
    const postTokens = typeof meta.post_tokens === "number" && Number.isFinite(meta.post_tokens)
      ? Math.max(0, Math.round(meta.post_tokens))
      : 0;
    emit(makeRpcNotification("compaction/completed", { threadId, itemId }));
    emit(makeRpcNotification("context/updated", {
      threadId,
      used_tokens: postTokens,
      window_tokens: session?.lastContextWindow || 0,
    }));
    return;
  }

  if (subtype === "api_retry" || subtype === "api_error") {
    const rawErr = typeof msg.error === "string"
      ? msg.error
      : typeof msg.message === "string"
        ? msg.message
        : null;
    if (rawErr) {
      emit(makeRpcNotification("error", {
        threadId,
        turnId,
        message: redactText(rawErr, secrets),
      }));
    }
    return;
  }

  handleSdkTaskMessage(ctx, threadId, turnId, msg, ctx.handleGeneration || 0);
}

export const DEFAULT_SUGGESTION_TAIL_TIMEOUT_MS = 15_000;
export const DEFAULT_IDLE_QUERY_TTL_MS = 300_000;
const SUGGESTION_TEARDOWN_TIMEOUT_MS = 2_000;
const MAX_SUGGESTION_CHARS = 512;

export function createSessionRecord(launchScope, {
  sessionId, cwd, model = null, effort = null, permissionMode = "default",
  allowDangerouslySkipPermissions = false, allowedTools = [], disallowedTools = [],
  systemPrompt = "", persisted = false, identityPinned = false,
  forkedFrom = null, forkConsumed = false,
}) {
  return {
    sessionId, cwd, model, effort, permissionMode, allowDangerouslySkipPermissions,
    allowedTools: Array.isArray(allowedTools) ? [...allowedTools] : [],
    disallowedTools: Array.isArray(disallowedTools) ? [...disallowedTools] : [],
    systemPrompt, persisted, identityPinned, forkedFrom, forkConsumed,
    knownChildren: new Map(), childOrdinal: 0, backgroundTasks: createBackgroundTaskLedger(),
    lastContextWindow: 0, lastAutoCompactWindow: null, promptCache: null, scope: { ...launchScope },
  };
}

export function resolveTurnOutcome(streamState, aborted, hostCloseReason = null) {
  if (aborted) {
    return { status: "interrupted", error: null };
  }
  if (streamState.resultOutcome === "failed") {
    return { status: "failed", error: streamState.resultError || "Claude turn ended with an error" };
  }
  if (streamState.resultOutcome === "success") {
    if (streamState.sawUserAccepted || streamState.cliStarted) {
      return { status: "completed", error: null };
    }
    return { status: "failed", error: "Claude SDK finished without confirming user message delivery" };
  }
  return {
    status: "failed",
    error: hostCloseReason
      ? `Domios closed the Claude session before its turn finished (${hostCloseReason})`
      : "Claude SDK stream ended without a terminal result",
  };
}

export function emptyPromptStream(signal) {
  return {
    async *[Symbol.asyncIterator]() {
      if (signal?.aborted) return;
      await new Promise((resolve) => {
        if (!signal) {
          resolve();
          return;
        }
        signal.addEventListener("abort", resolve, { once: true });
      });
    },
  };
}

export function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export function classifyPromptSuggestionMessage(msg, threadId, secrets = []) {
  if (!msg || typeof msg !== "object" || msg.type !== "prompt_suggestion") {
    return null;
  }
  const msgSessionId = extractMsgSessionId(msg);
  if (!threadId || msgSessionId !== threadId) {
    return { kind: "rejected_foreign" };
  }
  if (typeof msg.suggestion !== "string") {
    return { kind: "rejected_empty" };
  }
  const trimmed = redactText(msg.suggestion, secrets).trim();
  if (!trimmed) {
    return { kind: "rejected_empty" };
  }
  const uuid = typeof msg.uuid === "string" && msg.uuid.trim() ? msg.uuid.trim() : null;
  return {
    kind: "accepted",
    suggestion: trimmed.slice(0, MAX_SUGGESTION_CHARS),
    uuid,
  };
}

export function extractPromptSuggestionMessage(msg, threadId, secrets = []) {
  const classified = classifyPromptSuggestionMessage(msg, threadId, secrets);
  if (classified?.kind !== "accepted") return null;
  return { suggestion: classified.suggestion, uuid: classified.uuid };
}

export function emitSuggestionDiagnostic(emit, enabled, payload) {
  if (!enabled) return;
  emit(makeRpcNotification("prompt/suggestionDiagnostic", payload));
}

export async function teardownQueryHandle(iterator, queryHandle) {
  const ops = [];
  if (typeof iterator?.return === "function") {
    ops.push(Promise.resolve().then(() => iterator.return()).catch(() => {}));
  }
  if (typeof queryHandle?.close === "function") {
    ops.push(Promise.resolve().then(() => queryHandle.close()).catch(() => {}));
  }
  if (ops.length === 0) return;
  await Promise.race([
    Promise.allSettled(ops),
    new Promise((resolve) => {
      const timer = setTimeout(resolve, SUGGESTION_TEARDOWN_TIMEOUT_MS);
      timer.unref?.();
    }),
  ]);
}

function classifyIdleFrameKind(msg) {
  const type = typeof msg?.type === "string" ? msg.type : "";
  if (type === "system") {
    return msg?.subtype === "session_state_changed" ? "sys_state" : "sys_other";
  }
  if (type === "rate_limit_event") return "rate_limit";
  if (type === "user") return "user";
  if (type === "assistant") return "assistant";
  if (type === "stream_event") return "stream_event";
  if (type === "result") return "result";
  return "other";
}

function emptyPostResultStats() {
  return {
    idleSysState: 0,
    idleOther: 0,
    lastIdleKind: "none",
    preResultSuggestions: 0,
  };
}

export function createReusableQuerySession({
  queryHandle,
  channel,
  queryController,
  fingerprint,
  optionPassed = false,
  emit,
  getSecrets,
  isCurrentSession,
  isClosed,
  handleGeneration = 0,
  onIdleTaskMessage = null,
  onCliTurn = null,
  suggestionTimeoutMs = DEFAULT_SUGGESTION_TAIL_TIMEOUT_MS,
  idleTtlMs = DEFAULT_IDLE_QUERY_TTL_MS,
  onDead = () => {},
}) {
  const iterator = queryHandle[Symbol.asyncIterator]();
  const observed = { model: null, permissionMode: null };
  let initAck = typeof queryHandle?.initializationResult === "function" ? "pending" : "unsupported";
  if (initAck === "pending") {
    Promise.resolve(queryHandle.initializationResult()).then(
      () => { initAck = "ok"; },
      () => { initAck = "error"; },
    );
  }
  let dead = false;
  let sendCount = 0;
  let currentTurn = null;
  let streamEndOutcome = null;
  let hostCloseReason = null;
  let suggestionWindow = null;
  let lastSuggestionDiag = null;
  let bufferedPostResultSuggestion = null;
  // A CLI turn can open while the previous turn is still being settled; its frames wait here in order.
  const heldFrames = [];
  let postResultStats = emptyPostResultStats();
  let idleTimer = null;
  let teardownPromise = null;
  let windowSeq = 0;

  const clearIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const recordNonSuggestionIdleFrame = (msg) => {
    const kind = classifyIdleFrameKind(msg);
    const target = suggestionWindow || postResultStats;
    if (kind === "sys_state") {
      target.idleSysState = Math.min(65535, target.idleSysState + 1);
    } else {
      target.idleOther = Math.min(65535, target.idleOther + 1);
    }
    target.lastIdleKind = kind;
  };

  const closeSuggestionWindow = (fallbackOutcome, stageAtEnd = "post_result_tail") => {
    if (!suggestionWindow) return;
    const win = suggestionWindow;
    suggestionWindow = null;
    windowSeq += 1;
    clearTimeout(win.timer);
    const outcome = fallbackOutcome === "timeout" ? win.rejectedOutcome || fallbackOutcome : fallbackOutcome;
    emitSuggestionDiagnostic(emit, true, {
      stage: "sdk_tail",
      threadId: win.threadId,
      turnId: win.turnId,
      outcome,
      mismatchCount: win.mismatchCount,
      stageAtEnd,
      idleSysState: win.idleSysState,
      idleOther: win.idleOther,
      lastIdleKind: win.lastIdleKind,
      preResultSuggestions: win.preResultSuggestions,
      initAck,
    });
    lastSuggestionDiag = {
      threadId: win.threadId,
      turnId: win.turnId,
      diagnosticsEnabled: win.diagnosticsEnabled,
      mismatchCount: win.mismatchCount,
      idleSysState: win.idleSysState,
      idleOther: win.idleOther,
      lastIdleKind: win.lastIdleKind,
      preResultSuggestions: win.preResultSuggestions,
      lateReported: false,
    };
  };

  const handleIdleMessage = (msg, beforeStreamEnd = false) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type !== "prompt_suggestion") {
      if (!dead && !isClosed() && isCurrentSession(fingerprint.sessionRef)) {
        const msgSessionId = extractMsgSessionId(msg);
        if (msgSessionId === null || msgSessionId === fingerprint.sessionId) {
          onIdleTaskMessage?.(msg, fingerprint.sessionId, handleGeneration);
        }
      }
      recordNonSuggestionIdleFrame(msg);
      return;
    }
    if (!suggestionWindow) {
      if (lastSuggestionDiag?.diagnosticsEnabled && !lastSuggestionDiag.lateReported) {
        lastSuggestionDiag.lateReported = true;
        emitSuggestionDiagnostic(emit, true, {
          stage: "sdk_tail",
          threadId: lastSuggestionDiag.threadId,
          turnId: lastSuggestionDiag.turnId,
          outcome: "rejected_late",
          mismatchCount: lastSuggestionDiag.mismatchCount,
          stageAtEnd: "idle_late",
          idleSysState: lastSuggestionDiag.idleSysState,
          idleOther: lastSuggestionDiag.idleOther,
          lastIdleKind: lastSuggestionDiag.lastIdleKind,
          preResultSuggestions: lastSuggestionDiag.preResultSuggestions,
          initAck,
        });
      }
      return;
    }
    if ((dead && !beforeStreamEnd) || isClosed() || !isCurrentSession(fingerprint.sessionRef)) {
      closeSuggestionWindow("cancelled", "post_result_tail");
      return;
    }
    const classified = classifyPromptSuggestionMessage(msg, suggestionWindow.threadId, getSecrets());
    if (classified?.kind === "accepted") {
      emit(makeRpcNotification("prompt/suggestion", {
        threadId: suggestionWindow.threadId,
        turnId: suggestionWindow.turnId,
        suggestion: classified.suggestion,
        ...(classified.uuid ? { uuid: classified.uuid } : {}),
      }));
      closeSuggestionWindow("received", "post_result_tail");
      return;
    }
    if (classified?.kind === "rejected_foreign") {
      suggestionWindow.mismatchCount = Math.min(65535, suggestionWindow.mismatchCount + 1);
      suggestionWindow.rejectedOutcome = "rejected_foreign";
    } else if (classified?.kind === "rejected_empty") {
      suggestionWindow.rejectedOutcome = suggestionWindow.rejectedOutcome || "rejected_empty";
    }
  };

  const closeInternal = (reason = "cancelled", preserveBuffered = false) => {
    dead = true;
    clearIdleTimer();
    closeSuggestionWindow(reason, "post_result_tail");
    if (!preserveBuffered) bufferedPostResultSuggestion = null;
    channel.close();
    if (!queryController.signal.aborted) {
      queryController.abort();
    }
    if (!teardownPromise) {
      teardownPromise = teardownQueryHandle(iterator, queryHandle);
    }
    return teardownPromise;
  };

  const finishTurnStream = (error) => {
    const turn = currentTurn;
    currentTurn = null;
    if (turn) {
      turn.onEnded(error);
    }
  };

  const receive = (msg) => {
    if (!currentTurn) {
      const settling = bufferedPostResultSuggestion !== null;
      if (settling && msg?.type === "prompt_suggestion") {
        if (bufferedPostResultSuggestion.length < 4) bufferedPostResultSuggestion.push(msg);
        return;
      }
      if (settling && (heldFrames.length > 0 || opensCliTurn(msg))) {
        heldFrames.push(msg);
        return;
      }
      if (opensCliTurn(msg) && !dead && !isClosed() && isCurrentSession(fingerprint.sessionRef)
        && extractMsgSessionId(msg) === fingerprint.sessionId) {
        onCliTurn?.();
      }
    }
    if (currentTurn) currentTurn.onMessage(msg);
    else handleIdleMessage(msg);
  };

  const armIdleTimer = () => {
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      if (currentTurn !== null || dead) return;
      if (hasLiveBackgroundTasks(fingerprint.sessionRef)) armIdleTimer();
      else void closeInternal("cancelled");
    }, idleTtlMs);
    idleTimer.unref?.();
  };

  void (async () => {
    let streamError = null;
    try {
      while (!dead) {
        const step = await iterator.next();
        if (step.done) break;
        if (isClosed()) break;
        const msg = step.value;
        receive(msg);
      }
    } catch (error) {
      streamError = error;
    } finally {
      streamEndOutcome = streamError ? "error" : "eof_without_frame";
      dead = true;
      clearIdleTimer();
      finishTurnStream(streamError);
      closeSuggestionWindow(streamEndOutcome, "post_result_tail");
      onDead();
      await closeInternal(streamEndOutcome, true);
    }
  })();

  const checkReuse = (nextFingerprint) => {
    if (dead) return { ok: false, reason: "dead" };
    if (isClosed()) return { ok: false, reason: "closed" };
    if (currentTurn !== null) return { ok: false, reason: "busy" };
    if (channel.isClosed()) return { ok: false, reason: "channel_closed" };
    if (queryController.signal.aborted) return { ok: false, reason: "aborted" };
    return compareQueryFingerprints(fingerprint, nextFingerprint, observed);
  };

  const sessionObj = {
    queryHandle,
    channel,
    activeToolHandler: null,
    isDead: () => dead,
    getSendCount: () => sendCount,
    promptSuggestionsPassed: () => Boolean(optionPassed),
    getInitAck: () => initAck,
    getHostCloseReason: () => hostCloseReason,
    checkReuse,
    canReuse: (nextFingerprint) => checkReuse(nextFingerprint).ok,
    noteObservedState: ({ model, permissionMode } = {}) => {
      if (typeof model === "string" && model.trim()) {
        observed.model = model.trim();
      }
      if (typeof permissionMode === "string" && permissionMode.trim()) {
        observed.permissionMode = permissionMode.trim();
      }
    },
    matchesSettings: ({ model, effort, permissionMode, allowDangerouslySkipPermissions }) => (
      (effort || "") === fingerprint.effort
      && matchesReusableModel(fingerprint.model, observed.model, model)
      && matchesReusablePermissionMode(
        fingerprint.permissionMode,
        fingerprint.allowDangerouslySkipPermissions,
        observed.permissionMode,
        permissionMode,
        allowDangerouslySkipPermissions,
      )
    ),
    updateSessionId: (nextSessionId) => {
      if (typeof nextSessionId === "string" && nextSessionId) {
        fingerprint.sessionId = nextSessionId;
      }
    },
    beginTurn: ({ onMessage, onEnded, sendsPrompt = true }) => {
      clearIdleTimer();
      closeSuggestionWindow("cancelled", "post_result_tail");
      lastSuggestionDiag = null;
      bufferedPostResultSuggestion = [];
      postResultStats = emptyPostResultStats();
      if (sendsPrompt) sendCount = Math.min(65535, sendCount + 1);
      currentTurn = { onMessage, onEnded };
      return sendCount;
    },
    detachCurrentTurn: (preResultSuggestions = 0) => {
      currentTurn = null;
      postResultStats.preResultSuggestions = Math.min(65535, Math.max(0, Number(preResultSuggestions) || 0));
    },
    finishTurn: ({ keepAlive, armSuggestion = null }) => {
      currentTurn = null;
      sessionObj.activeToolHandler = null;
      const buffered = bufferedPostResultSuggestion || [];
      bufferedPostResultSuggestion = null;
      const stats = postResultStats;
      postResultStats = emptyPostResultStats();
      if (armSuggestion) {
        const mySeq = ++windowSeq;
        const win = {
          seq: mySeq,
          threadId: armSuggestion.threadId,
          turnId: armSuggestion.turnId,
          diagnosticsEnabled: Boolean(armSuggestion.diagnosticsEnabled),
          mismatchCount: 0,
          rejectedOutcome: null,
          idleSysState: stats.idleSysState,
          idleOther: stats.idleOther,
          lastIdleKind: stats.lastIdleKind,
          preResultSuggestions: stats.preResultSuggestions,
          timer: null,
        };
        suggestionWindow = win;
        if (keepAlive || streamEndOutcome === "eof_without_frame") {
          for (const msg of buffered) {
            if (!suggestionWindow) break;
            handleIdleMessage(msg, true);
          }
        }
        if (suggestionWindow && keepAlive && !dead && !isClosed()) {
          win.timer = setTimeout(() => {
            if (suggestionWindow?.seq !== mySeq) return;
            closeSuggestionWindow("timeout", "post_result_tail");
          }, suggestionTimeoutMs);
          win.timer.unref?.();
        }
      }
      if (!keepAlive || dead || isClosed()) {
        return closeInternal(streamEndOutcome || "cancelled");
      }
      armIdleTimer();
      for (const msg of heldFrames.splice(0)) receive(msg);
      return Promise.resolve();
    },
    close: (reason = "cancelled") => {
      sessionObj.activeToolHandler = null;
      if (!dead) hostCloseReason = reason;
      finishTurnStream(null);
      return closeInternal(reason);
    },
  };

  return sessionObj;
}

function reportPromptCache({ emit, session }, threadId, msg) {
  const { model = null, usage } = msg.event.message ?? {};
  const previous = session?.promptCache?.model === model ? session.promptCache.ttlMs : null;
  const ttlMs = promptCacheTtlMs(usage, previous);
  if (session) session.promptCache = ttlMs === null ? null : { model, ttlMs };
  emit(makeRpcNotification("cache/updated", {
    threadId,
    contextTokens: extractContextTokens(usage) ?? 0,
    // The frame arrives after the request's time to first token.
    ageMs: Math.max(0, Math.round(Number(msg.ttft_ms) || 0)),
    ...(ttlMs === null ? {} : { ttlMs }),
  }));
}

// The CLI answers finished background work without a prompt. A subagent's frames name their parent tool.
function opensCliTurn(msg) {
  if (!msg || msg.parent_tool_use_id != null || msg.agent_id) return false;
  if (msg.type === "system") return msg.subtype === "status" && msg.status === "requesting";
  return msg.type === "stream_event" || msg.type === "assistant";
}

function answeredUuids(msg) {
  return [msg.user_message_uuid, ...(Array.isArray(msg.user_message_uuids) ? msg.user_message_uuids : [])]
    .filter((uuid) => typeof uuid === "string" && uuid);
}

// On resume the CLI first settles its own queued prompts (orphaned task notifications), each with a result.
function resultBelongsToTurn(msg, { expectedUserUuid, midTurn, cliStarted }) {
  // The CLI runs one turn at a time, so the next result is the one that ends its own turn.
  if (cliStarted) return true;
  const answered = answeredUuids(msg);
  if (expectedUserUuid && answered.length > 0) {
    return answered.some((uuid) => uuid === expectedUserUuid || midTurn.owns(uuid));
  }
  const origin = msg.origin?.kind;
  return !origin || origin === "human";
}

export function processTurnMessage(ctx, threadId, turnId, msg, streamState) {
  const { emit, session, secrets } = ctx;
  const msgSessionId = extractMsgSessionId(msg);
  if (msg?.type === "stream_event") {
    if (msgSessionId !== null && threadId && msgSessionId !== threadId) return;
    streamState.sawSubstantiveOutput = true;
    handleStreamEvent(ctx, threadId, turnId, msg.event, streamState);
    if (msg.event?.type === "message_start" && !msg.parent_tool_use_id) reportPromptCache(ctx, threadId, msg);
    return;
  }
  if (msg?.type === "assistant") {
    if (msgSessionId !== null && threadId && msgSessionId !== threadId) return;
    streamState.sawSubstantiveOutput = true;
    handleAssistantMessage(ctx, threadId, turnId, msg, streamState);
    return;
  }
  if (msg?.type === "user") {
    handleUserMessage(ctx, threadId, turnId, msg, streamState);
    return;
  }
  if (msg?.type === "system") {
    if (msg.subtype === "init") streamState.midTurn.noteInit(msg);
    handleSystemMessage(ctx, threadId, turnId, msg);
    return;
  }
  if (msg?.type === "command_lifecycle") {
    if (streamState.midTurn.noteLifecycle(msg)) streamState.sawResult = true;
    return;
  }
  if (msg?.type === "background_tasks_changed") {
    handleSdkTaskMessage(ctx, threadId, turnId, msg, ctx.handleGeneration || 0);
    return;
  }
  if (msg?.type === "rate_limit_event") {
    const mapped = mapRateLimitEvent(msg.rate_limit_info);
    if (mapped) {
      if (mapped.rateLimits.length > 0) {
        emit(makeRpcNotification("rateLimits/updated", { threadId, rateLimits: mapped.rateLimits }));
      }
      if (mapped.status === "rejected") {
        const resetText = mapped.resetsAt ? ` Resets at ${new Date(mapped.resetsAt).toISOString()}.` : "";
        emit(makeRpcNotification("error", { threadId, turnId, message: `Claude rate limit reached.${resetText}` }));
      }
    }
    return;
  }
  if (msg?.type === "prompt_suggestion") {
    streamState.preResultSuggestionCount = Math.min(65535, streamState.preResultSuggestionCount + 1);
    return;
  }
  if (msg?.type === "result") {
    const resultSessionId = extractMsgSessionId(msg);
    // Foreign or sessionless result frames can never finish the owned turn.
    if (!threadId || resultSessionId !== threadId || !resultBelongsToTurn(msg, streamState)) {
      return;
    }
    streamState.sawResult = streamState.midTurn.settles(answeredUuids(msg));
    const subtype = typeof msg.subtype === "string" ? msg.subtype : "";
    const isError = msg.is_error === true || (Boolean(subtype) && subtype !== "success");
    if (isError) {
      const detail = Array.isArray(msg.errors) && msg.errors.length
        ? msg.errors.map(String).join("; ")
        : typeof msg.result === "string" && msg.result.trim()
          ? msg.result
          : subtype
            ? `Claude turn failed (${subtype})`
            : "Claude turn ended with an error";
      const redacted = redactText(detail, secrets);
      streamState.resultOutcome = "failed";
      streamState.resultError = redacted;
      if (!streamState.interrupted) {
        const { errorKind } = streamState;
        emit(makeRpcNotification("error", { threadId, turnId, message: redacted, ...(errorKind ? { errorKind } : {}) }));
      }
    } else {
      streamState.resultOutcome = "success";
      streamState.resultError = null;
    }
    // A late message is answered in its own result, which must not inherit this one's failure.
    streamState.errorKind = null;
    const totals = extractModelUsageTotals(msg.modelUsage, msg.usage, msg.total_cost_usd);
    if (totals && !streamState.emittedResultUsage) {
      // Totals are cumulative per process, so the result that ends the turn replaces a held one.
      streamState.emittedResultUsage = streamState.sawResult;
      if (totals.window_tokens && session) {
        session.lastContextWindow = totals.window_tokens;
      }
      const usedTokens = streamState.latestContextTokens ?? extractContextTokens(msg.usage);
      const windowTokens = totals.window_tokens || session?.lastContextWindow || 0;
      const threshold = session?.lastAutoCompactWindow
        ? compactionThresholdFromWindow(session.lastAutoCompactWindow, windowTokens)
        : undefined;
      if (usedTokens !== null) {
        emit(makeRpcNotification("context/updated", {
          threadId,
          used_tokens: usedTokens,
          window_tokens: windowTokens,
          ...(threshold !== undefined ? { compaction_threshold_tokens: threshold } : {}),
          ...(totals.cost_micros !== undefined ? { cost_micros: totals.cost_micros } : {}),
        }));
      }
      emit(makeRpcNotification("usage/updated", {
        threadId,
        turnId,
        responseId: `${threadId}:${turnId}`,
        usage: totals,
        ...(usedTokens !== null ? { used_tokens: usedTokens } : {}),
        ...(windowTokens > 0 ? { window_tokens: windowTokens } : {}),
        ...(threshold !== undefined ? { compaction_threshold_tokens: threshold } : {}),
        totalCostUsd: typeof msg.total_cost_usd === "number" ? msg.total_cost_usd : null,
      }));
    }
    return;
  }

  if (msg && typeof msg === "object" && (typeof msg.text === "string" || typeof msg.delta === "string")) {
    if (!isImageDisplayMetadata(msg.text || msg.delta)) {
      streamState.sawSubstantiveOutput = true;
      emit(makeRpcNotification("item/delta", { threadId, turnId, message: msg }));
    }
  }
}
