import type {
  AgentEvent,
  ChatMsg,
  JsonValue,
  RuntimeContext,
  RuntimeFrame,
  RuntimeReduction,
  TokenUsage,
} from "@codeterm/plugin-sdk";
import { accountAuthEvent } from "./runtimeAuth";

interface ClaudeReduceState {
  epoch: number;
  bindingNonce: string;
  threadId?: string;
  seq: number;
  activeTurnId?: string;
  items: Record<string, ChatMsg>;
  completedTurns: string[];
  evidencedSends: string[];
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function toJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function initState(ctx: RuntimeContext, raw: JsonValue): ClaudeReduceState {
  const prev = asObject(raw);
  if (
    prev.epoch === ctx.epoch
    && prev.bindingNonce === ctx.bindingNonce
    && prev.threadId === ctx.threadId
  ) {
    const items: Record<string, ChatMsg> = Object.create(null);
    const prevItems = asObject(prev.items);
    for (const [id, item] of Object.entries(prevItems)) {
      items[id] = { ...(item as ChatMsg) };
    }
    return {
      epoch: ctx.epoch,
      bindingNonce: ctx.bindingNonce,
      threadId: ctx.threadId,
      seq: typeof prev.seq === "number" ? prev.seq : 0,
      activeTurnId: typeof prev.activeTurnId === "string" ? prev.activeTurnId : ctx.activeTurnId,
      items,
      completedTurns: Array.isArray(prev.completedTurns) ? [...(prev.completedTurns as string[])] : [],
      evidencedSends: Array.isArray(prev.evidencedSends) ? [...(prev.evidencedSends as string[])] : [],
    };
  }
  return {
    epoch: ctx.epoch,
    bindingNonce: ctx.bindingNonce,
    threadId: ctx.threadId,
    seq: 0,
    activeTurnId: ctx.activeTurnId,
    items: Object.create(null),
    completedTurns: [],
    evidencedSends: [],
  };
}

function stamp(state: ClaudeReduceState, row: ChatMsg, turnId?: string): ChatMsg {
  const prev = state.items[row.id];
  const stamped: ChatMsg = {
    ...row,
    seq: prev?.seq ?? ++state.seq,
    ...(turnId && !row.toolFlowId ? { toolFlowId: turnId } : {}),
  };
  state.items[row.id] = stamped;
  return stamped;
}

function parseUsage(params: Record<string, unknown>): TokenUsage | undefined {
  const u = asObject(params.usage);
  const inputTokens = typeof u.input_tokens === "number" ? u.input_tokens : undefined;
  const outputTokens = typeof u.output_tokens === "number" ? u.output_tokens : undefined;
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const costUsd = typeof params.totalCostUsd === "number" && Number.isFinite(params.totalCostUsd) && params.totalCostUsd >= 0
    ? params.totalCostUsd
    : undefined;
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    ...(costUsd !== undefined ? { cost_micros: Math.round(costUsd * 1e6) } : {}),
    ...(typeof u.cache_read_input_tokens === "number" ? { cache_read_tokens: u.cache_read_input_tokens } : {}),
    ...(typeof u.cache_creation_input_tokens === "number" ? { cache_write_tokens: u.cache_creation_input_tokens } : {}),
  };
}

function extractDeltaText(message: Record<string, unknown>): string {
  if (typeof message.text === "string") return message.text;
  if (typeof message.delta === "string") return message.delta;
  const nested = asObject(message.message);
  if (typeof nested.content === "string") return nested.content;
  if (Array.isArray(nested.content)) {
    return nested.content
      .map((part) => {
        const block = asObject(part);
        return block.type === "text" && typeof block.text === "string" ? block.text : "";
      })
      .join("");
  }
  return "";
}

