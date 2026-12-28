import { makeRpcNotification, redactText } from "./protocol.mjs";
import {
  computeToolDiffs,
  extractAutoCompactInfo,
  extractContextTokens,
  extractToolResultText,
  isImageDisplayMetadata,
  mapRateLimitEvent,
  promptCacheTtlMs,
  resolveSessionCompactionThreshold,
  summarizeToolCall,
  extractMsgSessionId,
} from "./messages.mjs";
import { advanceSessionUsage } from "./usageDelta.mjs";
import {
  createBackgroundTaskLedger,
  handleSdkTaskMessage,
  reconcileToolResultBackgroundWork,
  recordObservedToolCall,
  routeIdleSdkTaskMessage,
} from "./backgroundTasks.mjs";
import { applyLocalCommandSettings, handleClaudeNotice, reportFailedServers, withKnownDetails } from "./claudeNotices.mjs";
import { reportDeniedAction } from "./deniedAction.mjs";
import { resolveLiveAssistantForkCursor } from "./forkCursor.mjs";
import { createMidTurnInput } from "./midTurnInput.mjs";
import { notify } from "./liveSettings.mjs";
import { followMode, FULL_ACCESS, grantsFullAccess } from "./planMode.mjs";
import { userMessageUuids } from "./transcriptRecords.mjs";
import { resolveModelContextWindow, setSessionModel } from "./sessionContext.mjs";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Pin root session identity strictly from the guarded initial init,
// and reject any foreign-session frame before it can mutate state or consume acceptance.
export function validateAndBindRootSession(session, msg, { onSessionUpdated = () => {} } = {}) {
  if (!session) return { accepted: false, threadId: "", msgSessionId: null };
  const msgSessionId = extractMsgSessionId(msg);
  const isSystemInit = msg?.type === "system" && msg?.subtype === "init";
  if (!session.identityPinned && isSystemInit && msgSessionId && UUID_RE.test(msgSessionId)) {
    const changed = session.sessionId !== msgSessionId;
    session.sessionId = msgSessionId;
    session.identityPinned = true;
    if (changed) onSessionUpdated();
    return { accepted: true, threadId: session.sessionId, msgSessionId };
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
    msgOrdinal: 0, currentMessageId: null, currentStopReason: null, reportedModel: null,
    blocksByIndex: new Map(), finalizedBlockIndices: new Set(),
    blockCursorByMsgId: new Map(), seenUuidBlockByMsgId: new Map(),
    toolUseMsgIds: new Set(), seenAssistantCursorUuids: new Set(),
    streamedItemIds: new Set(), toolsById: new Map(),
    latestContextTokens: null, emittedResultUsage: false,
    hasUsageBaseline: false, usageBaseline: null, turnFallbackTokens: null,
    expectedUserUuid, sendId, userText, attachments, midTurn,
    sawUserAccepted: false, sawSubstantiveOutput: false, sawResult: false,
    preResultSuggestionCount: 0, resultOutcome: null, resultError: null, errorKind: null,
    heldErrorItems: [],
  };
}

export function flushHeldErrorItems(emit, streamState) {
  if (!streamState?.heldErrorItems?.length) return;
  for (const held of streamState.heldErrorItems.splice(0)) {
    emit(held.notification);
  }
}

function isLocalCommandEcho(msg) {
  const content = msg?.message?.content;
  return typeof content === "string" && content.startsWith("<local-command-stdout>");
}

/** Tokens in context after the turn. A local command such as /cost reports none because no model ran, which says
 *  nothing about the context. */
