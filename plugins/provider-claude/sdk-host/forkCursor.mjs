import path from "node:path";
import { ForkRefused, copyTranscript } from "./forkTranscript.mjs";
import { RPC_ERROR } from "./protocol.mjs";
import { normalizeRuntimeModeToSdk, validateRequestedModel } from "./controls.mjs";

const NATIVE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DISALLOWED_STOP_REASONS = new Set(["tool_use", "pause_turn", "refusal"]);

function asTrimmedText(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function isNativeClaudeAssistantUuid(value) {
  return typeof value === "string" && value.length === 36 && NATIVE_UUID_RE.test(value);
}

function entrySessionId(raw) {
  if (!raw || typeof raw !== "object") return null;
  return asTrimmedText(raw.session_id) ?? asTrimmedText(raw.sessionId);
}

function isSidechainEntry(raw) {
  return Boolean(
    raw && typeof raw === "object" && (raw.isSidechain === true || raw.is_sidechain === true),
  );
}

function isMetaEntry(raw) {
  return Boolean(
    raw
      && typeof raw === "object"
      && (
        raw.isMeta === true
        || raw.is_meta === true
        || raw.isVisibleInTranscriptOnly === true
        || raw.is_visible_in_transcript_only === true
      ),
  );
}

function isCompactSummaryEntry(raw) {
  return Boolean(
    raw
      && typeof raw === "object"
      && (raw.isCompactSummary === true || raw.is_compact_summary === true),
  );
}

function isApiErrorEntry(raw) {
  return Boolean(
    raw
      && typeof raw === "object"
      && (raw.isApiErrorMessage === true || raw.is_api_error_message === true),
  );
}

function isToolResultOnlyUserEntry(raw) {
  if (!raw || typeof raw !== "object" || raw.type !== "user" || isCompactSummaryEntry(raw)) return false;
  const msg = raw.message && typeof raw.message === "object" ? raw.message : raw;
  if (!Array.isArray(msg.content) || msg.content.length === 0) return false;
  let sawToolResult = false;
  for (const block of msg.content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "tool_result") {
      sawToolResult = true;
      continue;
    }
    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      return false;
    }
    if (block.type === "image" || block.type === "document") {
      return false;
    }
  }
  return sawToolResult;
}

function inspectAssistantEntry(raw) {
  const rawMsg = raw.message && typeof raw.message === "object" && !Array.isArray(raw.message)
    ? raw.message
    : null;
  const msg = rawMsg || raw;
  const msgId = rawMsg ? asTrimmedText(rawMsg.id) : null;
  const model = rawMsg ? asTrimmedText(rawMsg.model) : asTrimmedText(raw.model);
  const stopReason = rawMsg ? asTrimmedText(rawMsg.stop_reason) : asTrimmedText(raw.stop_reason);
  const syntheticModel = model === "<synthetic>";
  const disallowedStop = Boolean(stopReason && DISALLOWED_STOP_REASONS.has(stopReason));

  let hasText = false;
  let lastTextBlockIndex = -1;
  let hasToolUse = false;

  if (typeof msg.content === "string") {
    if (msg.content.length > 0) {
      hasText = true;
      lastTextBlockIndex = 0;
    }
  } else if (Array.isArray(msg.content)) {
    for (let i = 0; i < msg.content.length; i++) {
      const block = msg.content[i];
      if (!block || typeof block !== "object") continue;
      if (block.type === "tool_use") {
        hasToolUse = true;
      } else if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
        hasText = true;
        lastTextBlockIndex = i;
      }
    }
  }

  return {
    msgId,
    syntheticModel,
    disallowedStop,
    hasText,
    lastTextBlockIndex,
    hasToolUse,
  };
}

