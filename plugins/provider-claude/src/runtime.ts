import type {
  ChatMsg,
  JsonValue,
  Operation,
  OperationResult,
  RpcReply,
  RuntimeCommand,
  RuntimeContext,
  RuntimeFailure,
  RuntimePlan,
  RuntimeSettings,
  RuntimeStep,
} from "@codeterm/plugin-sdk";
import { accountAuthEvent } from "./runtimeAuth";
import { modelRefusalMessage } from "./models";
import { buildRuntimeAnswerReply } from "./runtimePrompts";
import { isNativeClaudeAssistantUuid } from "./runtimeStoredHistory";
import {
  applyOnboardingDecision,
  createClaudeOnboardingState,
  onboardingReadyForInference,
  retryDeclinedOnboarding,
} from "./onboardingFlow";
export { runtimeReduce } from "./runtimeReduce";

// Definite pre-write RPC error codes where no inference prompt left the host.
const PREWRITE_RPC_ERROR_CODES = new Set([-32601, -32602, -32010, -32011, -32012, -32013, -32096]);
const ACTIVE_COMPACTIONS = new Set<string>();

function compactionBindingKey(ctx: RuntimeContext, threadId?: string | null): string | null {
  const thread = threadId ?? ctx.threadId;
  return thread ? `${ctx.tabId}\0${ctx.bindingNonce}\0${ctx.epoch}\0${thread}` : null;
}