export function runtimeReduce(
  ctx: RuntimeContext,
  raw: JsonValue,
  frames: readonly RuntimeFrame[],
): RuntimeReduction {
  const state = initState(ctx, raw);
  const events: AgentEvent[] = [];

  for (const frame of frames) {
    const params = asObject(frame.params);
    if (frame.kind === "notification" && frame.method === "account/updated") {
      events.push(accountAuthEvent(params));
      continue;
    }

    const frameThreadId = asText(params.threadId) ?? asText(params.sessionId);
    if (!ctx.threadId || (frameThreadId && frameThreadId !== ctx.threadId)) {
      continue;
    }
    const threadId = ctx.threadId;
    const turnId = asText(params.turnId);

    switch (frame.method) {
      case "session/updated": {
        const model = asText(params.model);
        const effort = asText(params.effort);
        const mode = asText(params.permissionMode);
        if (model || effort || mode) {
          events.push({
            kind: "controlsConfirmed",
            threadId,
            settings: {
              ...(model ? { model } : {}),
              ...(effort ? { effort } : {}),
              ...(mode ? { mode } : {}),
            },
          });
        }
        break;
      }
      case "turn/started": {
        if (!turnId || state.completedTurns.includes(turnId)) break;
        state.activeTurnId = turnId;
        const sendId = asText(params.sendId);
        if (sendId && !state.evidencedSends.includes(sendId)) {
          const claim = ctx.claimedSends.find((c) => c.sendId === sendId && c.threadId === threadId);
          if (claim) {
            state.evidencedSends.push(sendId);
            events.push({ kind: "sendEvidence", threadId, sendId, turnId });
          }
        }
        events.push({ kind: "turnState", threadId, turnId, state: "working" });
        break;
      }
      case "turn/completed": {
        if (!turnId || state.completedTurns.includes(turnId)) break;
        state.completedTurns.push(turnId);
        if (state.activeTurnId === turnId) {
          delete state.activeTurnId;
        }
        const status = asText(params.status);
        const errorText = asText(params.error);
        if (errorText) {
          const row = stamp(state, {
            id: `${turnId}:error`,
            seq: state.seq + 1,
            type: "system",
            content: errorText,
            systemSubtype: "api_error",
          }, turnId);
          events.push({ kind: "chatItem", threadId, item: row });
        }
        const detail = status === "interrupted" ? "interrupted" : status === "failed" ? "failed" : undefined;
        events.push({
          kind: "turnState",
          threadId,
          turnId,
          state: "idle",
          ...(detail ? { detail } : {}),
        });
        break;
      }
      case "item/delta": {
        const msg = asObject(params.message);
        const text = extractDeltaText(msg);
        if (!text) break;
        const itemId = asText(msg.id) ?? `${turnId ?? "turn"}:assistant`;
        const prev = state.items[itemId];
        const row = stamp(state, {
          ...(prev ?? { id: itemId, seq: state.seq + 1, type: "assistant", content: "" }),
          content: (prev?.content ?? "") + text,
        }, turnId);
        events.push({ kind: "chatItem", threadId, item: row });
        break;
      }
      case "usage/updated": {
        const usage = parseUsage(params);
        if (usage) {
          events.push({ kind: "usage", threadId, usage });
        }
        break;
      }
      case "permission/request": {
        const requestId = asText(params.requestId) ?? (frame.kind === "request" ? frame.requestId : undefined);
        const toolName = asText(params.toolName) ?? "tool";
        if (requestId === undefined) break;
        events.push(
          {
            kind: "prompt",
            threadId,
            requestId,
            prompt: {
              question: `Allow ${toolName}?`,
              options: [
                ["Allow", "allow"],
                ["Deny", "deny"],
              ],
            },
            permission: {
              action: "other",
              options: [
                { id: "allow", kind: "allow_once", label: "Allow" },
                { id: "deny", kind: "reject_once", label: "Deny" },
              ],
            },
          },
          {
            kind: "turnState",
            threadId,
            ...(turnId ? { turnId } : {}),
            state: "needs_input",
            detail: "awaitingApproval",
          },
        );
        break;
      }
      case "question/request": {
        const requestId = asText(params.requestId) ?? (frame.kind === "request" ? frame.requestId : undefined);
        if (requestId === undefined) break;
        const input = asObject(params.input);
        const rawQuestions = Array.isArray(input.questions) ? input.questions : [];
        const questions = rawQuestions.map((q, idx) => {
          const item = asObject(q);
          const opts = Array.isArray(item.options)
            ? item.options.map((opt) => {
                const o = asObject(opt);
                const label = asText(o.label) ?? asText(opt) ?? "Option";
                return { label, description: asText(o.description) ?? "" };
              })
            : [];
          return {
            id: asText(item.id) ?? `q-${idx + 1}`,
            header: asText(item.header) ?? "Question",
            question: asText(item.question) ?? "Provide input",
            options: opts,
            multiSelect: item.multiSelect === true,
            allowFreeText: true,
          };
        });
        events.push(
          {
            kind: "question",
            threadId,
            itemId: String(requestId),
            questions,
            response: "message",
          },
          {
            kind: "turnState",
            threadId,
            ...(turnId ? { turnId } : {}),
            state: "needs_input",
            detail: "awaitingInput",
          },
        );
        break;
      }
      case "error": {
        const message = asText(params.message) ?? asText(asObject(params.error).message);
        if (message) {
          const row = stamp(state, {
            id: `${turnId ?? "runtime"}:error`,
            seq: state.seq + 1,
            type: "system",
            content: message,
            systemSubtype: "api_error",
          }, turnId);
          events.push({ kind: "chatItem", threadId, item: row });
        }
        break;
      }
      default:
        break;
    }
  }

  return {
    state: toJson(state),
    events,
  };
}
