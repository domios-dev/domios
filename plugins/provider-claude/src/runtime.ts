import type {
  ChatMsg,
  JsonValue,
  Operation,
  RpcReply,
  RuntimeContext,
  RuntimeFailure,
  RuntimePlan,
  RuntimeSettings,
  RuntimeStep,
} from "@codeterm/plugin-sdk";
import { accountAuthEvent } from "./runtimeAuth";
import {
  applyOnboardingDecision,
  createClaudeOnboardingState,
  onboardingReadyForInference,
  retryDeclinedOnboarding,
} from "./onboardingFlow";
export { runtimeReduce } from "./runtimeReduce";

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

function rpcRequest(method: string, params: unknown, state: unknown = { stage: method }): RuntimePlan {
  return {
    action: {
      kind: "request",
      call: { method, params: toJson(params) },
    },
    state: toJson(state),
  };
}

function refused(message: string, code: RuntimeFailure["code"] = "provider_refused", beforeAcceptance = false): RuntimeStep {
  return { kind: "refused", reason: { code, message }, beforeAcceptance };
}

function validateBinding(ctx: RuntimeContext, op: Operation): void {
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
        permissionMode: op.settings.mode ?? "default",
        systemPrompt: op.instructions,
      });
    case "resumeThread":
      return rpcRequest("session/resume", {
        threadId: op.threadId,
        cwd: ctx.cwd,
        model: op.settings.model,
        effort: op.settings.effort,
        permissionMode: op.settings.mode ?? "default",
        systemPrompt: op.instructions,
      });
    case "forkThread":
      if (ctx.threadId || ctx.activeTurnId) {
        fail("binding_mismatch", "Fork requires an unbound child runtime");
      }
      return rpcRequest("session/fork", {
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
      );
    case "submitTurn":
      return rpcRequest("turn/start", {
        threadId: op.threadId,
        sendId: op.sendId,
        prompt: op.input.text,
        attachments: op.input.attachments,
        model: op.settings.model,
        effort: op.settings.effort,
        permissionMode: op.settings.mode ?? "default",
      });
    case "interrupt":
      return rpcRequest("turn/interrupt", {
        threadId: op.threadId,
        turnId: op.activeTurnId ?? ctx.activeTurnId,
      });
    case "answer": {
      const pending = ctx.pendingRequest;
      if (!pending || pending.requestId !== op.requestId) {
        fail("binding_mismatch", "Answer has no exact pending permission request");
      }
      const allow = op.answer.kind === "option" && op.answer.optionIndex === 0;
      return rpcRequest("permission/respond", {
        requestId: String(op.requestId),
        decision: allow
          ? { behavior: "allow" }
          : { behavior: "deny", message: "Denied by owner" },
      });
    }
    case "answerQuestion":
      return rpcRequest("question/respond", {
        requestId: op.itemId,
        decision: { behavior: "allow", answers: op.answers },
      });
    case "control": {
      if (op.action === "auth") {
        return rpcRequest("account/read", {}, { stage: "auth" });
      }
      if (op.action === "compact") {
        return rpcRequest("session/compact", { threadId: op.threadId ?? ctx.threadId });
      }
      if (op.action === "model") {
        if (typeof op.value !== "string" || !op.value.trim()) {
          fail("invalid_schema", "Model control requires a non-empty model id");
        }
        return rpcRequest("session/setModel", {
          threadId: op.threadId ?? ctx.threadId,
          model: op.value.trim(),
        }, { stage: "session/setModel", model: op.value.trim() });
      }
      if (op.action === "close") {
        return rpcRequest("session/close", {});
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
    const code = reply.error.code === -32012
      ? "binding_mismatch"
      : "provider_refused";
    return refused(reply.error.message, code, op.kind === "submitTurn");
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
      const effectiveSettings: RuntimeSettings = {
        ...op.settings,
        ...(asText(value.model) ? { model: asText(value.model) } : {}),
        ...(asText(value.effort) ? { effort: asText(value.effort) } : {}),
        ...(asText(value.mode) ? { mode: asText(value.mode) } : {}),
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
      const turnId = asText(value.turnId);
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
        const model = asText(value.model) ?? asText(state.model);
        const threadId = op.threadId ?? ctx.threadId;
        return {
          kind: "complete",
          result: { kind: "done" },
          ...(threadId && model
            ? { events: [{ kind: "controlsConfirmed", threadId, settings: { model } }] }
            : {}),
        };
      }
      return { kind: "complete", result: { kind: "done" } };
    }
    case "backgroundProcesses":
      return refused("Unsupported operation");
  }
}

export function runtimeStoredHistoryAvailable(): boolean {
  return false;
}

export {
  applyOnboardingDecision,
  createClaudeOnboardingState,
  onboardingReadyForInference,
  retryDeclinedOnboarding,
};