function isIneligibleAssistantFlags(raw) {
  return !raw
    || typeof raw !== "object"
    || raw.type !== "assistant"
    || raw.parent_tool_use_id != null
    || Boolean(raw.parent_agent_id)
    || isSidechainEntry(raw)
    || isMetaEntry(raw)
    || isCompactSummaryEntry(raw)
    || isApiErrorEntry(raw);
}

export function computeHistoryEligibleAssistantCursors(
  rawMessages,
  { isSubagent = false, expectedSessionId = null } = {},
) {
  const eligible = new Map();
  if (isSubagent || !Array.isArray(rawMessages) || rawMessages.length === 0) {
    return eligible;
  }

  const uuidCounts = new Map();
  const msgIdsWithToolUse = new Set();
  const lastTextIndexByMsgId = new Map();

  for (let i = 0; i < rawMessages.length; i++) {
    const raw = rawMessages[i];
    if (!raw || typeof raw !== "object") continue;
    const rawUuid = asTrimmedText(raw.uuid);
    if (rawUuid) {
      uuidCounts.set(rawUuid, (uuidCounts.get(rawUuid) ?? 0) + 1);
    }
    if (isIneligibleAssistantFlags(raw)) continue;
    const stats = inspectAssistantEntry(raw);
    if (stats.msgId) {
      if (stats.hasToolUse || stats.disallowedStop) {
        msgIdsWithToolUse.add(stats.msgId);
      }
      if (stats.hasText) {
        lastTextIndexByMsgId.set(stats.msgId, i);
      }
    }
  }

  for (let i = 0; i < rawMessages.length; i++) {
    const raw = rawMessages[i];
    if (isIneligibleAssistantFlags(raw)) continue;
    const sid = entrySessionId(raw);
    if (!sid || (expectedSessionId && sid !== expectedSessionId)) continue;

    const rawUuid = asTrimmedText(raw.uuid);
    if (!isNativeClaudeAssistantUuid(rawUuid)) continue;
    if (uuidCounts.get(rawUuid) !== 1) continue;

    const stats = inspectAssistantEntry(raw);
    if (stats.syntheticModel || stats.disallowedStop || stats.hasToolUse || !stats.hasText) {
      continue;
    }
    if (
      stats.msgId
      && (msgIdsWithToolUse.has(stats.msgId) || lastTextIndexByMsgId.get(stats.msgId) !== i)
    ) {
      continue;
    }

    let followedByToolResult = false;
    for (let next = i + 1; next < rawMessages.length; next++) {
      const candidate = rawMessages[next];
      if (!candidate || typeof candidate !== "object") continue;
      if (
        isSidechainEntry(candidate)
        || isMetaEntry(candidate)
        || isCompactSummaryEntry(candidate)
        || candidate.type === "progress"
        || candidate.type === "system"
      ) {
        continue;
      }
      if (isToolResultOnlyUserEntry(candidate)) {
        followedByToolResult = true;
      }
      break;
    }
    if (followedByToolResult) continue;

    eligible.set(i, { uuid: rawUuid, lastTextBlockIndex: stats.lastTextBlockIndex });
  }

  return eligible;
}

export function resolveLiveAssistantForkCursor(msg, threadId, streamState) {
  if (!threadId || isIneligibleAssistantFlags(msg)) return null;
  const msgSid = entrySessionId(msg);
  if (msgSid !== threadId) return null;

  const rawUuid = asTrimmedText(msg.uuid);
  if (!isNativeClaudeAssistantUuid(rawUuid)) return null;
  if (streamState?.seenAssistantCursorUuids?.has(rawUuid)) return null;

  const stats = inspectAssistantEntry(msg);
  if (stats.hasToolUse && stats.msgId) {
    streamState?.toolUseMsgIds?.add(stats.msgId);
  }
  if (stats.syntheticModel || stats.disallowedStop || stats.hasToolUse || !stats.hasText) {
    return null;
  }
  if (stats.msgId && streamState?.toolUseMsgIds?.has(stats.msgId)) {
    return null;
  }
  if (
    stats.msgId
    && streamState?.currentMessageId === stats.msgId
    && streamState?.currentStopReason
    && DISALLOWED_STOP_REASONS.has(streamState.currentStopReason)
  ) {
    return null;
  }

  streamState?.seenAssistantCursorUuids?.add(rawUuid);
  return { uuid: rawUuid, lastTextBlockIndex: stats.lastTextBlockIndex };
}