function clearTabCompactions(tabId: string): void {
  const prefix = `${tabId}\0`;
  for (const key of ACTIVE_COMPACTIONS) {
    if (key.startsWith(prefix)) ACTIVE_COMPACTIONS.delete(key);
  }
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
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function fail(code: RuntimeFailure["code"], message: string): never {
  throw { code, message } satisfies RuntimeFailure;
}

function rpcRequest(
  method: string,
  params: unknown,
  state: unknown = { stage: method },
  target?: { threadId: string; turnId?: string },
): RuntimePlan {
  return {
    action: {
      kind: "request",
      call: {
        method,
        params: toJson(params),
        ...(target ? { target } : {}),
      },
    },
    state: toJson(state),
  };
}

function refused(
  message: string,
  code: RuntimeFailure["code"] = "provider_refused",
  beforeAcceptance = false,
): RuntimeStep {
  return { kind: "refused", reason: { code, message }, beforeAcceptance };
}

export function normalizeCommands(raw: unknown): RuntimeCommand[] | undefined {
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

const MCP_FORBIDDEN_KEYS = new Set([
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

const MCP_KNOWN_STATUSES = new Set([
  "connected",
  "failed",
  "needs-auth",
  "pending",
  "disabled",
]);

const MCP_ACTIONABLE_TRANSPORTS = new Set([
  "stdio",
  "sse",
  "http",
  "claudeai-proxy",
]);

const MCP_DISPLAY_TRANSPORTS = new Set([
  ...MCP_ACTIONABLE_TRANSPORTS,
  "sdk",
]);

const MCP_RECONNECTABLE_SCOPES = new Set([
  "project",
  "user",
  "local",
  "dynamic",
  "plugin",
  "claudeai",
]);

const MCP_TOGGLEABLE_SCOPES = new Set([
  "project",
  "user",
  "local",
  "dynamic",
]);

const MCP_DISPLAY_SCOPES = new Set([
  ...MCP_RECONNECTABLE_SCOPES,
  "managed",
]);

const MCP_STATIC_ERRORS = new Set([
  "Authentication required",
  "Sign-in needed",
  "Program not found",
  "Stopped right after start",
  "No answer in time",
  "Connection refused",
  "Address not found",
  "Connection failed",
  "Ambiguous server entry",
]);
const MCP_NUMBERED_ERROR_RE = /^(?:Stopped right after start \(exit code -?\d{1,4}\)|Server answered HTTP [45]\d{2})$/;

function sanitizeMcpError(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  return MCP_STATIC_ERRORS.has(raw) || MCP_NUMBERED_ERROR_RE.test(raw) ? raw : undefined;
}

const MCP_STATIC_REASONS = new Set([
  "Live session handle is not active.",
  "MCP server inspection is unavailable on this runtime.",
]);

const MCP_INFO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const MCP_INFO_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,31}$/;
const MCP_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

function sanitizeMcpServerList(raw: unknown): JsonValue[] | null {
  if (!Array.isArray(raw) || raw.length > 64) return null;
  const out: JsonValue[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const obj = entry as Record<string, unknown>;
    if (typeof obj.name !== "string") return null;
    const name = obj.name;
    if (!name || name.trim() !== name || name.length > 128 || MCP_CONTROL_CHARS_RE.test(name) || seen.has(name)) {
      return null;
    }
    seen.add(name);
    const rawStatus = typeof obj.status === "string" ? obj.status : "";
    const hasKnownStatus = MCP_KNOWN_STATUSES.has(rawStatus);
    const status = hasKnownStatus ? rawStatus : rawStatus === "unknown" ? "unknown" : null;
    if (!status) return null;
    const rawTransport = typeof obj.transport === "string" ? obj.transport : undefined;
    if (rawTransport !== undefined && !MCP_DISPLAY_TRANSPORTS.has(rawTransport)) return null;
    const rawScope = typeof obj.scope === "string" ? obj.scope : undefined;
    if (rawScope !== undefined && !MCP_DISPLAY_SCOPES.has(rawScope)) return null;
    let serverInfo: JsonValue | undefined;
    if (obj.serverInfo !== undefined) {
      if (!obj.serverInfo || typeof obj.serverInfo !== "object" || Array.isArray(obj.serverInfo)) return null;
      const infoObj = obj.serverInfo as Record<string, unknown>;
      if (typeof infoObj.name !== "string" || !MCP_INFO_NAME_RE.test(infoObj.name)) return null;
      let version: string | undefined;
      if (infoObj.version !== undefined) {
        if (typeof infoObj.version !== "string" || !MCP_INFO_VERSION_RE.test(infoObj.version)) return null;
        version = infoObj.version;
      }
      serverInfo = { name: infoObj.name, ...(version ? { version } : {}) };
    }
    const toolCount = typeof obj.toolCount === "number" && Number.isSafeInteger(obj.toolCount) && obj.toolCount >= 0
      ? Math.min(1024, obj.toolCount)
      : undefined;
    const rawError = sanitizeMcpError(obj.error);
    const actionableTransport = rawTransport !== undefined && MCP_ACTIONABLE_TRANSPORTS.has(rawTransport);
    const canReconnect = obj.canReconnect === true
      && hasKnownStatus
      && status !== "disabled"
      && actionableTransport
      && rawScope !== undefined
      && MCP_RECONNECTABLE_SCOPES.has(rawScope);
    const canToggle = obj.canToggle === true
      && hasKnownStatus
      && actionableTransport
      && rawScope !== undefined
      && MCP_TOGGLEABLE_SCOPES.has(rawScope);
    out.push({
      name,
      status,
      ...(rawTransport ? { transport: rawTransport === "claudeai-proxy" ? "provider-proxy" : rawTransport } : {}),
      ...(rawScope ? { scope: rawScope === "claudeai" ? "provider" : rawScope } : {}),
      ...(serverInfo ? { serverInfo } : {}),
      ...(toolCount !== undefined ? { toolCount } : {}),
      ...(rawError ? { error: rawError } : {}),
      canReconnect,
      canToggle,
    });
  }
  return out;
}

function planMcpControl(ctx: RuntimeContext, op: Extract<Operation, { kind: "control" }>): RuntimePlan {
  const threadId = op.threadId ?? ctx.threadId;
  if (!threadId) {
    fail("binding_mismatch", "MCP control requires a bound Claude SDK session");
  }
  if (!op.value || typeof op.value !== "object" || Array.isArray(op.value)) {
    fail("invalid_schema", "MCP control requires an object payload");
  }
  const next = asObject(op.value);
  for (const key of Object.keys(next)) {
    if (MCP_FORBIDDEN_KEYS.has(key)) {
      fail("invalid_schema", "Caller-supplied MCP server configuration or executable is forbidden");
    }
    if (!["action", "serverName", "enabled", "expectedGeneration"].includes(key)) {
      fail("invalid_schema", "Unexpected MCP control field");
    }
  }
  const action = asText(next.action);
  const expectedGeneration = next.expectedGeneration;
  if (expectedGeneration !== undefined && expectedGeneration !== null) {
    if (typeof expectedGeneration !== "number" || !Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) {
      fail("invalid_schema", "MCP expectedGeneration must be a non-negative integer");
    }
  }
  const genParam = typeof expectedGeneration === "number" ? { expectedGeneration } : {};
  if (action === "status") {
    if (next.serverName !== undefined || next.enabled !== undefined) {
      fail("invalid_schema", "MCP status does not accept mutation fields");
    }
    return rpcRequest("session/mcpStatus", { threadId, ...genParam }, { stage: "session/mcp", action, threadId });
  }
  if (action === "reconnect" || action === "toggle") {
    if (typeof expectedGeneration !== "number" || !Number.isSafeInteger(expectedGeneration) || expectedGeneration <= 0) {
      fail("invalid_schema", "MCP mutation requires a positive expectedGeneration");
    }
    const rawName = next.serverName;
    if (typeof rawName !== "string") {
      fail("invalid_schema", "MCP control requires a serverName string");
    }
    const serverName = rawName.trim();
    if (!serverName || serverName !== rawName || serverName.length > 128 || MCP_CONTROL_CHARS_RE.test(serverName)) {
      fail("invalid_schema", "MCP serverName is malformed");
    }
    if (action === "reconnect") {
      if (next.enabled !== undefined) {
        fail("invalid_schema", "MCP reconnect does not accept enabled");
      }
      return rpcRequest(
        "session/mcpReconnect",
        { threadId, serverName, expectedGeneration },
        { stage: "session/mcp", action, threadId, serverName },
      );
    }
    if (typeof next.enabled !== "boolean") {
      fail("invalid_schema", "MCP toggle requires a boolean enabled flag");
    }
    return rpcRequest(
      "session/mcpToggle",
      { threadId, serverName, enabled: next.enabled, expectedGeneration },
      { stage: "session/mcp", action, threadId, serverName, enabled: next.enabled },
    );
  }
  fail("invalid_schema", "Unsupported MCP control action");
}

const TASK_ID_RE = /^[A-Za-z0-9_-]{1,256}$/;
const RUN_TOKEN_RE = /^[A-Za-z0-9_-]{8,160}$/;
const VALID_STOP_TASK_STATUSES = new Set(["pending", "stopped", "completed", "failed"]);

function planBackgroundTaskControl(
  ctx: RuntimeContext,
  op: Extract<Operation, { kind: "control" }>,
  method: "session/stopTask" | "session/taskOutput",
): RuntimePlan {
  const threadId = op.threadId ?? ctx.threadId;
  if (!threadId) {
    fail("binding_mismatch", "Background task control requires a bound Claude SDK session");
  }
  if (!op.value || typeof op.value !== "object" || Array.isArray(op.value)) {
    fail("invalid_schema", "Background task control requires an object payload");
  }
  const next = asObject(op.value);
  for (const key of Object.keys(next)) {
    if (!["taskId", "runToken", "expectedGeneration"].includes(key)) {
      fail("invalid_schema", "Unexpected background task control field");
    }
  }
  const taskId = asText(next.taskId);
  if (!taskId || !TASK_ID_RE.test(taskId)) {
    fail("invalid_schema", "Background task control requires a valid native taskId");
  }
  const runToken = asText(next.runToken);
  if (!runToken || !RUN_TOKEN_RE.test(runToken)) {
    fail("invalid_schema", "Background task control requires an exact runToken");
  }
  const expectedGeneration = next.expectedGeneration;
  if (typeof expectedGeneration !== "number" || !Number.isSafeInteger(expectedGeneration) || expectedGeneration <= 0) {
    fail("invalid_schema", "Background task control requires a positive expectedGeneration");
  }
  return rpcRequest(
    method,
    { threadId, taskId, runToken, expectedGeneration },
    { stage: method, threadId, taskId, runToken, expectedGeneration },
  );
}

function ownsOrDescends(ctx: RuntimeContext, threadId: string): boolean {
  if (ctx.threadId === threadId) return true;
  return ctx.threadParents.some((parent) => parent.threadId === threadId);
}

function validateBinding(ctx: RuntimeContext, op: Operation): void {
  if (op.kind === "readHistory") {
    if (!ctx.threadId || !ownsOrDescends(ctx, op.threadId)) {
      fail("binding_mismatch", "History thread does not belong to this Claude SDK session");
    }
    return;
  }
  if ("threadId" in op && op.threadId && ctx.threadId && op.threadId !== ctx.threadId) {
    fail("binding_mismatch", "Thread differs from the bound Claude SDK session");
  }
  if ("activeTurnId" in op && op.activeTurnId && op.activeTurnId !== ctx.activeTurnId) {
    fail("binding_mismatch", "Active turn differs from the bound Claude SDK turn");
  }
}

/** The mode an approved plan returns to, saved by the app while the tab plans. */
function planReturn(settings: RuntimeSettings): { planReturnMode?: string } {
  const mode = asText(asObject(settings).planReturnMode);
  return mode ? { planReturnMode: mode } : {};
}

export function runtimePlan(ctx: RuntimeContext, op: Operation): RuntimePlan {
  validateBinding(ctx, op);
  switch (op.kind) {
    case "initialize":
      return rpcRequest("initialize", {
        cwd: ctx.cwd,
        clientInfo: { name: "domios", version: ctx.hostVersion },
      });
    case "openThread":
      return rpcRequest("session/start", {
        ...planReturn(op.settings),
        cwd: ctx.cwd,
        model: op.settings.model,
        effort: op.settings.effort,
        mode: op.settings.mode ?? "approval-required",
        systemPrompt: op.instructions,
      });
    case "resumeThread":
      return rpcRequest("session/resume", {
        ...planReturn(op.settings),
        threadId: op.threadId,
        cwd: ctx.cwd,
        model: op.settings.model,
        effort: op.settings.effort,
        mode: op.settings.mode ?? "approval-required",
        systemPrompt: op.instructions,
      });
    case "forkThread": {
      if (ctx.threadId || ctx.activeTurnId) {
        fail("binding_mismatch", "Fork requires an unbound child runtime");
      }
      const rawTurnId = asText(op.turnId);
      const isWholeSession = !rawTurnId || rawTurnId === "latest";
      if (!isWholeSession && !isNativeClaudeAssistantUuid(rawTurnId)) {
        fail("invalid_schema", "Claude message branch requires a verified native assistant UUID cursor");
      }
      return rpcRequest("session/fork", {
        sessionId: op.sourceThreadId,
        sourceThreadId: op.sourceThreadId,
        turnId: rawTurnId ?? "",
        ...(isWholeSession ? {} : { upToMessageId: rawTurnId }),
        cwd: ctx.cwd,
      });
    }
    case "readHistory":
      if (!ctx.threadId) {
        fail("binding_mismatch", "History requires a bound Claude SDK session");
      }
      return rpcRequest(
        "session/history",
        {
          threadId: op.threadId,
          cursor: op.cursor ?? null,
        },
        { stage: "readHistory", threadId: op.threadId },
        { threadId: op.threadId },
      );
    case "submitTurn": {
      if (op.activeTurnId) {
        return rpcRequest(
          "turn/steer",
          {
            threadId: op.threadId,
            turnId: op.activeTurnId,
            sendId: op.sendId,
            prompt: op.input.text,
            attachments: op.input.attachments,
          },
          { stage: "turn/steer" },
          { threadId: op.threadId, turnId: op.activeTurnId },
        );
      }
      const turnId = `${op.threadId}:turn:${op.sendId}`;
      return rpcRequest(
        "turn/start",
        {
          threadId: op.threadId,
          turnId,
          sendId: op.sendId,
          prompt: op.input.text,
          attachments: op.input.attachments,
          model: op.settings.model,
          effort: op.settings.effort,
          mode: op.settings.mode ?? "approval-required",
        },
        { stage: "turn/start", turnId },
        { threadId: op.threadId, turnId },
      );
    }
    case "interrupt": {
      const turnId = op.activeTurnId ?? ctx.activeTurnId;
      const isActive = turnId
        ? ctx.activeTurns.some((t) => t.threadId === op.threadId && t.turnId === turnId)
        : false;
      const compactKey = compactionBindingKey(ctx, op.threadId);
      const isCompacting = !turnId && !ctx.activeTurnId && compactKey !== null && ACTIVE_COMPACTIONS.has(compactKey);
      const beforeFirst = !turnId
        && !ctx.activeTurnId
        && ctx.claimedSends.some((c) => c.threadId === op.threadId);
      if (!isActive && !beforeFirst && !isCompacting) {
        fail("provider_refused", "Interrupt requires an active Claude turn or pending first send");
      }
      return rpcRequest(
        "turn/interrupt",
        {
          threadId: op.threadId,
          ...(turnId ? { turnId } : {}),
        },
        { stage: "turn/interrupt" },
        { threadId: op.threadId, ...(turnId ? { turnId } : {}) },
      );
    }
    case "answer": {
      const pending = ctx.pendingRequest;
      if (!pending || pending.requestId !== op.requestId) {
        fail("binding_mismatch", "Answer has no exact pending request");
      }
      const value = buildRuntimeAnswerReply(pending.method, pending.params, op.answer);
      return {
        action: {
          kind: "reply",
          requestId: op.requestId,
          result: { kind: "success", value },
        },
        state: { stage: "answer", method: pending.method },
      };
    }
    case "answerQuestion":
      fail("unsupported", "Claude SDK answers AskUserQuestion in the same turn via structured prompt replies");
    case "control": {
      if (op.action === "auth") {
        return rpcRequest("account/read", op.value && typeof op.value === "object" ? op.value as Record<string, unknown> : {}, { stage: "auth" });
      }
      if (op.action === "compact") {
        const typed = Boolean(op.value && typeof op.value === "object" && (op.value as Record<string, unknown>).typed === true);
        const threadId = op.threadId ?? ctx.threadId;
        const compactKey = compactionBindingKey(ctx, threadId);
        if (compactKey) {
          clearTabCompactions(ctx.tabId);
          ACTIVE_COMPACTIONS.add(compactKey);
        }
        return rpcRequest(
          "session/compact",
          { threadId, ...(typed ? { typed: true } : {}) },
          { stage: "compact", ...(compactKey ? { compactKey } : {}) },
        );
      }
      if (op.action === "commands") {
        return rpcRequest("commands/list", {}, { stage: "commands" });
      }
      if (op.action === "model") {
        if (typeof op.value !== "string" || !op.value.trim()) {
          fail("invalid_schema", "Model control requires a non-empty model id");
        }
        return rpcRequest(
          "session/setModel",
          {
            threadId: op.threadId ?? ctx.threadId,
            model: op.value.trim(),
          },
          { stage: "session/setModel", model: op.value.trim() },
        );
      }
      if (op.action === "mcp") {
        return planMcpControl(ctx, op);
      }
      if (op.action === "stopTask") {
        return planBackgroundTaskControl(ctx, op, "session/stopTask");
      }
      if (op.action === "taskOutput") {
        return planBackgroundTaskControl(ctx, op, "session/taskOutput");
      }
      if (op.action === "settings") {
        const next = asObject(op.value);
        for (const key of Object.keys(next)) {
          if (MCP_FORBIDDEN_KEYS.has(key)) {
            fail("invalid_schema", "Caller-supplied MCP server configuration or executable is forbidden");
          }
        }
        const payload: Record<string, unknown> = { threadId: op.threadId ?? ctx.threadId };
        if (next.model !== undefined) {
          if (typeof next.model !== "string" || !next.model.trim()) {
            fail("invalid_schema", "Settings model must be a non-empty string");
          }
          payload.model = next.model.trim();
        }
        if (next.effort !== undefined) {
          if (next.effort !== null && typeof next.effort !== "string") {
            fail("invalid_schema", "Settings effort must be a string or null");
          }
          payload.effort = next.effort;
        }
        if (next.mode !== undefined) {
          if (typeof next.mode !== "string" || !next.mode.trim()) {
            fail("invalid_schema", "Settings mode must be a non-empty string");
          }
          payload.mode = next.mode.trim();
        }
        return rpcRequest("session/setSettings", payload, { stage: "session/setSettings" });
      }
      if (op.action === "close") {
        return rpcRequest("session/close", {}, { stage: "close" });
      }
      fail("unsupported", `Unsupported Claude SDK control: ${op.action}`);
    }
    case "backgroundProcesses":
      fail("unsupported", "Background process control is not supported by Claude SDK host");
  }
}

export function runtimeResponse(
  ctx: RuntimeContext,
  op: Operation,
  rawState: JsonValue,
  reply: RpcReply,
): RuntimeStep {
  validateBinding(ctx, op);
  const state = asObject(rawState);
  if (state.stage === "compact") {
    const compactKey = asText(state.compactKey) ?? compactionBindingKey(ctx, "threadId" in op ? op.threadId : undefined);
    if (compactKey) ACTIVE_COMPACTIONS.delete(compactKey);
  }

  if (reply.kind === "error") {
    if (op.kind === "resumeThread" && reply.error.code === -32004
      && asObject(reply.error.data).threadId === op.threadId) {
      return refused(reply.error.message, "thread_not_found", false);
    }
    if (op.kind === "control" && op.action === "mcp") {
      if (reply.error.code === -32012) {
        return refused("Live session handle changed or mismatched", "binding_mismatch", false);
      }
      if (reply.error.code === -32011) {
        return refused("Account access is blocked pending verified authority", "authentication_required", false);
      }
      if (reply.error.code === -32010) {
        return refused("Live session handle is unavailable", "provider_refused", false);
      }
      if (reply.error.code === -32601) {
        return refused("MCP server action is unsupported by this runtime", "provider_refused", false);
      }
      if (reply.error.code === -32602) {
        return refused("MCP control request was refused by session policy", "provider_refused", false);
      }
      return refused("MCP control failed", "provider_refused", false);
    }
    if (op.kind === "control" && (op.action === "stopTask" || op.action === "taskOutput")) {
      if (reply.error.code === -32011) {
        const errorData = asObject(reply.error.data);
        const code: RuntimeFailure["code"] = errorData.cliAuth === "signed_out"
          ? "authentication_required"
          : "provider_refused";
        return refused("Account access is blocked pending verified billing or entitlement authority", code, false);
      }
      if (reply.error.code === -32012) {
        return refused("Live session handle or task run changed or mismatched", "binding_mismatch", false);
      }
      if (reply.error.code === -32010) {
        return refused("Live session handle is unavailable", "provider_refused", false);
      }
      if (reply.error.code === -32601) {
        return refused("Background task action is unsupported by this runtime", "provider_refused", false);
      }
      if (reply.error.code === -32602) {
        return refused(reply.error.message || "Background task request was refused", "provider_refused", false);
      }
      return refused(reply.error.message || "Background task request failed", "provider_refused", false);
    }
    const errorData = asObject(reply.error.data);
    const isEntitlementBlocked = reply.error.code === -32011;
    const code: RuntimeFailure["code"] = reply.error.code === -32012
      ? "binding_mismatch"
      : isEntitlementBlocked && (op.kind === "submitTurn" || errorData.cliAuth === "signed_out")
        ? "authentication_required"
        : "provider_refused";
    const beforeAcceptance = op.kind === "submitTurn" && PREWRITE_RPC_ERROR_CODES.has(reply.error.code);
    const rawMessage = isEntitlementBlocked
      ? "Account access is blocked pending verified billing or entitlement authority"
      : reply.error.message;
    const model = "settings" in op ? op.settings.model
      : op.kind === "control" && op.action === "model" ? asText(op.value)
      : op.kind === "control" && op.action === "settings" ? asText(asObject(op.value).model)
      : undefined;
    const message = code === "provider_refused" && !isEntitlementBlocked && model
      ? modelRefusalMessage(rawMessage, model, reply.error.data)
      : rawMessage;
    return refused(message, code, beforeAcceptance);
  }

  const value = asObject(reply.value);
  switch (op.kind) {
    case "initialize": {
      clearTabCompactions(ctx.tabId);
      const caps = asObject(value.sessionCapabilities);
      return {
        kind: "complete",
        result: {
          kind: "initialized",
          ...(asText(value.binaryVersion) ? { binaryVersion: asText(value.binaryVersion) } : {}),
          ...(asText(value.agentName) ? { agentName: asText(value.agentName) } : {}),
          midTurnInput: value.midTurnInput === true,
          ...(value.midTurnInput === true ? { midTurnReply: "queued" as const } : {}),
          sessionCapabilities: {
            compact: caps.compact === true,
            ...(asText(caps.compactCommand) ? { compactCommand: asText(caps.compactCommand) } : {}),
            fork: caps.fork === true,
            ...(caps.assistantCursorFork === true ? { assistantCursorFork: true } : {}),
            list: caps.list === true,
            close: caps.close === true,
          } as unknown as NonNullable<Extract<OperationResult, { kind: "initialized" }>["sessionCapabilities"]>,
        },
        events: [accountAuthEvent(value.account)],
      };
    }
    case "openThread":
    case "resumeThread": {
      const threadId = asText(value.threadId);
      if (!threadId) return refused("Claude SDK session identity unverified");
      if (op.kind === "resumeThread" && threadId !== op.threadId) {
        return refused("Resumed Claude SDK session identity mismatch", "binding_mismatch");
      }
      const commands = normalizeCommands(value.commands);
      const models = Array.isArray(value.models) ? value.models as RuntimeSettings["models"] : undefined;
      const effectiveSettings: RuntimeSettings = {
        ...op.settings,
        ...(asText(value.model) ? { model: asText(value.model) } : {}),
        ...(asText(value.effort) ? { effort: asText(value.effort) } : {}),
        ...(asText(value.mode) ? { mode: asText(value.mode) } : {}),
        ...(commands ? { commands } : {}),
        ...(models ? { models } : {}),
      };
      return {
        kind: "complete",
        result: { kind: "threadLoaded", threadId, settings: effectiveSettings },
        ...(value.account ? { events: [accountAuthEvent(value.account)] } : {}),
      };
    }
    case "forkThread": {
      const threadId = asText(value.threadId);
      const sourceThreadId = asText(value.sourceThreadId);
      const expectedTurnId = asText(op.turnId);
      const isCursorFork = Boolean(expectedTurnId && expectedTurnId !== "latest");
      const responseTurnId = asText(value.turnId);
      if (!threadId || threadId === op.sourceThreadId) {
        return refused("Forked Claude SDK session identity unverified");
      }
      if (isCursorFork && !sourceThreadId) {
        return refused("Forked Claude SDK source session missing", "binding_mismatch");
      }
      if (sourceThreadId && sourceThreadId !== op.sourceThreadId) {
        return refused("Forked Claude SDK source session mismatch", "binding_mismatch");
      }
      if (isCursorFork && responseTurnId !== expectedTurnId) {
        return refused("Forked Claude SDK assistant cursor mismatch", "binding_mismatch");
      }
      return {
        kind: "complete",
        result: {
          kind: "threadForked",
          sourceThreadId: op.sourceThreadId,
          threadId,
          turnId: op.turnId,
        },
      };
    }
    case "readHistory": {
      const responseThreadId = asText(value.threadId);
      if (responseThreadId !== op.threadId || !Array.isArray(value.items)) {
        return refused("Claude SDK session history payload unverified", "binding_mismatch");
      }
      const items = value.items.filter(
        (row): row is ChatMsg => Boolean(row && typeof row === "object" && typeof (row as ChatMsg).id === "string"),
      );
      const nextCursor = asText(value.nextCursor);
      return {
        kind: "complete",
        result: {
          kind: "historyPage",
          threadId: op.threadId,
          items,
          openItems: [],
          ...(nextCursor ? { nextCursor } : {}),
          order: "desc",
        },
      };
    }
    case "submitTurn": {
      if (state.stage === "turn/steer") {
        if (value.queued !== true || value.threadId !== op.threadId || value.sendId !== op.sendId) {
          return refused("Claude did not confirm it queued this message", "protocol_error", false);
        }
        // No turn id: the CLI only queued it, and user/delivered proves when the model read it.
        return { kind: "complete", result: { kind: "turnAccepted", threadId: op.threadId, sendId: op.sendId } };
      }
      const turnId = asText(value.turnId) ?? asText(state.turnId);
      const status = asText(value.status);
      const ended = status === "completed" || status === "interrupted" || status === "failed";
      return {
        kind: "complete",
        result: {
          kind: "turnAccepted",
          threadId: op.threadId,
          sendId: op.sendId,
          ...(turnId ? { turnId } : {}),
        },
        // The SDK host answers a prompt only after its turn; the host drops an end it already has.
        ...(turnId && ended ? {
          events: [{
            kind: "turnState" as const,
            threadId: op.threadId,
            turnId,
            state: "idle" as const,
            ...(status === "completed" ? {} : { detail: status }),
          }],
        } : {}),
      };
    }
    case "interrupt":
    case "answer":
    case "answerQuestion":
      return { kind: "complete", result: { kind: "done" } };
    case "control": {
      if (state.stage === "auth") {
        return {
          kind: "complete",
          result: { kind: "done" },
          events: [accountAuthEvent(value)],
        };
      }
      if (state.stage === "session/setModel") {
        const model = asText(value.model);
        const threadId = op.threadId ?? ctx.threadId;
        return {
          kind: "complete",
          result: { kind: "done" },
          ...(threadId && model
            ? { events: [{ kind: "controlsConfirmed", threadId, settings: { model } }] }
            : {}),
        };
      }
      if (state.stage === "session/setSettings") {
        const threadId = op.threadId ?? ctx.threadId;
        const commands = normalizeCommands(value.commands);
        const confirmed: RuntimeSettings = {
          ...(asText(value.model) ? { model: asText(value.model) } : {}),
          ...(asText(value.effort) ? { effort: asText(value.effort) } : {}),
          ...(asText(value.mode) ? { mode: asText(value.mode) } : {}),
          ...(commands ? { commands } : {}),
        };
        return {
          kind: "complete",
          result: { kind: "done" },
          ...(threadId && Object.keys(confirmed).length > 0
            ? { events: [{ kind: "controlsConfirmed", threadId, settings: confirmed }] }
            : {}),
        };
      }
      if (state.stage === "session/mcp") {
        const expectedThreadId = asText(state.threadId) ?? op.threadId ?? ctx.threadId;
        const responseThreadId = asText(value.threadId);
        if (!expectedThreadId || responseThreadId !== expectedThreadId) {
          return refused("Claude SDK MCP status thread mismatch", "binding_mismatch");
        }
        if (typeof value.available !== "boolean") {
          return refused("Claude SDK MCP status availability unverified", "invalid_schema");
        }
        if (typeof value.generation !== "number" || !Number.isSafeInteger(value.generation) || value.generation < 0) {
          return refused("Claude SDK MCP status generation unverified", "invalid_schema");
        }
        if (value.available && value.generation <= 0) {
          return refused("Claude SDK MCP available status requires positive generation", "invalid_schema");
        }
        if (!value.available && value.generation !== 0) {
          return refused("Claude SDK MCP unavailable status requires zero generation", "invalid_schema");
        }
        const servers = sanitizeMcpServerList(value.servers);
        if (!servers || (!value.available && servers.length > 0)) {
          return refused("Claude SDK MCP server inventory payload unverified", "invalid_schema");
        }
        const reason = typeof value.reason === "string" && MCP_STATIC_REASONS.has(value.reason)
          ? value.reason
          : !value.available
            ? "Live session handle is not active."
            : undefined;
        return {
          kind: "complete",
          result: {
            kind: "mcpServers",
            threadId: expectedThreadId,
            available: value.available,
            ...(reason ? { reason } : {}),
            servers,
            generation: value.generation,
          } as unknown as OperationResult,
        };
      }
      if (state.stage === "session/stopTask" || state.stage === "session/taskOutput") {
        const expectedThreadId = asText(state.threadId) ?? op.threadId ?? ctx.threadId;
        const responseThreadId = asText(value.threadId);
        const expectedTaskId = asText(state.taskId);
        const responseTaskId = asText(value.taskId);
        const expectedRunToken = asText(state.runToken);
        const responseRunToken = asText(value.runToken);
        const expectedGeneration = typeof state.expectedGeneration === "number" ? state.expectedGeneration : 0;
        const responseGeneration = typeof value.generation === "number" && Number.isSafeInteger(value.generation)
          ? value.generation
          : 0;
        if (
          !expectedThreadId || responseThreadId !== expectedThreadId
          || !expectedTaskId || responseTaskId !== expectedTaskId
          || !expectedRunToken || responseRunToken !== expectedRunToken
          || expectedGeneration <= 0 || responseGeneration !== expectedGeneration
        ) {
          return refused("Claude SDK background task reply identity mismatch", "binding_mismatch");
        }
        if (state.stage === "session/stopTask") {
          const status = asText(value.status);
          if (!status || !VALID_STOP_TASK_STATUSES.has(status)) {
            return refused("Claude SDK stopTask reply status unverified", "invalid_schema");
          }
        } else {
          if (typeof value.output !== "string") {
            return refused("Claude SDK taskOutput reply lacked output payload", "invalid_schema");
          }
          if (typeof value.outputSeq !== "number" || !Number.isSafeInteger(value.outputSeq) || value.outputSeq <= 0) {
            return refused("Claude SDK taskOutput reply lacked valid outputSeq", "invalid_schema");
          }
        }
        return { kind: "complete", result: { kind: "done" } };
      }
      if (state.stage === "commands") {
        const threadId = op.threadId ?? ctx.threadId;
        const commands = normalizeCommands(value.commands);
        return {
          kind: "complete",
          result: { kind: "done" },
          ...(threadId && commands
            ? { events: [{ kind: "controlsConfirmed", threadId, settings: { commands } }] }
            : {}),
        };
      }
      return { kind: "complete", result: { kind: "done" } };
    }
    case "backgroundProcesses":
      return refused("Unsupported operation");
  }
}

export {
  claudeStoredHistoryAvailable,
  runtimeStoredHistory,
  runtimeStoredRecords,
} from "./runtimeStoredHistory";

export {
  applyOnboardingDecision,
  createClaudeOnboardingState,
  onboardingReadyForInference,
  retryDeclinedOnboarding,
};
