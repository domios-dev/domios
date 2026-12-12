import { computeToolDiffs, summarizeToolCall } from "./messages.mjs";
import {
  MAX_PENDING_REQUESTS,
  RPC_ERROR,
  makeRpcNotification,
  makeRpcRequest,
  redactText,
} from "./protocol.mjs";

// Preserve exact Claude SDK PermissionMode semantics: "auto" is Claude's classifier-assisted mode,
// distinct from "dontAsk" (headless deny-by-default). Never conflate them.
const RUNTIME_TO_SDK_MODE = Object.freeze({
  "approval-required": "default",
  "auto-accept-edits": "acceptEdits",
  "auto": "auto",
  "full-access": "bypassPermissions",
  "default": "default",
  "acceptEdits": "acceptEdits",
  "bypassPermissions": "bypassPermissions",
});

const SDK_TO_RUNTIME_MODE = Object.freeze({
  "default": "approval-required",
  "acceptEdits": "auto-accept-edits",
  "auto": "auto",
  "bypassPermissions": "full-access",
});

const KNOWN_MODEL_PREFIXES = [
  "opus",
  "sonnet",
  "haiku",
  "fable",
  "best",
  "opusplan",
  "claude-",
];

export function normalizeRuntimeModeToSdk(mode) {
  if (typeof mode !== "string" || !mode.trim()) return "default";
  return RUNTIME_TO_SDK_MODE[mode.trim()] ?? null;
}

export function normalizeSdkModeToRuntime(mode) {
  if (typeof mode !== "string" || !mode.trim()) return null;
  return SDK_TO_RUNTIME_MODE[mode.trim()] ?? null;
}

export function validateRequestedModel(model) {
  if (typeof model !== "string") return { ok: false, reason: "Model id must be a string" };
  const trimmed = model.trim();
  if (!trimmed || trimmed.length > 128 || /[\s\r\n\0]/.test(trimmed)) {
    return { ok: false, reason: "Model id is invalid" };
  }
  const lower = trimmed.toLowerCase();
  const known = KNOWN_MODEL_PREFIXES.some((prefix) =>
    prefix.endsWith("-") ? lower.startsWith(prefix) : lower === prefix || lower === `${prefix}[1m]`,
  );
  if (!known) {
    return { ok: false, reason: `Unsupported Claude model '${trimmed}'` };
  }
  return { ok: true, model: trimmed };
}

function matchesToolRule(rule, toolName, input) {
  if (typeof rule !== "string" || !rule.trim()) return false;
  const trimmed = rule.trim();
  if (trimmed === "*" || trimmed === toolName) return true;
  const scoped = /^([A-Za-z0-9_:-]+)\((.*)\)$/.exec(trimmed);
  if (!scoped) return false;
  const [, ruleTool, pattern] = scoped;
  if (ruleTool !== toolName) return false;
  const cmd = typeof input?.command === "string"
    ? input.command
    : typeof input?.file_path === "string"
      ? input.file_path
      : typeof input?.path === "string"
        ? input.path
        : "";
  if (pattern === "*" || pattern === ":*") return true;
  if (pattern.endsWith(":*") || pattern.endsWith("*")) {
    const prefix = pattern.replace(/:?\*$/, "");
    return cmd.startsWith(prefix);
  }
  return cmd === pattern;
}

export function evaluateToolPermissionPolicy({ toolName, input, session, toolUseID }) {
  // Interactive domain prompts are never auto-answered by any allow rule or permission mode.
  if (toolName === "AskUserQuestion") {
    return null;
  }

  const disallowed = Array.isArray(session?.disallowedTools) ? session.disallowedTools : [];
  // Deny precedence always wins over allow rules and permission modes.
  for (const rule of disallowed) {
    if (matchesToolRule(rule, toolName, input)) {
      return {
        behavior: "deny",
        message: `Tool '${toolName}' is denied by session policy.`,
        ...(toolUseID ? { toolUseID } : {}),
      };
    }
  }

  if (toolName === "ExitPlanMode") {
    return {
      behavior: "deny",
      message: "Plan exit requires explicit owner confirmation.",
      ...(toolUseID ? { toolUseID } : {}),
    };
  }

  const allowed = Array.isArray(session?.allowedTools) ? session.allowedTools : [];
  for (const rule of allowed) {
    if (matchesToolRule(rule, toolName, input)) {
      return {
        behavior: "allow",
        updatedInput: input && typeof input === "object" ? input : {},
        ...(toolUseID ? { toolUseID } : {}),
      };
    }
  }

  if (session?.permissionMode === "bypassPermissions" && session?.allowDangerouslySkipPermissions === true) {
    return {
      behavior: "allow",
      updatedInput: input && typeof input === "object" ? input : {},
      ...(toolUseID ? { toolUseID } : {}),
    };
  }

  return null;
}