function checkExpectedScopeValue(params, key, actualValue, { required = false, nonNull = false, isPath = false, label }) {
  const hasKey = Object.prototype.hasOwnProperty.call(params, key);
  if (!hasKey) {
    if (required) {
      return { ok: false, code: RPC_ERROR.ACCOUNT_MISMATCH, reason: `Fork requires explicit host-verified ${label}` };
    }
    return { ok: true };
  }
  const raw = params[key];
  const expected = raw === null ? null : asTrimmedText(raw);
  if (raw !== null && expected === null) {
    return { ok: false, code: RPC_ERROR.ACCOUNT_MISMATCH, reason: `Fork ${label} expectation is malformed` };
  }
  if (nonNull && expected === null) {
    return { ok: false, code: RPC_ERROR.ACCOUNT_MISMATCH, reason: `Fork requires non-empty ${label}` };
  }
  const actual = asTrimmedText(actualValue);
  if (expected === null && actual === null) return { ok: true };
  if (expected === null || actual === null) {
    return { ok: false, code: RPC_ERROR.ACCOUNT_MISMATCH, reason: `Fork ${label} presence disagrees with launch scope` };
  }
  const matches = isPath ? path.resolve(expected) === path.resolve(actual) : expected === actual;
  if (!matches) {
    return { ok: false, code: RPC_ERROR.ACCOUNT_MISMATCH, reason: `Cross-${label} session fork is forbidden` };
  }
  return { ok: true };
}

function validateForkScope(launchScope, params, { isCursorFork }) {
  if (launchScope.configDirConflict) {
    return { ok: false, code: RPC_ERROR.ACCOUNT_MISMATCH, reason: launchScope.configDirConflict };
  }
  if (launchScope.endpointConflict) {
    return { ok: false, code: RPC_ERROR.ACCOUNT_MISMATCH, reason: launchScope.endpointConflict };
  }
  if (launchScope.ambientSecretConflict) {
    return { ok: false, code: RPC_ERROR.ACCOUNT_MISMATCH, reason: "Ambient secret conflict prevents scoped session fork" };
  }
  if (launchScope.isolatedAccount && !asTrimmedText(launchScope.configDir)) {
    return { ok: false, code: RPC_ERROR.ACCOUNT_MISMATCH, reason: "Isolated account fork requires a verified config directory" };
  }
  const checks = [
    checkExpectedScopeValue(params, "expectedAccountId", launchScope.accountId, {
      required: isCursorFork,
      nonNull: true,
      label: "account",
    }),
    checkExpectedScopeValue(params, "expectedInstallationId", launchScope.installationId, {
      required: isCursorFork,
      label: "installation",
    }),
    checkExpectedScopeValue(params, "expectedLaunchProfile", launchScope.launchProfile, {
      required: isCursorFork,
      label: "profile",
    }),
    checkExpectedScopeValue(params, "expectedConfigDir", launchScope.configDir, {
      required: isCursorFork,
      isPath: true,
      label: "store",
    }),
  ];
  for (const check of checks) {
    if (!check.ok) return check;
  }
  return { ok: true };
}

const REFUSAL_CODES = {
  missing: RPC_ERROR.RUNTIME_UNAVAILABLE,
  too_large: RPC_ERROR.RUNTIME_UNAVAILABLE,
  too_slow: RPC_ERROR.RUNTIME_UNAVAILABLE,
  invalid_point: RPC_ERROR.INVALID_PARAMS,
  foreign: RPC_ERROR.ACCOUNT_MISMATCH,
};

