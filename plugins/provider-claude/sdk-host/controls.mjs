import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { askPerson, newRequestId, worksOn } from "./askPerson.mjs";
import { claudeExecutable } from "./environment.mjs";
import { buildPermissionRequestParams, parsePermissionReply } from "./permissionRequest.mjs";
import { buildPlanApprovalRequest, isPlanApproval, parsePlanReply } from "./planMode.mjs";
import { teardownQueryHandle } from "./queryLifecycle.mjs";
import {
  MAX_PENDING_REQUESTS,
  RPC_ERROR,
  redactText,
} from "./protocol.mjs";

// Preserve exact Claude SDK PermissionMode semantics: "auto" is Claude's classifier-assisted mode,
// distinct from "dontAsk" (headless deny-by-default). Never conflate them.
const RUNTIME_TO_SDK_MODE = Object.freeze({
  "approval-required": "default",
  "auto-accept-edits": "acceptEdits",
  "auto": "auto",
  "plan": "plan",
  "full-access": "bypassPermissions",
  "default": "default",
  "acceptEdits": "acceptEdits",
  "bypassPermissions": "bypassPermissions",
});

const SDK_TO_RUNTIME_MODE = Object.freeze({
  "default": "approval-required",
  "acceptEdits": "auto-accept-edits",
  "auto": "auto",
  "plan": "plan",
  "bypassPermissions": "full-access",
});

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
  // Which models exist is Claude's to say: gateways and Bedrock use names of their own.
  if (!trimmed || trimmed.length > 256 || trimmed.startsWith("-") || /[\s\0]/.test(trimmed)) {
    return { ok: false, reason: "Model id is invalid" };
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

export function attachmentStagingReadDirs() {
  const tmp = os.tmpdir();
  return [
    path.join(tmp, "codeterm-chat"),
    path.join(tmp, "codeterm-images"),
    path.join(tmp, "codeterm-files"),
  ];
}

function realpathSafe(target) {
  try {
    return typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native(target)
      : fs.realpathSync(target);
  } catch {
    return null;
  }
}

function canonicalForContainment(rawPath) {
  let current = path.resolve(rawPath);
  const tail = [];
  for (;;) {
    const real = realpathSafe(current);
    if (real !== null) {
      let resolved = tail.length ? path.join(real, ...tail.reverse()) : real;
      if (process.platform === "win32") resolved = resolved.replace(/^\\\\\?\\/, "");
      return resolved;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return process.platform === "win32" ? current.replace(/^\\\\\?\\/, "") : current;
    }
    tail.push(path.basename(current));
    current = parent;
  }
}

function isPathInsideDir(candidate, dir) {
  if (typeof candidate !== "string" || !candidate.trim() || candidate.includes("\0")) return false;
  if (typeof dir !== "string" || !dir.trim()) return false;
  const resolvedCandidate = canonicalForContainment(candidate.trim());
  const resolvedDir = canonicalForContainment(dir);
  const rel = process.platform === "win32"
    ? path.win32.relative(resolvedDir.toLowerCase(), resolvedCandidate.toLowerCase())
    : path.relative(resolvedDir, resolvedCandidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function isAttachmentStagingRead(toolName, input, stagingDirs = attachmentStagingReadDirs()) {
  if (toolName !== "Read") return false;
  const filePath = typeof input?.file_path === "string" ? input.file_path.trim() : "";
  if (!filePath) return false;
  return stagingDirs.some((dir) => isPathInsideDir(filePath, dir));
}

export function evaluateToolPermissionPolicy({
  toolName,
  input,
  session,
  toolUseID,
  stagingDirs = attachmentStagingReadDirs(),
}) {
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

  // A plan is always put to a person, whatever the allow rules or the mode say.
  if (isPlanApproval(toolName)) return null;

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

  if (allowed.length === 0 && isAttachmentStagingRead(toolName, input, stagingDirs)) {
    return {
      behavior: "allow",
      updatedInput: input && typeof input === "object" ? input : {},
      ...(toolUseID ? { toolUseID } : {}),
    };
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

export function createCanUseToolHandler(ports) {
  const { turnId, getSession, pendingControls, secrets, onModeChosen = () => {}, stagingDirs } = ports;
  const effectiveStagingDirs = stagingDirs ?? attachmentStagingReadDirs();
  return async (toolName, input, options) => {
    const toolUseID = typeof options?.toolUseID === "string" ? options.toolUseID : undefined;
    if (toolName !== "AskUserQuestion") {
      const session = getSession();
      const immediate = evaluateToolPermissionPolicy({
        toolName,
        input,
        session,
        toolUseID,
        stagingDirs: effectiveStagingDirs,
      });
      const stagingRead = (Array.isArray(session?.allowedTools) ? session.allowedTools.length === 0 : true)
        && isAttachmentStagingRead(toolName, input, effectiveStagingDirs);
      // An action Auto mode could not check needs a person, except read-only staging attachments.
      if (immediate && !(options?.autoModeUnchecked === true && immediate.behavior === "allow" && !stagingRead)) return immediate;
    }

    if (pendingControls.size >= MAX_PENDING_REQUESTS) {
      return {
        behavior: "deny",
        message: "Too many pending interactive tool requests",
        ...(toolUseID ? { toolUseID } : {}),
      };
    }

    const isPlan = isPlanApproval(toolName);
    const isQuestion = isPlan || toolName === "AskUserQuestion";
    const requestId = newRequestId(isQuestion ? "q" : "perm");
    const threadId = getSession()?.sessionId || "";

    const requestParams = isPlan
      ? buildPlanApprovalRequest({ threadId, turnId, requestId, input, toolUseID, session: getSession() })
      : isQuestion
      ? buildQuestionRequestParams({ threadId, turnId, requestId, input, toolUseID })
      : buildPermissionRequestParams({
          threadId,
          turnId,
          requestId,
          toolName,
          input,
          options,
          session: getSession(),
          secrets,
        });

    if (isQuestion && requestParams.questions.length === 0) {
      return {
        behavior: "deny",
        message: "AskUserQuestion contained no valid questions.",
        ...(toolUseID ? { toolUseID } : {}),
      };
    }

    const words = {
      aborted: isQuestion ? "User cancelled tool execution." : "Turn aborted before decision",
      expired: isQuestion ? "Nobody was there to answer this question." : "Permission request expired.",
    };
    return askPerson({
      ...ports,
      requestId,
      kind: isQuestion ? "question" : "permission",
      method: isQuestion ? "question/request" : "permission/request",
      params: turnId === null ? { ...requestParams, outlivesTurn: true } : requestParams,
      stillWorks: turnId === null ? () => worksOn(getSession(), options?.agentID) : null,
      signal: options?.signal,
      parseReply: (result, error) => {
        if (isPlan) return parsePlanReply(result, error, { input, toolUseID, session: getSession() });
        if (isQuestion) return parseQuestionReply(result, error, { input, questions: requestParams.questions, toolUseID });
        return parsePermissionReply(result, error, { input, toolUseID, options });
      },
      refused: (cause, reason) => ({
        behavior: "deny",
        message: reason ?? words[cause],
        ...(toolUseID ? { toolUseID } : {}),
      }),
      onAnswered: (decision) => {
        const chosen = decision.updatedPermissions?.find((update) => update.type === "setMode");
        if (chosen) onModeChosen(chosen.mode);
      },
    });
  };
}

/** The live query's callbacks, answered by whichever turn runs when Claude asks. */
export function liveAnswerHandlers(getQuery, getSession) {
  return {
    // A background agent works on after the answer that started it, so its questions belong to the process.
    canUseTool: async (toolName, input, options) => {
      const query = getQuery();
      const handler = worksOn(getSession(), options?.agentID) ? query?.agentToolHandler : query?.activeToolHandler;
      return handler?.(toolName, input, options) ?? { behavior: "deny", message: "No active turn for tool approval" };
    },
    onElicitation: async (...request) => {
      const query = getQuery();
      const handler = query?.activeElicitationHandler ?? query?.agentElicitationHandler;
      return handler?.(...request) ?? { action: "cancel" };
    },
  };
}

const NON_DECIDING_REUSE_ENV_KEYS = new Set(["CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION"]);

export const DEFERRABLE_RESTART_REASONS = Object.freeze(new Set(["executable", "tools"]));

function normalizedRules(rules) {
  return Array.isArray(rules) ? [...new Set(rules)].sort() : [];
}

export function buildQueryCompatibilityFingerprint({
  session,
  executablePath,
  auth,
  launchScope,
  scopedEnv,
}) {
  const sortedEnv = Object.entries(scopedEnv || {})
    .filter(([k, v]) => v !== undefined && !NON_DECIDING_REUSE_ENV_KEYS.has(k.toUpperCase()))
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
    allowedTools: normalizedRules(session?.allowedTools),
    disallowedTools: normalizedRules(session?.disallowedTools),
    executablePath: executablePath || "",
    auth: {
      billingMode: auth?.billingMode || "",
      apiProvider: auth?.apiProvider || "",
      accountLabel: auth?.accountLabel || "",
      organization: auth?.organization || "",
      credentialFingerprint: auth?.credentialFingerprint || "",
      targetInstallationId: auth?.targetInstallationId || "",
      targetAccountId: auth?.targetAccountId || "",
      confirmedBillingMethod: auth?.confirmedBillingMethod ?? null,
    },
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

function isKnownBillingMode(mode) {
  return Boolean(mode) && mode !== "unknown";
}

export function matchesReusableAuth(live, next) {
  if (!live || !next) return live === next;
  if (live.targetInstallationId !== next.targetInstallationId) return false;
  if (live.targetAccountId !== next.targetAccountId) return false;
  if (live.apiProvider !== next.apiProvider) return false;
  if (live.confirmedBillingMethod !== next.confirmedBillingMethod) return false;
  if (isKnownBillingMode(live.billingMode) && isKnownBillingMode(next.billingMode) && live.billingMode !== next.billingMode) {
    return false;
  }
  if (live.accountLabel && next.accountLabel && live.accountLabel !== next.accountLabel) return false;
  if (live.organization && next.organization && live.organization !== next.organization) return false;
  if (live.credentialFingerprint && next.credentialFingerprint && live.credentialFingerprint !== next.credentialFingerprint) {
    const sameSubscriptionAccount = live.billingMode === "subscription"
      && next.billingMode === "subscription"
      && Boolean(live.accountLabel && next.accountLabel && live.accountLabel === next.accountLabel)
      && (live.organization || "") === (next.organization || "");
    if (!sameSubscriptionAccount) return false;
  }
  return true;
}

function compareToolsPolicy(liveFp, nextFp) {
  const liveAllowed = liveFp.allowedTools || [];
  const nextAllowed = nextFp.allowedTools || [];
  const liveDisallowed = liveFp.disallowedTools || [];
  const nextDisallowed = nextFp.disallowedTools || [];
  if (
    liveAllowed.length === nextAllowed.length
    && liveDisallowed.length === nextDisallowed.length
    && liveAllowed.every((rule, i) => rule === nextAllowed[i])
    && liveDisallowed.every((rule, i) => rule === nextDisallowed[i])
  ) {
    return null;
  }
  const prevDisallowed = new Set(liveDisallowed);
  const nextAllowedSet = new Set(nextAllowed);
  const restricted = nextDisallowed.some((rule) => !prevDisallowed.has(rule))
    || (liveAllowed.length === 0 && nextAllowed.length > 0)
    || (nextAllowed.length > 0 && liveAllowed.some((rule) => !nextAllowedSet.has(rule)));
  return restricted ? "tools_restricted" : "tools";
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
  // A process started with Full access can also run without it, never the other way round.
  if (candidateAllowBypass && !liveAllowBypass) return false;
  const next = candidateMode || "default";
  // Planning starts and ends inside a running process, so only the mode it is in now counts.
  if (observedMode && [liveMode, observedMode, next].includes("plan")) return next === observedMode;
  if (next === (liveMode || "default")) return true;
  if (observedMode && next === observedMode) return true;
  return false;
}

export function compareQueryFingerprints(liveFp, nextFp, observed = null) {
  if (!liveFp || !nextFp) return { ok: false, reason: "no_query" };
  if (liveFp.sessionRef !== nextFp.sessionRef) return { ok: false, reason: "session_ref" };
  if (liveFp.sessionId !== nextFp.sessionId) return { ok: false, reason: "session_id" };
  if (liveFp.cwd !== nextFp.cwd) return { ok: false, reason: "cwd" };
  if (!matchesReusableAuth(liveFp.auth, nextFp.auth)) return { ok: false, reason: "auth" };
  if (liveFp.launchScopeKey !== nextFp.launchScopeKey) return { ok: false, reason: "scope" };
  if (liveFp.envKey !== nextFp.envKey) return { ok: false, reason: "env" };
  const toolsChange = compareToolsPolicy(liveFp, nextFp);
  if (toolsChange === "tools_restricted") return { ok: false, reason: "tools_restricted" };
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
  if (toolsChange) return { ok: false, reason: toolsChange };
  if (liveFp.systemPrompt !== nextFp.systemPrompt) return { ok: false, reason: "system_prompt" };
  if (liveFp.executablePath !== nextFp.executablePath) return { ok: false, reason: "executable" };
  return { ok: true, reason: "none" };
}

// Only the preset keeps Claude Code's own prompt. A recorded prompt keeps the first text until compaction,
// hiding a changed role or task; the fresh one is byte-equal between turns, so it costs no prompt cache.
function claudeCodePrompt(append) {
  return { type: "preset", preset: "claude_code", snapshot: false, ...(append ? { append } : {}) };
}

export function buildTurnQueryOptions({
  session,
  sessionBindingOptions,
  promptSuggestionsEnabled,
  executablePath,
  scopedEnv,
  abortController,
  canUseTool,
  onElicitation = null,
  onStderr = null,
  keepsQuery = false,
}) {
  return {
    ...(onStderr ? { stderr: onStderr } : {}),
    cwd: session.cwd,
    model: session.model || undefined,
    effort: session.effort || undefined,
    permissionMode: session.permissionMode || "default",
    ...(session.allowDangerouslySkipPermissions ? { allowDangerouslySkipPermissions: true } : {}),
    ...(session.disallowedTools.length > 0 ? { disallowedTools: [...session.disallowedTools] } : {}),
    ...(session.allowedTools.length > 0 ? { allowedTools: [...session.allowedTools] } : {}),
    systemPrompt: claudeCodePrompt(session.systemPrompt),
    ...sessionBindingOptions,
    // Background work has its own stop button, so Stop ends the turn only, as in the terminal.
    // Where the process ends with the turn, Claude has to end that work itself.
    perTaskStopAffordance: keepsQuery,
    persistSession: true,
    replayUserMessages: true,
    extraArgs: { "replay-user-messages": null },
    includePartialMessages: true,
    ...(promptSuggestionsEnabled ? { promptSuggestions: true } : {}),
    thinking: { type: "adaptive", display: "summarized" },
    settings: {
      showThinkingSummaries: true,
      ...(scopedEnv?.CLAUDE_CODE_ARTIFACT === "1" ? { enableArtifact: true } : {}),
    },
    settingsDelivery: "argv",
    ...claudeExecutable(executablePath),
    env: scopedEnv,
    abortController,
    canUseTool,
    askWhenAutoModeCannotCheck: true,
    ...(onElicitation ? { onElicitation } : {}),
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

const KNOWN_MCP_STATUSES = new Set([
  "connected",
  "failed",
  "needs-auth",
  "pending",
  "disabled",
]);

const ACTIONABLE_MCP_TRANSPORTS = new Set([
  "stdio",
  "sse",
  "http",
  "claudeai-proxy",
]);

const DISPLAY_MCP_TRANSPORTS = new Set([
  ...ACTIONABLE_MCP_TRANSPORTS,
  "sdk",
]);

const RECONNECTABLE_MCP_SCOPES = new Set([
  "project",
  "user",
  "local",
  "dynamic",
  "plugin",
  "claudeai",
]);

const TOGGLEABLE_MCP_SCOPES = new Set([
  "project",
  "user",
  "local",
  "dynamic",
]);

const DISPLAY_MCP_SCOPES = new Set([
  ...RECONNECTABLE_MCP_SCOPES,
  "managed",
]);

const SAFE_SERVER_INFO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const SAFE_SERVER_INFO_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,31}$/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const MAX_MCP_SERVERS = 64;

function isExactUnmodifiedServerId(raw, secrets = []) {
  if (typeof raw !== "string") return false;
  if (!raw || raw.length > 128 || raw.trim() !== raw || CONTROL_CHARS_RE.test(raw)) return false;
  return redactText(raw, secrets) === raw;
}

const EXIT_CODE_RE = /(?:\b(?:exited|stopped|terminated|closed)\s+(?:with\s+)?(?:status|code)\s+(-?\d{1,4})\b|\bexit\s+(?:code|status)\s*[:=]?\s*(-?\d{1,4})\b)/i;
const HTTP_STATUS_RE = /(?:\bHTTP(?:\/\d(?:\.\d)?)?\s+|\bstatus(?:\s+code)?\s*[:=]?\s*)([45]\d{2})\b/i;

function classifyMcpServerError(status, rawError) {
  if (status === "needs-auth") return "Authentication required";
  const raw = typeof rawError === "string" ? rawError.trim() : "";
  if (raw) {
    if (/\b(?:ENOENT|command not found|not recognized as an internal or external command|no such file or directory|cannot find the file|executable file not found)\b/i.test(raw)) {
      return "Program not found";
    }
    const exitMatch = EXIT_CODE_RE.exec(raw);
    if (exitMatch) {
      return `Stopped right after start (exit code ${exitMatch[1] ?? exitMatch[2]})`;
    }
    if (/\b(?:process\s+(?:exited|closed|terminated)|connection\s+closed\s+before\s+initiali|eof\s+during\s+handshake|unexpected\s+eof|broken\s+pipe|EPIPE)\b/i.test(raw)) {
      return "Stopped right after start";
    }
    if (/\b(?:ETIMEDOUT|timed?\s*out|deadline\s+exceeded|request\s+timeout)\b/i.test(raw)) {
      return "No answer in time";
    }
    if (/\bECONNREFUSED\b|connection\s+refused/i.test(raw)) {
      return "Connection refused";
    }
    if (/\b(?:ENOTFOUND|EAI_AGAIN|EAI_NONAME)\b|address\s+not\s+found|getaddrinfo|could\s+not\s+resolve\s+host|no\s+such\s+host/i.test(raw)) {
      return "Address not found";
    }
    if (/\b(?:unauthori[sz]ed|needs[-_\s]?auth|auth(?:entication)?\s+(?:required|failed|expired)|oauth\s+(?:required|failed|expired)|sign[-_\s]?in\s+(?:required|needed)|login\s+required|invalid[_\s]token)\b/i.test(raw)) {
      return "Sign-in needed";
    }
    const httpMatch = HTTP_STATUS_RE.exec(raw);
    if (httpMatch) {
      return httpMatch[1] === "401" ? "Sign-in needed" : `Server answered HTTP ${httpMatch[1]}`;
    }
  }
  if (status === "failed" || raw.length > 0) return "Connection failed";
  return undefined;
}

function staticSdkFailureMessage(kind, timedOut) {
  if (kind === "status") {
    return timedOut ? "MCP server status request timed out" : "MCP server status check failed";
  }
  if (kind === "reconnect") {
    return timedOut ? "MCP server reconnect timed out" : "MCP server reconnect failed";
  }
  return timedOut ? "MCP server toggle timed out" : "MCP server toggle failed";
}

export function validateMcpControlRequest(action, params = {}) {
  const allowedKeys = MCP_ACTION_ALLOWED_KEYS[action];
  if (!allowedKeys) {
    return { ok: false, code: RPC_ERROR.METHOD_NOT_FOUND, reason: "Unsupported MCP control action" };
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
      return { ok: false, code: RPC_ERROR.INVALID_PARAMS, reason: "Unexpected MCP control parameter" };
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
    if (expectedGeneration === null || expectedGeneration <= 0) {
      return { ok: false, code: RPC_ERROR.INVALID_PARAMS, reason: "MCP mutation requires a positive expectedGeneration" };
    }
    if (typeof params.serverName !== "string") {
      return { ok: false, code: RPC_ERROR.INVALID_PARAMS, reason: "MCP control requires a serverName string" };
    }
    const trimmed = params.serverName.trim();
    if (!trimmed || trimmed !== params.serverName || trimmed.length > 128 || CONTROL_CHARS_RE.test(trimmed)) {
      return { ok: false, code: RPC_ERROR.INVALID_PARAMS, reason: "MCP serverName is malformed" };
    }
    serverName = params.serverName;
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

export function inspectRawMcpInventory(
  rawServers,
  { secrets = [], reconnectSupported = false, toggleSupported = false } = {},
) {
  const servers = [];
  const targets = new Map();
  const ambiguousNames = new Set();
  if (!Array.isArray(rawServers)) {
    return { servers, targets, ambiguousNames };
  }

  const rawNameCounts = new Map();
  for (const entry of rawServers) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    if (typeof entry.name === "string") {
      rawNameCounts.set(entry.name, (rawNameCounts.get(entry.name) ?? 0) + 1);
    }
  }
  for (const [name, count] of rawNameCounts.entries()) {
    if (count > 1) ambiguousNames.add(name);
  }

  const emitted = new Set();
  for (const entry of rawServers) {
    if (servers.length >= MAX_MCP_SERVERS) break;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    if (!isExactUnmodifiedServerId(entry.name, secrets)) continue;

    const exactName = entry.name;
    if (emitted.has(exactName)) continue;
    emitted.add(exactName);

    const isUnique = !ambiguousNames.has(exactName);
    const rawStatus = typeof entry.status === "string" && entry.status === entry.status.trim()
      ? entry.status.toLowerCase()
      : "";
    const hasKnownStatus = KNOWN_MCP_STATUSES.has(rawStatus);
    const status = hasKnownStatus ? rawStatus : "unknown";

    const rawTransport = typeof entry.config?.type === "string" && entry.config.type === entry.config.type.trim()
      ? entry.config.type.toLowerCase()
      : typeof entry.type === "string" && entry.type === entry.type.trim()
        ? entry.type.toLowerCase()
        : "";
    const transport = DISPLAY_MCP_TRANSPORTS.has(rawTransport) ? rawTransport : undefined;
    const hasActionableTransport = ACTIONABLE_MCP_TRANSPORTS.has(rawTransport);

    const rawScope = typeof entry.scope === "string" && entry.scope === entry.scope.trim()
      ? entry.scope.toLowerCase()
      : "";
    const scope = DISPLAY_MCP_SCOPES.has(rawScope) ? rawScope : undefined;

    let serverInfo;
    if (entry.serverInfo && typeof entry.serverInfo === "object" && !Array.isArray(entry.serverInfo)) {
      const rawInfoName = typeof entry.serverInfo.name === "string" ? entry.serverInfo.name : "";
      const rawInfoVersion = typeof entry.serverInfo.version === "string" ? entry.serverInfo.version : "";
      if (SAFE_SERVER_INFO_NAME_RE.test(rawInfoName) && redactText(rawInfoName, secrets) === rawInfoName) {
        const safeVersion = SAFE_SERVER_INFO_VERSION_RE.test(rawInfoVersion)
          && redactText(rawInfoVersion, secrets) === rawInfoVersion
          ? rawInfoVersion
          : undefined;
        serverInfo = { name: rawInfoName, ...(safeVersion ? { version: safeVersion } : {}) };
      }
    }

    const toolCount = Array.isArray(entry.tools) ? Math.min(1024, entry.tools.length) : undefined;
    const error = isUnique ? classifyMcpServerError(status, entry.error) : "Ambiguous server entry";

    const canReconnect = Boolean(reconnectSupported)
      && isUnique
      && hasKnownStatus
      && status !== "disabled"
      && hasActionableTransport
      && RECONNECTABLE_MCP_SCOPES.has(rawScope);
    const canToggle = Boolean(toggleSupported)
      && isUnique
      && hasKnownStatus
      && hasActionableTransport
      && TOGGLEABLE_MCP_SCOPES.has(rawScope);

    const view = {
      name: exactName,
      status,
      ...(transport ? { transport } : {}),
      ...(scope ? { scope } : {}),
      ...(serverInfo ? { serverInfo } : {}),
      ...(toolCount !== undefined ? { toolCount } : {}),
      ...(error ? { error } : {}),
      canReconnect,
      canToggle,
    };
    servers.push(view);
    if (isUnique) {
      targets.set(exactName, { exactName, status, canReconnect, canToggle });
    }
  }
  return { servers, targets, ambiguousNames };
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

  const initialHandle = initial.liveHandle;
  const anchor = {
    sessionRef: initial.session,
    sessionId: initial.session.sessionId,
    generation: initialHandle ? initialHandle.generation : initial.generation,
    queryHandle: initialHandle ? initialHandle.queryHandle : null,
  };
  if (anchor.queryHandle && checked.expectedGeneration !== null && checked.expectedGeneration !== anchor.generation) {
    fail(RPC_ERROR.ACCOUNT_MISMATCH, "MCP control targets a stale live handle generation");
  }
  if (!anchor.queryHandle && action !== "status") {
    fail(RPC_ERROR.RUNTIME_UNAVAILABLE, "No live authorized Claude session handle is active");
  }

  const authorityParams = {
    ...params,
    hostTurnOrigin: params.hostControlOrigin ?? params.hostTurnOrigin,
  };
  try {
    await assertAuthority(authorityParams);
  } catch (error) {
    await onAuthorityLoss(anchor);
    throw error;
  }

  const assertAnchorOwned = (stage) => {
    const now = getState();
    if (
      now.closed
      || !now.initialized
      || now.session !== anchor.sessionRef
      || now.session?.sessionId !== anchor.sessionId
    ) {
      fail(RPC_ERROR.ACCOUNT_MISMATCH, `Claude session superseded while ${stage}`);
    }
    if (anchor.queryHandle === null) {
      if (now.liveHandle !== null || now.generation !== anchor.generation) {
        fail(RPC_ERROR.ACCOUNT_MISMATCH, `Claude session handle changed while ${stage}`);
      }
      return;
    }
    if (
      !now.liveHandle
      || now.liveHandle.queryHandle !== anchor.queryHandle
      || now.liveHandle.generation !== anchor.generation
      || now.liveHandle.directLocalOwner !== true
    ) {
      fail(RPC_ERROR.ACCOUNT_MISMATCH, `Claude live handle superseded while ${stage}`);
    }
  };

  assertAnchorOwned("verifying authority");

  if (!anchor.queryHandle) {
    return {
      threadId: anchor.sessionId,
      available: false,
      reason: "Live session handle is not active.",
      servers: [],
      generation: 0,
    };
  }

  const queryHandle = anchor.queryHandle;
  if (typeof queryHandle.mcpServerStatus !== "function") {
    if (action === "status") {
      return {
        threadId: anchor.sessionId,
        available: false,
        reason: "MCP server inspection is unavailable on this runtime.",
        servers: [],
        generation: 0,
      };
    }
    fail(RPC_ERROR.RUNTIME_UNAVAILABLE, "MCP server inspection is unavailable on this runtime");
  }

  const reconnectSupported = typeof queryHandle.reconnectMcpServer === "function";
  const toggleSupported = typeof queryHandle.toggleMcpServer === "function";
  if (action === "reconnect" && !reconnectSupported) {
    fail(RPC_ERROR.METHOD_NOT_FOUND, "MCP server reconnect is not supported by this runtime");
  }
  if (action === "toggle" && !toggleSupported) {
    fail(RPC_ERROR.METHOD_NOT_FOUND, "MCP server toggle is not supported by this runtime");
  }

  const runSdkCall = async (kind, label, fn) => {
    try {
      return await withTimeout(fn(), timeoutMs, label);
    } catch (error) {
      const now = getState();
      if (now.reusableQuery?.queryHandle === anchor.queryHandle && now.reusableQuery.isDead()) {
        onDeadReusable(anchor.queryHandle);
      }
      const timedOut = error instanceof Error && /timed out/i.test(error.message);
      fail(RPC_ERROR.INTERNAL_ERROR, staticSdkFailureMessage(kind, timedOut));
    }
  };

  const rawBefore = await runSdkCall("status", "Query.mcpServerStatus", () => queryHandle.mcpServerStatus());
  assertAnchorOwned("inspecting MCP servers");
  const beforeInventory = inspectRawMcpInventory(rawBefore, {
    secrets: getState().secrets,
    reconnectSupported,
    toggleSupported,
  });

  if (action === "status") {
    return {
      threadId: anchor.sessionId,
      available: true,
      servers: beforeInventory.servers,
      generation: anchor.generation,
    };
  }

  if (beforeInventory.ambiguousNames.has(checked.serverName)) {
    fail(RPC_ERROR.INVALID_PARAMS, "MCP server target is ambiguous on this live session");
  }
  const target = beforeInventory.targets.get(checked.serverName);
  if (!target) {
    fail(RPC_ERROR.INVALID_PARAMS, "MCP server is not registered on this live session");
  }
  if (action === "reconnect" && !target.canReconnect) {
    fail(RPC_ERROR.INVALID_PARAMS, "MCP server cannot be reconnected under current session policy");
  }
  if (action === "toggle" && !target.canToggle) {
    fail(RPC_ERROR.INVALID_PARAMS, "MCP server cannot be toggled under current session policy");
  }

  assertAnchorOwned(`preparing MCP ${action}`);
  if (action === "reconnect") {
    await runSdkCall("reconnect", "Query.reconnectMcpServer", () => queryHandle.reconnectMcpServer(target.exactName));
  } else {
    await runSdkCall("toggle", "Query.toggleMcpServer", () => queryHandle.toggleMcpServer(target.exactName, checked.enabled));
  }
  assertAnchorOwned(`applying MCP ${action}`);

  const rawAfter = await runSdkCall("status", "Query.mcpServerStatus", () => queryHandle.mcpServerStatus());
  assertAnchorOwned(`verifying MCP ${action}`);
  const afterInventory = inspectRawMcpInventory(rawAfter, {
    secrets: getState().secrets,
    reconnectSupported,
    toggleSupported,
  });

  return {
    threadId: anchor.sessionId,
    available: true,
    servers: afterInventory.servers,
    generation: anchor.generation,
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
  setModels,
  signal,
}) {
  signal?.throwIfAborted();
  const wait = (promise, label) => withTimeout(promise, timeoutMs, label, signal);
  if (activeQuery) {
    const info = typeof activeQuery.accountInfo === "function"
      ? await wait(activeQuery.accountInfo(), "Query.accountInfo")
      : null;
    if (typeof activeQuery.supportedCommands === "function") {
      try {
        const cmds = await wait(activeQuery.supportedCommands(), "Query.supportedCommands");
        const normalized = normalizeCommandsList(cmds);
        if (normalized.length > 0) setCommands(normalized);
      } catch {
        // Keep previously cached commands.
      }
    }
    if (typeof activeQuery.supportedModels === "function") {
      try {
        signal?.throwIfAborted();
        setModels(await wait(activeQuery.supportedModels(), "Query.supportedModels"));
      } catch {
        // Keep the models known so far.
      }
    }
    return info;
  }

  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", abort, { once: true });
  let probeQuery;
  try {
    probeQuery = sdk.query({
      prompt: emptyPromptStream(controller.signal),
      options: {
        cwd,
        persistSession: false,
        ...claudeExecutable(executablePath),
        env: scopedEnv,
        abortController: controller,
      },
    });
    if (typeof probeQuery?.initializationResult === "function") {
      const init = await wait(probeQuery.initializationResult(), "Query.initializationResult");
      const normalized = normalizeCommandsList(init?.commands);
      if (normalized.length > 0) setCommands(normalized);
      setModels(init?.models);
    }
    if (typeof probeQuery?.supportedCommands === "function" && !hasCachedCommands()) {
      try {
        const cmds = await wait(probeQuery.supportedCommands(), "Query.supportedCommands");
        const normalized = normalizeCommandsList(cmds);
        if (normalized.length > 0) setCommands(normalized);
      } catch {
        // Non-fatal; commands remain empty.
      }
    }
    if (typeof probeQuery?.accountInfo === "function") {
      signal?.throwIfAborted();
      return await wait(probeQuery.accountInfo(), "Query.accountInfo");
    }
    return null;
  } finally {
    signal?.removeEventListener("abort", abort);
    controller.abort();
    await teardownQueryHandle(null, probeQuery);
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