export function buildPermissionRequestParams({
  threadId,
  turnId,
  requestId,
  toolName,
  input,
  options,
  secrets = [],
}) {
  const { permissionAction, toolArgs } = summarizeToolCall(toolName, input);
  const fileDiffs = computeToolDiffs(toolName, input, null);
  const suggestions = Array.isArray(options?.suggestions) ? options.suggestions : [];
  const redactedArgs = toolArgs ? redactText(toolArgs, secrets) : "";
  const summary = redactedArgs ? `${toolName}: ${redactedArgs}` : `Allow ${toolName}?`;
  return {
    threadId,
    turnId,
    requestId,
    ...(typeof options?.toolUseID === "string" ? { toolUseId: options.toolUseID } : {}),
    toolName,
    action: permissionAction,
    summary: summary.slice(0, 2000),
    allowAlways: suggestions.length > 0,
    ...(fileDiffs?.length ? { fileDiffs } : {}),
    input: input && typeof input === "object" ? input : {},
  };
}

export function parsePermissionReply(result, error, { input, toolUseID, suggestions, toolName, session }) {
  if (error || !result || typeof result !== "object") {
    return {
      behavior: "deny",
      message: "Permission request was cancelled or refused.",
      ...(toolUseID ? { toolUseID } : {}),
    };
  }
  const decision = typeof result.decision === "string" ? result.decision : "";
  const updatedInput = input && typeof input === "object" ? input : {};
  const denyMessage = typeof result.message === "string" && result.message.trim()
    ? result.message.trim().slice(0, 512)
    : "Denied by owner.";

  switch (decision) {
    case "allow_once":
      return {
        behavior: "allow",
        updatedInput,
        ...(toolUseID ? { toolUseID } : {}),
      };
    case "allow_always":
      if (session && Array.isArray(session.allowedTools) && (!suggestions || !suggestions.length)) {
        if (!session.allowedTools.includes(toolName)) session.allowedTools.push(toolName);
      }
      return {
        behavior: "allow",
        updatedInput,
        ...(toolUseID ? { toolUseID } : {}),
        ...(Array.isArray(suggestions) && suggestions.length > 0 ? { updatedPermissions: suggestions } : {}),
      };
    case "reject_always":
      if (session && Array.isArray(session.disallowedTools) && !session.disallowedTools.includes(toolName)) {
        session.disallowedTools.push(toolName);
      }
      return {
        behavior: "deny",
        message: denyMessage,
        ...(toolUseID ? { toolUseID } : {}),
      };
    case "reject_once":
    default:
      return {
        behavior: "deny",
        message: denyMessage,
        ...(toolUseID ? { toolUseID } : {}),
      };
  }
}

export function normalizeAskUserQuestions(input) {
  const raw = Array.isArray(input?.questions) ? input.questions : [];
  const questions = [];
  for (let i = 0; i < raw.length && questions.length < 16; i++) {
    const q = raw[i];
    if (!q || typeof q !== "object") continue;
    const questionText = typeof q.question === "string" && q.question.trim()
      ? q.question.trim()
      : null;
    if (!questionText) continue;
    const id = typeof q.id === "string" && q.id.trim() ? q.id.trim() : `q-${i + 1}`;
    const header = typeof q.header === "string" && q.header.trim() ? q.header.trim() : `Question ${i + 1}`;
    const rawOpts = Array.isArray(q.options) ? q.options : [];
    const options = [];
    const seen = new Set();
    for (const opt of rawOpts) {
      if (typeof opt === "string" && opt.trim()) {
        const label = opt.trim();
        if (seen.has(label)) continue;
        seen.add(label);
        options.push({ label, description: "" });
      } else if (opt && typeof opt === "object" && typeof opt.label === "string" && opt.label.trim()) {
        const label = opt.label.trim();
        if (seen.has(label)) continue;
        seen.add(label);
        options.push({
          label,
          description: typeof opt.description === "string" ? opt.description.trim() : "",
        });
      }
    }
    questions.push({
      id,
      header,
      question: questionText,
      options,
      multiSelect: q.multiSelect === true,
    });
  }
  return questions;
}

export function buildQuestionRequestParams({ threadId, turnId, requestId, input, toolUseID }) {
  const questions = normalizeAskUserQuestions(input);
  return {
    threadId,
    turnId,
    requestId,
    ...(toolUseID ? { toolUseId: toolUseID } : {}),
    questions,
  };
}

