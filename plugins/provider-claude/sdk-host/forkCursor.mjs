import path from "node:path";
import { RPC_ERROR } from "./protocol.mjs";
import { normalizeRuntimeModeToSdk, validateRequestedModel } from "./controls.mjs";

const NATIVE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DISALLOWED_STOP_REASONS = new Set(["tool_use", "pause_turn", "refusal"]);

function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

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

function stableJson(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
}

function normalizeMessageSignature(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.type !== "user" && raw.type !== "assistant") return null;
  if (
    isSidechainEntry(raw)
    || isMetaEntry(raw)
    || isCompactSummaryEntry(raw)
    || raw.parent_tool_use_id != null
    || raw.parent_agent_id
  ) {
    return null;
  }
  const msg = raw.message && typeof raw.message === "object" ? raw.message : raw;
  let blocks;
  if (typeof msg.content === "string") {
    blocks = [{ type: "text", text: msg.content }];
  } else if (Array.isArray(msg.content)) {
    blocks = msg.content.map((block) => {
      if (!block || typeof block !== "object") return { type: "other", value: stableJson(block) };
      if (block.type === "text") return { type: "text", text: typeof block.text === "string" ? block.text : "" };
      if (block.type === "thinking") {
        return {
          type: "thinking",
          thinking: typeof block.thinking === "string" ? block.thinking : (typeof block.text === "string" ? block.text : ""),
        };
      }
      if (block.type === "tool_use") {
        return {
          type: "tool_use",
          name: typeof block.name === "string" ? block.name : "",
          input: stableJson(asObject(block.input)),
        };
      }
      if (block.type === "tool_result") {
        return {
          type: "tool_result",
          is_error: block.is_error === true,
          content: stableJson(block.content ?? ""),
        };
      }
      if (block.type === "image" || block.type === "document") {
        return { type: block.type, media_type: asTrimmedText(block.source?.media_type) ?? "" };
      }
      return { type: String(block.type || "unknown") };
    });
  } else {
    blocks = [];
  }
  return `${raw.type}:${stableJson(blocks)}`;
}

function buildPrefixFingerprint(messages) {
  const out = [];
  for (const raw of messages) {
    const sig = normalizeMessageSignature(raw);
    if (sig !== null) out.push(sig);
  }
  return out;
}

export function verifySourceCursorBoundary(sourceMessages, sourceThreadId, cursorUuid) {
  if (!isNativeClaudeAssistantUuid(cursorUuid)) {
    return { ok: false, code: RPC_ERROR.INVALID_PARAMS, reason: "Fork cursor must be a verified native assistant UUID" };
  }
  if (!Array.isArray(sourceMessages) || sourceMessages.length === 0) {
    return {
      ok: false,
      code: RPC_ERROR.RUNTIME_UNAVAILABLE,
      reason: `No persisted Claude transcript found for source session '${sourceThreadId}'`,
    };
  }

  let matchIndex = -1;
  let matchCount = 0;

  for (let i = 0; i < sourceMessages.length; i++) {
    const raw = sourceMessages[i];
    if (!raw || typeof raw !== "object") {
      return {
        ok: false,
        code: RPC_ERROR.ACCOUNT_MISMATCH,
        reason: `Source transcript entry lacks exact source session ownership for '${sourceThreadId}'`,
      };
    }
    const sid = entrySessionId(raw);
    if (!sid || sid !== sourceThreadId) {
      return {
        ok: false,
        code: RPC_ERROR.ACCOUNT_MISMATCH,
        reason: sid
          ? `Source transcript contains foreign session '${sid}' instead of '${sourceThreadId}'`
          : `Source transcript entry lacks exact source session ownership for '${sourceThreadId}'`,
      };
    }
    const rawUuid = asTrimmedText(raw.uuid);
    if (rawUuid === cursorUuid) {
      matchCount += 1;
      matchIndex = i;
    }
  }

  if (matchCount === 0) {
    return {
      ok: false,
      code: RPC_ERROR.INVALID_PARAMS,
      reason: `Selected assistant message cursor '${cursorUuid}' was not found in source session '${sourceThreadId}'`,
    };
  }
  if (matchCount > 1) {
    return {
      ok: false,
      code: RPC_ERROR.INVALID_PARAMS,
      reason: `Selected assistant message cursor '${cursorUuid}' is ambiguous in source session '${sourceThreadId}'`,
    };
  }

  const targetEntry = sourceMessages[matchIndex];
  if (entrySessionId(targetEntry) !== sourceThreadId) {
    return {
      ok: false,
      code: RPC_ERROR.ACCOUNT_MISMATCH,
      reason: `Selected assistant message cursor '${cursorUuid}' lacks exact source session ownership`,
    };
  }

  const eligible = computeHistoryEligibleAssistantCursors(sourceMessages, {
    isSubagent: false,
    expectedSessionId: sourceThreadId,
  });
  if (!eligible.has(matchIndex)) {
    return {
      ok: false,
      code: RPC_ERROR.INVALID_PARAMS,
      reason: `Selected cursor '${cursorUuid}' is not an eligible complete assistant boundary`,
    };
  }

  const prefixFingerprint = buildPrefixFingerprint(sourceMessages.slice(0, matchIndex + 1));
  if (prefixFingerprint.length === 0) {
    return {
      ok: false,
      code: RPC_ERROR.INVALID_PARAMS,
      reason: `Selected cursor '${cursorUuid}' resolved an empty source prefix`,
    };
  }

  return {
    ok: true,
    sourceThreadId,
    cursorUuid,
    targetIndex: matchIndex,
    prefixFingerprint,
  };
}