export async function executeForkSession({
  env,
  launchScope,
  currentSession,
  params = {},
  allocateSessionId,
  createSessionRecord,
  cancelSuggestionTail,
  nextSessionGeneration,
  bindSession,
  fail,
}) {
  const rawSource = params.sessionId ?? params.sourceThreadId;
  const sourceThreadId = asTrimmedText(rawSource);
  if (!sourceThreadId) fail(RPC_ERROR.INVALID_PARAMS, "Fork requires sessionId/sourceThreadId");

  const cwd = asTrimmedText(params.cwd) || currentSession?.cwd || launchScope.cwd;
  if (!cwd) fail(RPC_ERROR.INVALID_PARAMS, "Fork requires session cwd");

  let model = currentSession?.model || null;
  if (params.model !== undefined && params.model !== null && params.model !== "") {
    const checked = validateRequestedModel(params.model);
    if (!checked.ok) fail(RPC_ERROR.INVALID_PARAMS, checked.reason);
    model = checked.model;
  }
  const rawMode = params.mode ?? params.permissionMode ?? currentSession?.permissionMode ?? "default";
  const sdkMode = normalizeRuntimeModeToSdk(rawMode);
  if (!sdkMode) fail(RPC_ERROR.INVALID_PARAMS, `Unsupported permission mode '${rawMode}'`);

  const explicitCursor = asTrimmedText(params.upToMessageId);
  const rawTurnId = asTrimmedText(params.turnId);
  if (explicitCursor && rawTurnId && rawTurnId !== "latest" && explicitCursor !== rawTurnId) {
    fail(RPC_ERROR.INVALID_PARAMS, "Conflicting upToMessageId and turnId on session/fork");
  }
  const cursorUuid = explicitCursor ?? (rawTurnId && rawTurnId !== "latest" ? rawTurnId : null);
  const isCursorFork = cursorUuid !== null;

  const scopeCheck = validateForkScope(launchScope, params, { isCursorFork });
  if (!scopeCheck.ok) fail(scopeCheck.code, scopeCheck.reason);

  if (isCursorFork && !isNativeClaudeAssistantUuid(cursorUuid)) {
    fail(RPC_ERROR.INVALID_PARAMS, "Claude message branch requires a verified native assistant UUID cursor");
  }

  const threadId = allocateSessionId();
  if (!threadId || threadId === sourceThreadId) {
    fail(RPC_ERROR.INTERNAL_ERROR, "Fork failed to allocate a distinct child session id");
  }
  try {
    await copyTranscript(env, {
      cwd,
      sourceId: sourceThreadId,
      childId: threadId,
      upTo: cursorUuid,
      accepts: (records, index) => computeHistoryEligibleAssistantCursors(records, {
        expectedSessionId: sourceThreadId,
      }).has(index),
    });
  } catch (error) {
    if (error instanceof ForkRefused) fail(REFUSAL_CODES[error.reason], error.message);
    fail(RPC_ERROR.INTERNAL_ERROR, `Claude session could not be copied: ${error instanceof Error ? error.message : String(error)}`);
  }

  await cancelSuggestionTail();
  nextSessionGeneration();
  bindSession(createSessionRecord({
    sessionId: threadId,
    persisted: true,
    identityPinned: true,
    cwd,
    model,
    effort: asTrimmedText(params.effort) || currentSession?.effort || null,
    permissionMode: sdkMode,
    allowDangerouslySkipPermissions: sdkMode === "bypassPermissions",
    allowedTools: params.allowedTools ?? currentSession?.allowedTools ?? [],
    disallowedTools: params.disallowedTools ?? currentSession?.disallowedTools ?? [],
    systemPrompt: typeof params.systemPrompt === "string"
      ? params.systemPrompt
      : (currentSession?.systemPrompt || ""),
  }));
  return { sourceThreadId, threadId, turnId: cursorUuid || params.turnId || "" };
}