function resultContextTokens(usage, streamState) {
  const used = streamState.latestContextTokens ?? extractContextTokens(usage);
  return used !== 0 || streamState.latestContextTokens === 0 ? used : null;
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
      streamState.reportedModel = msg.model;
      ctx.onObservedRuntimeState?.({ model: msg.model });
      if (setSessionModel(session, msg.model)) {
        void ctx.onRefreshContextUsage?.();
        onSessionUpdated();
      }
    }
    if (msg.usage) {
      const used = extractContextTokens(msg.usage);
      if (used !== null) {
        streamState.latestContextTokens = used;
        if (session) session.lastUsedTokens = used;
        const windowTokens = session?.lastContextWindow || 0;
        const threshold = resolveSessionCompactionThreshold(session, windowTokens);
        emit(makeRpcNotification("context/updated", {
          threadId,
          used_tokens: used,
          window_tokens: windowTokens,
          ...(threshold !== undefined ? { compaction_threshold_tokens: threshold } : {}),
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
    streamState.reportedModel = inner.model;
    ctx.onObservedRuntimeState?.({ model: inner.model });
    if (setSessionModel(session, inner.model)) {
      void ctx.onRefreshContextUsage?.();
      onSessionUpdated();
    }
  }

  if (!isSubagentMessage && inner.usage && inner.model !== "<synthetic>") {
    const used = extractContextTokens(inner.usage);
    if (used !== null) {
      streamState.latestContextTokens = used;
      if (session) session.lastUsedTokens = used;
      const windowTokens = session?.lastContextWindow || 0;
      const threshold = resolveSessionCompactionThreshold(session, windowTokens);
      emit(makeRpcNotification("context/updated", {
        threadId,
        used_tokens: used,
        window_tokens: windowTokens,
        ...(threshold !== undefined ? { compaction_threshold_tokens: threshold } : {}),
      }));
    }
  }

  if (isSubagentMessage) return;
  if ((inner.model === "<synthetic>" || !inner.model) && typeof msg.local_command_source === "string") {
    applyLocalCommandSettings(ctx, msg.local_command_source);
  }
  const syntheticError = typeof msg.error === "string"
    && (inner.model === "<synthetic>" || msg.isApiErrorMessage === true || !inner.model);
  if (typeof msg.error === "string") streamState.errorKind = msg.error;
  if (!syntheticError) flushHeldErrorItems(emit, streamState);
  const cursorInfo = resolveLiveAssistantForkCursor(msg, threadId, streamState);
  const deliverText = (item) => {
    const notification = makeRpcNotification("item/completed", { threadId, turnId, item });
    if (syntheticError) streamState.heldErrorItems.push({ notification, text: item.content });
    else emit(notification);
  };

  if (typeof inner.content === "string") {
    if (inner.content) {
      deliverText({ id: `${msgId}:text:0`, type: "assistant", content: inner.content, ...(cursorInfo ? { forkCursor: cursorInfo.uuid } : {}) });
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
      deliverText({ id: `${msgId}:text:${blockIdx}`, type: "assistant", content: block.text, ...(forkCursor ? { forkCursor } : {}) });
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
  const uuids = userMessageUuids(msg);
  if (
    isRoot
    && !streamState.sawUserAccepted
    && Boolean(threadId)
    && msgSessionId === threadId
    && streamState.expectedUserUuid
    && uuids.includes(streamState.expectedUserUuid)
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
      itemId: streamState.expectedUserUuid,
      userText: streamState.userText,
      attachments: streamState.attachments,
    }));
  }
  if (isRoot && threadId && msgSessionId === threadId && !isLocalCommandEcho(msg)) {
    for (const uuid of uuids) {
      const joined = streamState.midTurn.read(uuid);
      if (!joined) continue;
      if (joined.startsAnswer) {
        // The CLI now answers this message in a native turn of its own, and that result ends ours.
        streamState.resultOutcome = null;
        streamState.resultError = null;
      }
      emit(makeRpcNotification("user/delivered", {
        threadId,
        turnId,
        sendId: joined.sendId || null,
        itemId: uuid,
        userText: joined.userText,
        attachments: joined.attachments,
      }));
    }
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

export function handleSystemMessage(ctx, threadId, turnId, msg, streamState = null) {
  const { emit, session, secrets, setCommands, onSessionUpdated } = ctx;
  const subtype = typeof msg.subtype === "string" ? msg.subtype : "";
  if (subtype === "init") {
    if (msg.parent_tool_use_id) return;
    const cmds = normalizeCommandsList(msg.commands ?? msg.slash_commands);
    if (cmds.length > 0) setCommands(withKnownDetails(cmds, ctx.knownCommands?.()));
    reportFailedServers(ctx, threadId, msg.mcp_servers);
    if (typeof msg.model === "string" && msg.model) {
      if (streamState) streamState.reportedModel = msg.model;
      ctx.onObservedRuntimeState?.({ model: msg.model });
      if (setSessionModel(session, msg.model)) void ctx.onRefreshContextUsage?.();
    }
    const hadFullAccess = session?.permissionMode === FULL_ACCESS;
    followMode(msg.permissionMode, session, { ...ctx, onSessionUpdated: null });
    onSessionUpdated();
    if (hadFullAccess && session.permissionMode === "default") {
      notify(emit, session, "Claude does not allow Full access on this computer, usually because an organisation manages it. This chat works with less access; the model menu shows which.", { key: "full-access-disallowed" });
    }
    return;
  }

  if (subtype === "compact_boundary") {
    const itemId = typeof msg.uuid === "string" && msg.uuid ? msg.uuid : `${turnId}:compact`;
    const meta = msg.compact_metadata && typeof msg.compact_metadata === "object" ? msg.compact_metadata : {};
    const postTokens = typeof meta.post_tokens === "number" && Number.isFinite(meta.post_tokens)
      ? Math.max(0, Math.round(meta.post_tokens))
      : 0;
    emit(makeRpcNotification("compaction/completed", { threadId, itemId }));
    const windowTokens = session?.lastContextWindow || 0;
    const threshold = resolveSessionCompactionThreshold(session, windowTokens);
    if (session) session.lastUsedTokens = postTokens;
    emit(makeRpcNotification("context/updated", {
      threadId,
      used_tokens: postTokens,
      window_tokens: windowTokens,
      ...(threshold !== undefined ? { compaction_threshold_tokens: threshold } : {}),
    }));
    if (streamState) streamState.latestContextTokens = postTokens;
    return;
  }

  if (subtype === "api_retry") {
    // Claude tries again by itself here, so this is progress and not a failed turn.
    emit(makeRpcNotification("api/retry", {
      threadId,
      turnId,
      error: typeof msg.error === "string" ? redactText(msg.error, secrets) : null,
      errorStatus: msg.error_status ?? null,
      attempt: msg.attempt ?? null,
      maxRetries: msg.max_retries ?? null,
      retryDelayMs: msg.retry_delay_ms ?? null,
    }));
    return;
  }

  if (subtype === "permission_denied") {
    reportDeniedAction(ctx, threadId, turnId, msg, streamState?.toolsById);
    return;
  }

  if (subtype === "api_error") {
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

  if (handleClaudeNotice(ctx, threadId, turnId, msg, normalizeCommandsList)) return;
  handleSdkTaskMessage(ctx, threadId, turnId, msg, ctx.handleGeneration || 0);
}

/** Between turns only notices and background work are followed. */
export function handleIdleMessage(ctx, session, threadId, msg, generation) {
  if (!handleClaudeNotice(ctx, threadId, null, msg, normalizeCommandsList)) {
    routeIdleSdkTaskMessage(ctx, session, threadId, msg, generation);
  }
}

export function createSessionRecord(launchScope, {
  sessionId, cwd, model = null, effort = null, permissionMode = "default",
  allowDangerouslySkipPermissions = false, allowedTools = [], disallowedTools = [],
  systemPrompt = "", persisted = false, identityPinned = false, modeBeforePlan = null,
}) {
  return {
    sessionId, cwd, model, effort, permissionMode, modeBeforePlan,
    allowDangerouslySkipPermissions: allowDangerouslySkipPermissions
      || grantsFullAccess({ permissionMode, modeBeforePlan }, permissionMode),
    allowedTools: Array.isArray(allowedTools) ? [...allowedTools] : [],
    disallowedTools: Array.isArray(disallowedTools) ? [...disallowedTools] : [],
    systemPrompt, persisted, resumedWithoutBaseline: Boolean(persisted), identityPinned,
    knownChildren: new Map(), childOrdinal: 0, backgroundTasks: createBackgroundTaskLedger(),
    contextUsageRevision: 0,
    lastContextWindow: 0, lastAutoCompactWindow: null, lastCompactionThreshold: null, lastUsedTokens: null,
    usageState: null, promptCache: null, scope: { ...launchScope },
  };
}

/** Updates a session's reported auto-compact window/threshold from Query.getContextUsage() without guessing. */
export function applyContextUsageSnapshot(session, contextUsage, emit = null) {
  if (!session) return false;
  const info = extractAutoCompactInfo(contextUsage);
  if (!info) return false;
  const prevThreshold = resolveSessionCompactionThreshold(session, session.lastContextWindow || 0);
  session.lastAutoCompactWindow = info.autoCompactWindow;
  session.lastCompactionThreshold = info.compactionThreshold;
  if (session.lastUsedTokens === null && typeof contextUsage.totalTokens === "number"
    && Number.isFinite(contextUsage.totalTokens) && contextUsage.totalTokens >= 0) {
    session.lastUsedTokens = Math.round(contextUsage.totalTokens);
  }
  const nextThreshold = resolveSessionCompactionThreshold(session, session.lastContextWindow || 0);
  if (emit && session.lastUsedTokens !== null
    && nextThreshold !== prevThreshold && nextThreshold !== undefined) {
    emit(makeRpcNotification("context/updated", {
      threadId: session.sessionId,
      used_tokens: session.lastUsedTokens,
      window_tokens: session.lastContextWindow,
      compaction_threshold_tokens: nextThreshold,
    }));
  }
  return true;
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
    // A sub-agent has its own model, context and text; its work reaches the chat through its task card.
    if (msg.parent_tool_use_id) return;
    flushHeldErrorItems(emit, streamState);
    streamState.sawSubstantiveOutput = true;
    handleStreamEvent(ctx, threadId, turnId, msg.event, streamState);
    if (msg.event?.type === "message_start") reportPromptCache(ctx, threadId, msg);
    return;
  }
  if (msg?.type === "assistant") {
    if (msgSessionId !== null && threadId && msgSessionId !== threadId) return;
    if (!msg.parent_tool_use_id) streamState.sawSubstantiveOutput = true;
    handleAssistantMessage(ctx, threadId, turnId, msg, streamState);
    return;
  }
  if (msg?.type === "user") {
    flushHeldErrorItems(emit, streamState);
    handleUserMessage(ctx, threadId, turnId, msg, streamState);
    return;
  }
  if (msg?.type === "system") {
    if (msg.subtype === "init") streamState.midTurn.noteInit(msg);
    handleSystemMessage(ctx, threadId, turnId, msg, streamState);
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
        emit(makeRpcNotification("rateLimits/updated", { threadId, rateLimits: mapped.rateLimits, source: "turn" }));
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
        const trimmedDetail = detail.trim();
        const trimmedRedacted = redacted.trim();
        for (const held of streamState.heldErrorItems.splice(0)) {
          const heldText = held.text.trim();
          const sameAsResult = heldText === trimmedDetail || redactText(heldText, secrets).trim() === trimmedRedacted;
          if (!sameAsResult) emit(held.notification);
        }
        const { errorKind } = streamState;
        emit(makeRpcNotification("error", { threadId, turnId, message: redacted, ...(errorKind ? { errorKind } : {}) }));
      } else {
        flushHeldErrorItems(emit, streamState);
      }
    } else {
      flushHeldErrorItems(emit, streamState);
      streamState.resultOutcome = "success";
      streamState.resultError = null;
    }
    // A late message is answered in its own result, which must not inherit this one's failure.
    streamState.errorKind = null;
    if (!streamState.emittedResultUsage) {
      if (!streamState.hasUsageBaseline) {
        streamState.usageBaseline = session?.usageState ?? null;
        streamState.hasUsageBaseline = true;
      }
      const advanced = advanceSessionUsage(
        streamState.usageBaseline,
        {
          modelUsage: msg.modelUsage,
          usage: msg.usage,
          totalCostUsd: msg.total_cost_usd,
        },
        {
          resumedWithoutBaseline: Boolean(session?.resumedWithoutBaseline),
          priorTurnFallback: streamState.turnFallbackTokens,
        },
      );
      if (advanced) {
        // Snapshot turn baseline once so a held mid-turn result and the settling result share one delta origin.
        streamState.emittedResultUsage = streamState.sawResult;
        streamState.turnFallbackTokens = advanced.nextTurnFallback;
        if (session) session.usageState = advanced.nextState;
        const { turnDelta, turnDeltaCostUsd, sessionTotals } = advanced;
        const reportedWindow = resolveModelContextWindow(msg.modelUsage, session?.model, streamState.reportedModel);
        if (session && reportedWindow !== undefined) {
          session.lastContextWindow = reportedWindow;
        }
        const usedTokens = resultContextTokens(msg.usage, streamState);
        if (usedTokens !== null && session) session.lastUsedTokens = usedTokens;
        const windowTokens = session?.lastContextWindow || 0;
        delete turnDelta.window_tokens;
        if (windowTokens > 0) turnDelta.window_tokens = windowTokens;
        const threshold = resolveSessionCompactionThreshold(session, windowTokens);
        if (usedTokens !== null) {
          emit(makeRpcNotification("context/updated", {
            threadId,
            used_tokens: usedTokens,
            window_tokens: windowTokens,
            ...(threshold !== undefined ? { compaction_threshold_tokens: threshold } : {}),
            ...(sessionTotals.cost_micros !== undefined ? { cost_micros: sessionTotals.cost_micros } : {}),
          }));
        }
        emit(makeRpcNotification("usage/updated", {
          threadId,
          turnId,
          responseId: `${threadId}:${turnId}`,
          usage: turnDelta,
          ...(usedTokens !== null ? { used_tokens: usedTokens } : {}),
          ...(windowTokens > 0 ? { window_tokens: windowTokens } : {}),
          ...(threshold !== undefined ? { compaction_threshold_tokens: threshold } : {}),
          totalCostUsd: turnDeltaCostUsd,
        }));
      }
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
