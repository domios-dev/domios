import { computeToolDiffs, summarizeToolCall } from "./messages.mjs";
import {
  MAX_PENDING_REQUESTS,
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

export function resolveNextSettings(session, params = {}) {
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