export function parseQuestionReply(result, error, { input, questions, toolUseID }) {
  if (error || !result || typeof result !== "object" || result.action === "cancel") {
    return {
      behavior: "deny",
      message: "User cancelled tool execution.",
      ...(toolUseID ? { toolUseID } : {}),
    };
  }
  if (result.action !== "answer" || !result.answers || typeof result.answers !== "object" || Array.isArray(result.answers)) {
    return {
      behavior: "deny",
      message: "Invalid question response payload.",
      ...(toolUseID ? { toolUseID } : {}),
    };
  }

  const provided = result.answers;
  const normalizedAnswers = {};
  const validIds = new Set(questions.map((q) => q.id));
  const validTexts = new Set(questions.map((q) => q.question));
  for (const key of Object.keys(provided)) {
    if (!validIds.has(key) && !validTexts.has(key)) {
      return {
        behavior: "deny",
        message: "Question response included an unknown question identifier.",
        ...(toolUseID ? { toolUseID } : {}),
      };
    }
  }

  for (const q of questions) {
    const rawVal = Object.prototype.hasOwnProperty.call(provided, q.id)
      ? provided[q.id]
      : provided[q.question];
    let answerString = "";
    if (Array.isArray(rawVal)) {
      const cleaned = rawVal
        .map((v) => (typeof v === "string" ? v.trim() : ""))
        .filter(Boolean);
      answerString = cleaned.join(", ");
    } else if (typeof rawVal === "string") {
      answerString = rawVal.trim();
    }
    if (!answerString) {
      return {
        behavior: "deny",
        message: `Missing answer for question '${q.header}'.`,
        ...(toolUseID ? { toolUseID } : {}),
      };
    }
    // Claude Code's AskUserQuestion tool contract keys `updatedInput.answers` by `q.question`.
    normalizedAnswers[q.question] = answerString;
  }

  return {
    behavior: "allow",
    updatedInput: {
      questions: Array.isArray(input?.questions) ? input.questions : questions,
      answers: normalizedAnswers,
    },
    ...(toolUseID ? { toolUseID } : {}),
  };
}