export function verifyForkedChildPrefix(sourceVerification, childSessionId, childMessages) {
  if (!childSessionId || childSessionId === sourceVerification.sourceThreadId) {
    return { ok: false, code: RPC_ERROR.INTERNAL_ERROR, reason: "SDK forkSession did not return a distinct child session id" };
  }
  if (!Array.isArray(childMessages) || childMessages.length === 0) {
    return { ok: false, code: RPC_ERROR.INTERNAL_ERROR, reason: "Fork child transcript is missing or empty" };
  }

  const seenChildUuids = new Set();
  for (const raw of childMessages) {
    if (!raw || typeof raw !== "object") {
      return {
        ok: false,
        code: RPC_ERROR.ACCOUNT_MISMATCH,
        reason: `Fork child transcript entry lacks exact child session ownership for '${childSessionId}'`,
      };
    }
    const sid = entrySessionId(raw);
    if (!sid || sid !== childSessionId) {
      return {
        ok: false,
        code: RPC_ERROR.ACCOUNT_MISMATCH,
        reason: sid
          ? `Fork child transcript contains mismatched session '${sid}' instead of '${childSessionId}'`
          : `Fork child transcript entry lacks exact child session ownership for '${childSessionId}'`,
      };
    }
    const rawUuid = asTrimmedText(raw.uuid);
    if (rawUuid) {
      if (seenChildUuids.has(rawUuid)) {
        return {
          ok: false,
          code: RPC_ERROR.INTERNAL_ERROR,
          reason: `Fork child transcript contains duplicate message UUID '${rawUuid}'`,
        };
      }
      seenChildUuids.add(rawUuid);
    }
  }

  const childFingerprint = buildPrefixFingerprint(childMessages);
  const expected = sourceVerification.prefixFingerprint;
  if (childFingerprint.length !== expected.length) {
    return {
      ok: false,
      code: RPC_ERROR.INTERNAL_ERROR,
      reason: `Fork child prefix length (${childFingerprint.length}) did not match verified source prefix (${expected.length})`,
    };
  }
  for (let i = 0; i < expected.length; i++) {
    if (childFingerprint[i] !== expected[i]) {
      return {
        ok: false,
        code: RPC_ERROR.INTERNAL_ERROR,
        reason: `Fork child transcript diverged from verified source prefix at message ${i}`,
      };
    }
  }
  return { ok: true };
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

export async function executeForkSession({
  sdk,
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

  let sourceVerification = null;
  if (isCursorFork) {
    if (!isNativeClaudeAssistantUuid(cursorUuid)) {
      fail(RPC_ERROR.INVALID_PARAMS, "Claude message branch requires a verified native assistant UUID cursor");
    }
    if (typeof sdk.forkSession !== "function") {
      fail(
        RPC_ERROR.RUNTIME_UNAVAILABLE,
        "SDK forkSession() is unavailable; eager cursor fork cannot proceed safely",
      );
    }
    if (typeof sdk.getSessionMessages !== "function") {
      fail(
        RPC_ERROR.RUNTIME_UNAVAILABLE,
        "SDK getSessionMessages() is unavailable; cannot verify source cursor before fork",
      );
    }
    let sourceMessages;
    try {
      sourceMessages = await sdk.getSessionMessages(sourceThreadId, { dir: cwd });
    } catch (error) {
      fail(
        RPC_ERROR.RUNTIME_UNAVAILABLE,
        `Cannot verify source transcript for '${sourceThreadId}': ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    sourceVerification = verifySourceCursorBoundary(sourceMessages, sourceThreadId, cursorUuid);
    if (!sourceVerification.ok) {
      fail(sourceVerification.code, sourceVerification.reason);
    }
  }

  const baseRecordOpts = {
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
  };

  if (typeof sdk.forkSession === "function") {
    const forkOpts = cursorUuid ? { dir: cwd, upToMessageId: cursorUuid } : { dir: cwd };
    const forked = await sdk.forkSession(sourceThreadId, forkOpts);
    const nextId = asTrimmedText(forked?.sessionId);
    if (!nextId || nextId === sourceThreadId) {
      fail(RPC_ERROR.INTERNAL_ERROR, "SDK forkSession did not return a distinct session id");
    }
    if (sourceVerification) {
      let childMessages;
      try {
        childMessages = await sdk.getSessionMessages(nextId, { dir: cwd });
      } catch (error) {
        fail(
          RPC_ERROR.INTERNAL_ERROR,
          `Cannot verify forked child transcript '${nextId}': ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const childCheck = verifyForkedChildPrefix(sourceVerification, nextId, childMessages);
      if (!childCheck.ok) {
        fail(childCheck.code, childCheck.reason);
      }
    }
    await cancelSuggestionTail();
    nextSessionGeneration();
    bindSession(createSessionRecord({
      ...baseRecordOpts,
      sessionId: nextId,
      persisted: true,
      identityPinned: true,
      forkedFrom: null,
      forkConsumed: true,
    }));
    return {
      sourceThreadId,
      threadId: nextId,
      turnId: cursorUuid || params.turnId || "",
    };
  }

  // Ordinary whole-session deferred fork fallback (cursor forks fail closed above when forkSession is absent).
  const nextId = allocateSessionId();
  if (!nextId || nextId === sourceThreadId) {
    fail(RPC_ERROR.INTERNAL_ERROR, "Fork failed to allocate a distinct child session id");
  }
  await cancelSuggestionTail();
  nextSessionGeneration();
  bindSession(createSessionRecord({
    ...baseRecordOpts,
    sessionId: nextId,
    persisted: false,
    identityPinned: false,
    forkedFrom: sourceThreadId,
    forkConsumed: false,
  }));
  return {
    sourceThreadId,
    threadId: nextId,
    turnId: params.turnId || "",
  };
}
