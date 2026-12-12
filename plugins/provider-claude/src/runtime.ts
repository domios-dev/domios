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
import { buildRuntimeAnswerReply } from "./runtimePrompts";
import {
  applyOnboardingDecision,
  createClaudeOnboardingState,
  onboardingReadyForInference,
  retryDeclinedOnboarding,
} from "./onboardingFlow";
export { runtimeReduce } from "./runtimeReduce";

// Definite pre-write RPC error codes where no inference prompt left the host.
const PREWRITE_RPC_ERROR_CODES = new Set([-32601, -32602, -32010, -32011, -32012, -32013, -32096]);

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

const MCP_ALLOWED_STATUSES = new Set([
  "connected",
  "failed",
  "needs-auth",
  "pending",
  "disabled",
  "unknown",
]);

const MCP_ALLOWED_TRANSPORTS = new Set([
  "stdio",
  "sse",
  "http",
  "sdk",
  "claudeai-proxy",
]);

const MCP_SCOPE_RE = /^[A-Za-z0-9._-]{1,32}$/;
const MCP_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

function sanitizeMcpServerList(raw: unknown): JsonValue[] | null {
  if (!Array.isArray(raw)) return null;
  const out: JsonValue[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (out.length >= 64) break;
    const obj = asObject(entry);
    const name = asText(obj.name);
    if (!name || name.length > 128 || MCP_CONTROL_CHARS_RE.test(name) || seen.has(name)) continue;
    seen.add(name);
    const rawStatus = asText(obj.status)?.toLowerCase() ?? "";
    const status = MCP_ALLOWED_STATUSES.has(rawStatus) ? rawStatus : "unknown";
    const rawTransport = asText(obj.transport)?.toLowerCase() ?? "";
    const transport = MCP_ALLOWED_TRANSPORTS.has(rawTransport) ? rawTransport : undefined;
    const rawScope = asText(obj.scope) ?? "";
    const scope = MCP_SCOPE_RE.test(rawScope) ? rawScope : undefined;
    const infoObj = asObject(obj.serverInfo);
    const infoName = asText(infoObj.name)?.replace(/[\x00-\x1f\x7f]+/g, "").trim().slice(0, 128);
    const infoVersion = asText(infoObj.version)?.replace(/[\x00-\x1f\x7f]+/g, "").trim().slice(0, 64);
    const serverInfo = infoName ? { name: infoName, ...(infoVersion ? { version: infoVersion } : {}) } : undefined;
    const toolCount = typeof obj.toolCount === "number" && Number.isSafeInteger(obj.toolCount) && obj.toolCount >= 0
      ? Math.min(1024, obj.toolCount)
      : undefined;
    const rawError = asText(obj.error)?.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 200);
    out.push({
      name,
      status,
      ...(transport ? { transport } : {}),
      ...(scope ? { scope } : {}),
      ...(serverInfo ? { serverInfo } : {}),
      ...(toolCount !== undefined ? { toolCount } : {}),
      ...(rawError ? { error: rawError } : {}),
      canReconnect: obj.canReconnect === true,
      canToggle: obj.canToggle === true,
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
      fail("invalid_schema", `Unexpected MCP control field '${key}'`);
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
        { threadId, serverName, ...genParam },
        { stage: "session/mcp", action, threadId, serverName },
      );
    }
    if (typeof next.enabled !== "boolean") {
      fail("invalid_schema", "MCP toggle requires a boolean enabled flag");
    }
    return rpcRequest(
      "session/mcpToggle",
      { threadId, serverName, enabled: next.enabled, ...genParam },
      { stage: "session/mcp", action, threadId, serverName, enabled: next.enabled },
    );
  }
  fail("invalid_schema", "Unsupported MCP control action");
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
        cwd: ctx.cwd,
        model: op.settings.model,
        effort: op.settings.effort,
        mode: op.settings.mode ?? "approval-required",
        systemPrompt: op.instructions,
      });
    case "resumeThread":
      return rpcRequest("session/resume", {
        threadId: op.threadId,
        cwd: ctx.cwd,
        model: op.settings.model,
        effort: op.settings.effort,
        mode: op.settings.mode ?? "approval-required",
        systemPrompt: op.instructions,
      });
    case "forkThread":
      if (ctx.threadId || ctx.activeTurnId) {
        fail("binding_mismatch", "Fork requires an unbound child runtime");
      }
      return rpcRequest("session/fork", {
        sessionId: op.sourceThreadId,
        sourceThreadId: op.sourceThreadId,
        turnId: op.turnId,
        cwd: ctx.cwd,
      });
    case "readHistory":
      if (!ctx.threadId) {
        fail("binding_mismatch", "History requires a bound Claude SDK session");
      }
      return rpcRequest(
        "session/history",
        {
          threadId: op.threadId,
          cursor: op.cursor ?? null,
          order: op.order ?? "asc",
        },
        { stage: "readHistory", threadId: op.threadId },
        { threadId: op.threadId },
      );
    case "submitTurn": {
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
      const beforeFirst = !turnId
        && !ctx.activeTurnId
        && ctx.claimedSends.some((c) => c.threadId === op.threadId);
      if (!isActive && !beforeFirst) {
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
        return rpcRequest("account/read", {}, { stage: "auth" });
      }
      if (op.action === "compact") {
        return rpcRequest("session/compact", { threadId: op.threadId ?? ctx.threadId }, { stage: "compact" });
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

  if (reply.kind === "error") {
    const errorData = asObject(reply.error.data);
    const isEntitlementBlocked = reply.error.code === -32011;
    const code: RuntimeFailure["code"] = reply.error.code === -32012
      ? "binding_mismatch"
      : isEntitlementBlocked && (op.kind === "submitTurn" || errorData.cliAuth === "signed_out")
        ? "authentication_required"
        : "provider_refused";
    const beforeAcceptance = op.kind === "submitTurn" && PREWRITE_RPC_ERROR_CODES.has(reply.error.code);
    const message = isEntitlementBlocked
      ? "Account access is blocked pending verified billing or entitlement authority"
      : reply.error.message;
    return refused(message, code, beforeAcceptance);
  }

  const value = asObject(reply.value);
  switch (op.kind) {
    case "initialize": {
      const caps = asObject(value.sessionCapabilities);
      return {
        kind: "complete",
        result: {
          kind: "initialized",
          ...(asText(value.binaryVersion) ? { binaryVersion: asText(value.binaryVersion) } : {}),
          ...(asText(value.agentName) ? { agentName: asText(value.agentName) } : {}),
          midTurnInput: value.midTurnInput === true,
          sessionCapabilities: {
            compact: caps.compact === true,
            ...(asText(caps.compactCommand) ? { compactCommand: asText(caps.compactCommand) } : {}),
            fork: caps.fork === true,
            list: caps.list === true,
            close: caps.close === true,
          },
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
      const effectiveSettings: RuntimeSettings = {
        ...op.settings,
        ...(asText(value.model) ? { model: asText(value.model) } : {}),
        ...(asText(value.effort) ? { effort: asText(value.effort) } : {}),
        ...(asText(value.mode) ? { mode: asText(value.mode) } : {}),
        ...(commands ? { commands } : {}),
      };
      return {
        kind: "complete",
        result: { kind: "threadLoaded", threadId, settings: effectiveSettings },
        ...(value.account ? { events: [accountAuthEvent(value.account)] } : {}),
      };
    }
    case "forkThread": {
      const threadId = asText(value.threadId);
      if (!threadId || threadId === op.sourceThreadId) {
        return refused("Forked Claude SDK session identity unverified");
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
          ...(op.order ? { order: op.order } : {}),
        },
      };
    }
    case "submitTurn": {
      const turnId = asText(value.turnId) ?? asText(state.turnId);
      return {
        kind: "complete",
        result: {
          kind: "turnAccepted",
          threadId: op.threadId,
          sendId: op.sendId,
          ...(turnId ? { turnId } : {}),
        },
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
        const servers = sanitizeMcpServerList(value.servers);
        if (!servers || (!value.available && servers.length > 0)) {
          return refused("Claude SDK MCP server inventory payload unverified", "invalid_schema");
        }
        const reason = asText(value.reason)?.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 256);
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