export function createCanUseToolHandler({
  turnId,
  controller,
  getSession,
  isClosed,
  pendingControls,
  secrets,
  controlTimeoutMs,
  emit,
}) {
  return async (toolName, input, options) => {
    const toolUseID = typeof options?.toolUseID === "string" ? options.toolUseID : undefined;
    if (toolName !== "AskUserQuestion") {
      const immediate = evaluateToolPermissionPolicy({
        toolName,
        input,
        session: getSession(),
        toolUseID,
      });
      if (immediate) return immediate;
    }

    if (pendingControls.size >= MAX_PENDING_REQUESTS) {
      return {
        behavior: "deny",
        message: "Too many pending interactive tool requests",
        ...(toolUseID ? { toolUseID } : {}),
      };
    }

    const isQuestion = toolName === "AskUserQuestion";
    const requestId = `${isQuestion ? "q" : "perm"}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const threadId = getSession()?.sessionId || "";

    const requestParams = isQuestion
      ? buildQuestionRequestParams({ threadId, turnId, requestId, input, toolUseID })
      : buildPermissionRequestParams({
          threadId,
          turnId,
          requestId,
          toolName,
          input,
          options,
          secrets,
        });

    if (isQuestion && requestParams.questions.length === 0) {
      return {
        behavior: "deny",
        message: "AskUserQuestion contained no valid questions.",
        ...(toolUseID ? { toolUseID } : {}),
      };
    }

    return new Promise((resolve) => {
      let settled = false;
      const finish = (decision) => {
        if (settled) return;
        settled = true;
        controller.signal.removeEventListener("abort", onAbort);
        options?.signal?.removeEventListener("abort", onAbort);
        clearTimeout(timer);
        pendingControls.delete(requestId);
        resolve(decision);
      };

      const emitResolved = (reason) => {
        const session = getSession();
        if (!isClosed() && session) {
          emit(makeRpcNotification("request/resolved", {
            threadId: session.sessionId,
            requestId,
            reason,
          }));
        }
      };

      const onAbort = () => {
        emitResolved("aborted");
        finish({
          behavior: "deny",
          message: isQuestion ? "User cancelled tool execution." : "Turn aborted before decision",
          ...(toolUseID ? { toolUseID } : {}),
        });
      };

      const timer = setTimeout(() => {
        emitResolved("expired");
        finish({
          behavior: "deny",
          message: isQuestion ? "Question timed out before answer." : "Permission request expired.",
          ...(toolUseID ? { toolUseID } : {}),
        });
      }, controlTimeoutMs);

      controller.signal.addEventListener("abort", onAbort, { once: true });
      options?.signal?.addEventListener("abort", onAbort, { once: true });

      pendingControls.set(requestId, {
        kind: isQuestion ? "question" : "permission",
        timer,
        settleFromClient: (result, error) => {
          const decision = isQuestion
            ? parseQuestionReply(result, error, {
                input,
                questions: requestParams.questions,
                toolUseID,
              })
            : parsePermissionReply(result, error, {
                input,
                toolUseID,
                suggestions: options?.suggestions,
                toolName,
                session: getSession(),
              });
          finish(decision);
        },
        cancel: (reason) => {
          finish({
            behavior: "deny",
            message: reason,
            ...(toolUseID ? { toolUseID } : {}),
          });
        },
      });

      emit(makeRpcRequest(
        requestId,
        isQuestion ? "question/request" : "permission/request",
        requestParams,
      ));
    });
  };
}

export function buildQueryCompatibilityFingerprint({
  session,
  promptSuggestionsEnabled,
  executablePath,
  auth,
  launchScope,
  scopedEnv,
}) {
  const sortedEnv = Object.entries(scopedEnv || {})
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    sessionRef: session,
    sessionId: session?.sessionId || "",
    cwd: session?.cwd || "",
    model: session?.model || "",
    effort: session?.effort || "",
    permissionMode: session?.permissionMode || "default",
    allowDangerouslySkipPermissions: Boolean(session?.allowDangerouslySkipPermissions),
    systemPrompt: session?.systemPrompt || "",
    toolsKey: JSON.stringify({
      disallowedTools: Array.isArray(session?.disallowedTools) ? session.disallowedTools : [],
      allowedTools: Array.isArray(session?.allowedTools) ? session.allowedTools : [],
    }),
    promptSuggestionsEnabled: Boolean(promptSuggestionsEnabled),
    executablePath: executablePath || "",
    authKey: JSON.stringify({
      billingMode: auth?.billingMode || "",
      entitlement: auth?.entitlement || "",
      cliAuth: auth?.cliAuth || "",
      sdkAuth: auth?.sdkAuth || "",
      accountLabel: auth?.accountLabel || "",
      targetInstallationId: auth?.targetInstallationId || "",
      targetAccountId: auth?.targetAccountId || "",
      confirmedBillingMethod: auth?.confirmedBillingMethod ?? null,
    }),
    launchScopeKey: JSON.stringify({
      subscriptionScope: launchScope?.subscriptionScope || "",
      configDir: launchScope?.configDir || "",
      selectedBillingMethod: launchScope?.selectedBillingMethod ?? null,
      isolatedAccount: Boolean(launchScope?.isolatedAccount),
      allowInheritedApiKey: Boolean(launchScope?.allowInheritedApiKey),
    }),
    envKey: JSON.stringify(sortedEnv),
  };
}

export function matchesReusableModel(liveModel, observedModel, candidateModel) {
  const next = candidateModel || "";
  if (next === (liveModel || "")) return true;
  if (observedModel && next === observedModel) return true;
  return false;
}

export function matchesReusablePermissionMode(
  liveMode,
  liveAllowBypass,
  observedMode,
  candidateMode,
  candidateAllowBypass,
) {
  if (Boolean(candidateAllowBypass) !== Boolean(liveAllowBypass)) return false;
  const next = candidateMode || "default";
  if (next === (liveMode || "default")) return true;
  if (observedMode && next === observedMode) return true;
  return false;
}

export function compareQueryFingerprints(liveFp, nextFp, observed = null) {
  if (!liveFp || !nextFp) return { ok: false, reason: "no_query" };
  if (liveFp.sessionRef !== nextFp.sessionRef) return { ok: false, reason: "session_ref" };
  if (liveFp.sessionId !== nextFp.sessionId) return { ok: false, reason: "session_id" };
  if (liveFp.cwd !== nextFp.cwd) return { ok: false, reason: "cwd" };
  if (!matchesReusableModel(liveFp.model, observed?.model, nextFp.model)) {
    return { ok: false, reason: "model" };
  }
  if (liveFp.effort !== nextFp.effort) return { ok: false, reason: "effort" };
  if (
    !matchesReusablePermissionMode(
      liveFp.permissionMode,
      liveFp.allowDangerouslySkipPermissions,
      observed?.permissionMode,
      nextFp.permissionMode,
      nextFp.allowDangerouslySkipPermissions,
    )
  ) {
    return { ok: false, reason: "mode" };
  }
  if (liveFp.systemPrompt !== nextFp.systemPrompt) return { ok: false, reason: "system_prompt" };
  if (liveFp.toolsKey !== nextFp.toolsKey) return { ok: false, reason: "tools" };
  if (liveFp.promptSuggestionsEnabled !== nextFp.promptSuggestionsEnabled) {
    return { ok: false, reason: "prompt_suggestions" };
  }
  if (liveFp.executablePath !== nextFp.executablePath) return { ok: false, reason: "executable" };
  if (liveFp.authKey !== nextFp.authKey) return { ok: false, reason: "auth" };
  if (liveFp.launchScopeKey !== nextFp.launchScopeKey) return { ok: false, reason: "scope" };
  if (liveFp.envKey !== nextFp.envKey) return { ok: false, reason: "env" };
  return { ok: true, reason: "none" };
}

export function isQuerySettingChange(session, reusable, { nextModel, nextEffort, nextSdkMode }) {
  if (!session) return true;
  const nextAllowBypass = nextSdkMode === "bypassPermissions";
  if (reusable && typeof reusable.matchesSettings === "function") {
    return !reusable.matchesSettings({
      model: nextModel,
      effort: nextEffort,
      permissionMode: nextSdkMode,
      allowDangerouslySkipPermissions: nextAllowBypass,
    });
  }
  return nextModel !== session.model
    || nextEffort !== session.effort
    || nextSdkMode !== session.permissionMode
    || nextAllowBypass !== Boolean(session.allowDangerouslySkipPermissions);
}

export function buildTurnQueryOptions({
  session,
  sessionBindingOptions,
  promptSuggestionsEnabled,
  executablePath,
  scopedEnv,
  abortController,
  canUseTool,
}) {
  return {
    cwd: session.cwd,
    model: session.model || undefined,
    effort: session.effort || undefined,
    permissionMode: session.permissionMode || "default",
    ...(session.allowDangerouslySkipPermissions ? { allowDangerouslySkipPermissions: true } : {}),
    ...(session.disallowedTools.length > 0 ? { disallowedTools: [...session.disallowedTools] } : {}),
    ...(session.allowedTools.length > 0 ? { allowedTools: [...session.allowedTools] } : {}),
    systemPrompt: session.systemPrompt || undefined,
    ...sessionBindingOptions,
    persistSession: true,
    replayUserMessages: true,
    extraArgs: { "replay-user-messages": null },
    includePartialMessages: true,
    ...(promptSuggestionsEnabled ? { promptSuggestions: true } : {}),
    thinking: { type: "adaptive", display: "summarized" },
    settings: { showThinkingSummaries: true },
    pathToClaudeCodeExecutable: executablePath,
    env: scopedEnv,
    abortController,
    canUseTool,
  };
}

const FORBIDDEN_CALLER_CONFIG_KEYS = new Set([
  "mcpServers",
  "servers",
  "config",
  "command",
  "args",
  "env",
  "url",
  "headers",
  "executable",
  "executablePath",
  "pathToClaudeCodeExecutable",
  "transport",
  "type",
]);

const MCP_COMMON_ALLOWED_KEYS = new Set([
  "threadId",
  "expectedGeneration",
  "expectedScope",
  "hostControlOrigin",
  "hostTurnOrigin",
]);

const MCP_ACTION_ALLOWED_KEYS = Object.freeze({
  status: MCP_COMMON_ALLOWED_KEYS,
  reconnect: new Set([...MCP_COMMON_ALLOWED_KEYS, "serverName"]),
  toggle: new Set([...MCP_COMMON_ALLOWED_KEYS, "serverName", "enabled"]),
});

const ALLOWED_MCP_STATUSES = new Set([
  "connected",
  "failed",
  "needs-auth",
  "pending",
  "disabled",
  "unknown",
]);

const ALLOWED_MCP_TRANSPORTS = new Set([
  "stdio",
  "sse",
  "http",
  "sdk",
  "claudeai-proxy",
]);

const SAFE_SCOPE_RE = /^[A-Za-z0-9._-]{1,32}$/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const MAX_MCP_SERVERS = 64;
const MAX_MCP_ERROR_LEN = 200;

export function sanitizeMcpErrorText(raw, secrets = []) {
  let out = redactText(String(raw ?? ""), secrets);
  out = out.replace(/(?:https?|wss?):\/\/[^\s"'<>]+/gi, "<redacted-url>");
  out = out.replace(/\b[A-Z][A-Z0-9_]{2,}=[^\s,;]+/g, "<redacted-env>");
  out = out.replace(/(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:Bearer|Basic)\s+[^\s"']+)/gi, "<redacted>");
  out = out.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  return out.slice(0, MAX_MCP_ERROR_LEN);
}

export function validateMcpControlRequest(action, params = {}) {
  const allowedKeys = MCP_ACTION_ALLOWED_KEYS[action];
  if (!allowedKeys) {
    return { ok: false, code: RPC_ERROR.METHOD_NOT_FOUND, reason: `Unsupported MCP control action '${action}'` };
  }
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return { ok: false, code: RPC_ERROR.INVALID_PARAMS, reason: "MCP control parameters must be an object" };
  }
  for (const key of Object.keys(params)) {
    if (FORBIDDEN_CALLER_CONFIG_KEYS.has(key)) {
      return {
        ok: false,
        code: RPC_ERROR.INVALID_PARAMS,
        reason: "Caller-supplied MCP server configuration or executable is forbidden",
      };
    }
    if (!allowedKeys.has(key)) {
      return { ok: false, code: RPC_ERROR.INVALID_PARAMS, reason: `Unexpected MCP control parameter '${key}'` };
    }
  }
  const threadId = typeof params.threadId === "string" ? params.threadId.trim() : "";
  if (!threadId || threadId.length > 128 || CONTROL_CHARS_RE.test(threadId) || threadId !== params.threadId) {
    return { ok: false, code: RPC_ERROR.INVALID_PARAMS, reason: "MCP control requires an exact valid threadId" };
  }
  let expectedGeneration = null;
  if (params.expectedGeneration !== undefined && params.expectedGeneration !== null) {
    if (typeof params.expectedGeneration !== "number" || !Number.isSafeInteger(params.expectedGeneration) || params.expectedGeneration < 0) {
      return { ok: false, code: RPC_ERROR.INVALID_PARAMS, reason: "MCP expectedGeneration must be a non-negative integer" };
    }
    expectedGeneration = params.expectedGeneration;
  }
  let serverName = null;
  if (action === "reconnect" || action === "toggle") {
    if (typeof params.serverName !== "string") {
      return { ok: false, code: RPC_ERROR.INVALID_PARAMS, reason: "MCP control requires a serverName string" };
    }
    const trimmed = params.serverName.trim();
    if (!trimmed || trimmed !== params.serverName || trimmed.length > 128 || CONTROL_CHARS_RE.test(trimmed)) {
      return { ok: false, code: RPC_ERROR.INVALID_PARAMS, reason: "MCP serverName is malformed" };
    }
    serverName = trimmed;
  }
  let enabled = null;
  if (action === "toggle") {
    if (typeof params.enabled !== "boolean") {
      return { ok: false, code: RPC_ERROR.INVALID_PARAMS, reason: "MCP toggle requires a boolean enabled flag" };
    }
    enabled = params.enabled;
  }
  return { ok: true, threadId, expectedGeneration, serverName, enabled };
}

export function sanitizeMcpServerList(rawServers, { secrets = [], toggleSupported = false } = {}) {
  if (!Array.isArray(rawServers)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of rawServers) {
    if (out.length >= MAX_MCP_SERVERS) break;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rawName = typeof entry.name === "string" ? entry.name.trim() : "";
    const name = redactText(rawName, secrets).replace(/[\x00-\x1f\x7f]+/g, "").trim().slice(0, 128);
    if (!name || seen.has(name)) continue;
    seen.add(name);

    const rawStatus = typeof entry.status === "string" ? entry.status.trim().toLowerCase() : "";
    const status = ALLOWED_MCP_STATUSES.has(rawStatus) ? rawStatus : "unknown";

    const rawTransport = typeof entry.config?.type === "string"
      ? entry.config.type.trim().toLowerCase()
      : typeof entry.type === "string"
        ? entry.type.trim().toLowerCase()
        : "";
    const transport = ALLOWED_MCP_TRANSPORTS.has(rawTransport) ? rawTransport : undefined;

    const rawScope = typeof entry.scope === "string" ? entry.scope.trim() : "";
    const scope = SAFE_SCOPE_RE.test(rawScope) ? rawScope : undefined;

    let serverInfo;
    if (entry.serverInfo && typeof entry.serverInfo === "object" && !Array.isArray(entry.serverInfo)) {
      const infoName = typeof entry.serverInfo.name === "string"
        ? redactText(entry.serverInfo.name, secrets).replace(/[\x00-\x1f\x7f]+/g, "").trim().slice(0, 128)
        : "";
      const infoVersion = typeof entry.serverInfo.version === "string"
        ? redactText(entry.serverInfo.version, secrets).replace(/[\x00-\x1f\x7f]+/g, "").trim().slice(0, 64)
        : "";
      if (infoName) {
        serverInfo = { name: infoName, ...(infoVersion ? { version: infoVersion } : {}) };
      }
    }

    const toolCount = Array.isArray(entry.tools) ? Math.min(1024, entry.tools.length) : undefined;
    const error = typeof entry.error === "string" && entry.error.trim()
      ? sanitizeMcpErrorText(entry.error, secrets) || "MCP server error"
      : undefined;

    const isSdkInProcess = transport === "sdk";
    const isManaged = scope === "managed";
    const canReconnect = !isSdkInProcess && status !== "disabled";
    const canToggle = Boolean(toggleSupported) && !isSdkInProcess && !isManaged;

    out.push({
      name,
      status,
      ...(transport ? { transport } : {}),
      ...(scope ? { scope } : {}),
      ...(serverInfo ? { serverInfo } : {}),
      ...(toolCount !== undefined ? { toolCount } : {}),
      ...(error ? { error } : {}),
      canReconnect,
      canToggle,
    });
  }
  return out;
}

export async function executeLiveMcpControl({
  action,
  params = {},
  getState,
  assertAuthority,
  onAuthorityLoss,
  onDeadReusable,
  withTimeout,
  timeoutMs,
  fail,
}) {
  const checked = validateMcpControlRequest(action, params);
  if (!checked.ok) fail(checked.code, checked.reason);

  const initial = getState();
  if (initial.closed) fail(RPC_ERROR.RUNTIME_UNAVAILABLE, "Claude SDK runtime has closed");
  if (!initial.initialized) fail(RPC_ERROR.RUNTIME_UNAVAILABLE, "Claude SDK runtime is not initialized");
  if (!initial.session) fail(RPC_ERROR.INVALID_PARAMS, "No active Claude SDK session");
  if (checked.threadId !== initial.session.sessionId) {
    fail(RPC_ERROR.ACCOUNT_MISMATCH, "MCP control requires the exact bound Claude session");
  }
  if (checked.expectedGeneration !== null && checked.expectedGeneration !== initial.generation) {
    fail(RPC_ERROR.ACCOUNT_MISMATCH, "MCP control targets a stale session generation");
  }

  const authorityParams = {
    ...params,
    hostTurnOrigin: params.hostControlOrigin ?? params.hostTurnOrigin,
  };
  try {
    await assertAuthority(authorityParams);
  } catch (error) {
    await onAuthorityLoss();
    throw error;
  }

  const current = getState();
  const activeHandle = current.activeTurn?.query ?? null;
  const reusableHandle = current.reusableQuery && !current.reusableQuery.isDead()
    ? current.reusableQuery.queryHandle
    : null;
  const queryHandle = activeHandle || reusableHandle;
  const snapshot = {
    sessionRef: current.session,
    sessionId: current.session?.sessionId || "",
    generation: current.generation,
    queryHandle,
  };

  const assertStillOwned = (stage) => {
    const now = getState();
    const liveMatches = now.activeTurn?.query === snapshot.queryHandle
      || (now.reusableQuery && !now.reusableQuery.isDead() && now.reusableQuery.queryHandle === snapshot.queryHandle);
    if (
      now.closed
      || !now.initialized
      || now.session !== snapshot.sessionRef
      || now.session?.sessionId !== snapshot.sessionId
      || now.generation !== snapshot.generation
      || !liveMatches
    ) {
      fail(RPC_ERROR.ACCOUNT_MISMATCH, `Claude session handle superseded while ${stage}`);
    }
  };

  if (!queryHandle) {
    if (action === "status") {
      return {
        threadId: snapshot.sessionId,
        available: false,
        reason: "No live Claude session handle is active yet; start a turn first.",
        servers: [],
        generation: snapshot.generation,
      };
    }
    fail(RPC_ERROR.RUNTIME_UNAVAILABLE, "No live Claude session handle is active for MCP control");
  }

  if (typeof queryHandle.mcpServerStatus !== "function") {
    if (action === "status") {
      return {
        threadId: snapshot.sessionId,
        available: false,
        reason: "MCP server status inspection is unavailable on this SDK handle.",
        servers: [],
        generation: snapshot.generation,
      };
    }
    fail(RPC_ERROR.RUNTIME_UNAVAILABLE, "MCP server status inspection is unavailable on this SDK handle");
  }

  if (action === "reconnect" && typeof queryHandle.reconnectMcpServer !== "function") {
    fail(RPC_ERROR.METHOD_NOT_FOUND, "MCP server reconnect is not supported by this SDK runtime");
  }
  if (action === "toggle" && typeof queryHandle.toggleMcpServer !== "function") {
    fail(RPC_ERROR.METHOD_NOT_FOUND, "MCP server toggle is not supported by this SDK runtime");
  }

  const toggleSupported = typeof queryHandle.toggleMcpServer === "function";
  const runSdkCall = async (label, fn) => {
    try {
      return await withTimeout(fn(), timeoutMs, label);
    } catch (error) {
      const now = getState();
      if (now.reusableQuery?.isDead()) onDeadReusable();
      const detail = sanitizeMcpErrorText(error instanceof Error ? error.message : String(error), now.secrets);
      fail(RPC_ERROR.INTERNAL_ERROR, detail || `${label} failed`);
    }
  };

  const rawBefore = await runSdkCall("Query.mcpServerStatus", () => queryHandle.mcpServerStatus());
  assertStillOwned("inspecting MCP servers");
  const beforeServers = sanitizeMcpServerList(rawBefore, {
    secrets: getState().secrets,
    toggleSupported,
  });

  if (action === "status") {
    return {
      threadId: snapshot.sessionId,
      available: true,
      servers: beforeServers,
      generation: snapshot.generation,
    };
  }

  const target = beforeServers.find((entry) => entry.name === checked.serverName);
  if (!target) {
    fail(RPC_ERROR.INVALID_PARAMS, `MCP server '${checked.serverName}' is not registered on this live session`);
  }
  if (action === "reconnect" && !target.canReconnect) {
    fail(RPC_ERROR.INVALID_PARAMS, `MCP server '${target.name}' cannot be reconnected in its current state`);
  }
  if (action === "toggle" && !target.canToggle) {
    fail(RPC_ERROR.INVALID_PARAMS, `MCP server '${target.name}' cannot be toggled under session policy`);
  }

  assertStillOwned(`preparing MCP ${action}`);
  if (action === "reconnect") {
    await runSdkCall("Query.reconnectMcpServer", () => queryHandle.reconnectMcpServer(target.name));
  } else {
    await runSdkCall("Query.toggleMcpServer", () => queryHandle.toggleMcpServer(target.name, checked.enabled));
  }
  assertStillOwned(`applying MCP ${action}`);

  const rawAfter = await runSdkCall("Query.mcpServerStatus", () => queryHandle.mcpServerStatus());
  assertStillOwned(`verifying MCP ${action}`);
  const afterServers = sanitizeMcpServerList(rawAfter, {
    secrets: getState().secrets,
    toggleSupported,
  });

  return {
    threadId: snapshot.sessionId,
    available: true,
    servers: afterServers,
    generation: snapshot.generation,
  };
}

export async function probeQueryAccountAndCommands({
  sdk,
  activeQuery,
  cwd,
  executablePath,
  scopedEnv,
  timeoutMs,
  withTimeout,
  normalizeCommandsList,
  emptyPromptStream,
  hasCachedCommands,
  setCommands,
}) {
  if (activeQuery) {
    const info = typeof activeQuery.accountInfo === "function"
      ? await withTimeout(activeQuery.accountInfo(), timeoutMs, "Query.accountInfo")
      : null;
    if (typeof activeQuery.supportedCommands === "function") {
      try {
        const cmds = await withTimeout(activeQuery.supportedCommands(), timeoutMs, "Query.supportedCommands");
        const normalized = normalizeCommandsList(cmds);
        if (normalized.length > 0) setCommands(normalized);
      } catch {
        // Keep previously cached commands.
      }
    }
    return info;
  }

  const controller = new AbortController();
  const probeQuery = sdk.query({
    prompt: emptyPromptStream(controller.signal),
    options: {
      cwd,
      persistSession: false,
      pathToClaudeCodeExecutable: executablePath,
      env: scopedEnv,
      abortController: controller,
    },
  });
  try {
    if (typeof probeQuery?.initializationResult === "function") {
      const init = await withTimeout(probeQuery.initializationResult(), timeoutMs, "Query.initializationResult");
      const normalized = normalizeCommandsList(init?.commands);
      if (normalized.length > 0) setCommands(normalized);
    }
    if (typeof probeQuery?.supportedCommands === "function" && !hasCachedCommands()) {
      try {
        const cmds = await withTimeout(probeQuery.supportedCommands(), timeoutMs, "Query.supportedCommands");
        const normalized = normalizeCommandsList(cmds);
        if (normalized.length > 0) setCommands(normalized);
      } catch {
        // Non-fatal; commands remain empty.
      }
    }
    if (typeof probeQuery?.accountInfo === "function") {
      return await withTimeout(probeQuery.accountInfo(), timeoutMs, "Query.accountInfo");
    }
    return null;
  } finally {
    controller.abort();
    if (typeof probeQuery?.close === "function") {
      try {
        await probeQuery.close();
      } catch {
        // Bounded probe teardown ignores late close errors.
      }
    }
  }
}

export function resolveNextSettings(session, params = {}) {
  for (const key of Object.keys(params || {})) {
    if (FORBIDDEN_CALLER_CONFIG_KEYS.has(key)) {
      return { ok: false, reason: "Caller-supplied MCP server configuration or executable is forbidden" };
    }
  }
  let nextModel = session.model;
  let nextEffort = session.effort;
  let nextSdkMode = session.permissionMode;

  if (params.model !== undefined && params.model !== null && params.model !== "") {
    const checked = validateRequestedModel(params.model);
    if (!checked.ok) return { ok: false, reason: checked.reason };
    nextModel = checked.model;
  }
  if (params.effort !== undefined) {
    if (params.effort === null || params.effort === "") {
      nextEffort = null;
    } else if (typeof params.effort === "string") {
      nextEffort = params.effort.trim();
    } else {
      return { ok: false, reason: "Effort must be a string" };
    }
  }
  if (params.mode !== undefined && params.mode !== null && params.mode !== "") {
    const mapped = normalizeRuntimeModeToSdk(params.mode);
    if (!mapped) return { ok: false, reason: `Unsupported permission mode '${params.mode}'` };
    nextSdkMode = mapped;
  }
  const changed = nextModel !== session.model
    || nextEffort !== session.effort
    || nextSdkMode !== session.permissionMode;
  return { ok: true, nextModel, nextEffort, nextSdkMode, changed };
}
