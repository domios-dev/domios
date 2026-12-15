import type { ChatMsg } from "@codeterm/plugin-sdk";
import { summarizeExecScript } from "./execWrapper";
import { list, object, text } from "./runtimeProtocol";
import { codexToolOutputText } from "./toolOutput";

type CodexRecord = Record<string, unknown>;

/** Only Codex's paginated rollouts number their records; legacy ones spread an item over event and response records. */
export function isLegacyRecord(record: CodexRecord): boolean {
  return record.ordinal === undefined;
}

const SHELL_TOOLS = new Set(["exec_command", "shell", "shell_command", "container.exec", "local_shell"]);
const ORCHESTRATION_TOOLS = new Set(["send_message", "spawn_agent", "followup_task", "interrupt_agent", "list_agents"]);

export function isInternalOrchestrationCall(name: string): boolean {
  return ORCHESTRATION_TOOLS.has(name);
}

function callArguments(value: unknown): CodexRecord {
  if (typeof value !== "string") return object(value);
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? object(parsed) : { raw: value };
  } catch {
    return { raw: value };
  }
}

function commandItem(id: string, command: unknown): CodexRecord | undefined {
  const line = Array.isArray(command) ? command.map(String).join(" ") : text(command);
  return line ? { type: "commandExecution", id, command: line } : undefined;
}

function callItem(payload: CodexRecord): CodexRecord | undefined {
  const id = text(payload.call_id) ?? text(payload.id), name = text(payload.name) ?? "";
  if (!id || isInternalOrchestrationCall(name)) return undefined;
  const input = callArguments(payload.arguments ?? payload.input);
  if (SHELL_TOOLS.has(name)) return commandItem(id, input.cmd ?? input.command) ?? { type: "commandExecution", id, command: name };
  const script = name === "exec" && text(input.raw) ? summarizeExecScript(String(input.raw)) : null;
  if (script?.kind === "command") return commandItem(id, script.detail);
  return { type: "dynamicToolCall", id, tool: name || "tool", arguments: input };
}

function userItem(payload: CodexRecord, id: string): CodexRecord {
  return { type: "userMessage", id, content: [
    { type: "text", text: text(payload.message) ?? "" },
    ...list(payload.images).map(url => ({ type: "image", url })),
    ...list(payload.local_images).map(path => ({ type: "localImage", path })),
  ] };
}

function mcpItem(payload: CodexRecord, id: string): CodexRecord {
  const call = object(payload.invocation), result = object(payload.result);
  return { type: "mcpToolCall", id, server: call.server, tool: call.tool, arguments: call.arguments,
    ...("Err" in result ? { error: result.Err } : { result: result.Ok ?? payload.result }) };
}

/** The item a legacy record stands for, in the app-server's own shape and under its live id. */
export function legacyItem(record: CodexRecord): CodexRecord | undefined {
  const payload = object(record.payload), call = text(payload.call_id);
  const id = (kind: string) => text(payload.id) ?? `${kind}:${String(record.timestamp)}`;
  if (record.type === "event_msg") switch (payload.type) {
    // A live message is shown under its client id, so the stored copy joins it.
    case "user_message": return userItem(payload, text(payload.client_id) ?? id("user"));
    case "patch_apply_end": return call ? { type: "fileChange", id: call, changes: payload.changes,
      status: payload.success === false ? "failed" : "completed" } : undefined;
    case "mcp_tool_call_end": return call ? mcpItem(payload, call) : undefined;
    case "web_search_end": return call ? { type: "webSearch", id: call, query: payload.query, action: payload.action } : undefined;
    case "image_generation_end": return call ? { type: "imageGeneration", id: call, status: payload.status,
      revisedPrompt: payload.revised_prompt, result: payload.result, savedPath: payload.saved_path } : undefined;
    case "sub_agent_activity": return { type: "subAgentActivity", id: text(payload.event_id) ?? id("agent"),
      kind: payload.kind, agentThreadId: payload.agent_thread_id, agentPath: payload.agent_path };
    case "context_compacted": return { type: "contextCompaction", id: id("compaction") };
    case "entered_review_mode": return { type: "enteredReviewMode", id: id("review"), review: payload.user_facing_hint };
    default: return undefined;
  }
  if (record.type === "response_item") switch (payload.type) {
    case "message": return payload.role === "assistant"
      ? { type: "agentMessage", id: id("assistant"), text: codexToolOutputText(payload.content) } : undefined;
    case "reasoning": {
      const summary = list(payload.summary).map(part => text(object(part).text)).filter(Boolean);
      return summary.length ? { type: "reasoning", id: id("reasoning"), summary } : undefined;
    }
    case "function_call": case "custom_tool_call": return callItem(payload);
    case "local_shell_call": return commandItem(call ?? id("shell"), object(payload.action).command);
    default: return undefined;
  }
  return undefined;
}

/** A call's output as its own row: the call may lie on an older page, and the chat pairs the two by tool id. */
export function legacyOutputRow(record: CodexRecord): ChatMsg | undefined {
  const payload = object(record.payload), call = text(payload.call_id);
  if (record.type !== "response_item" || !call
    || payload.type !== "function_call_output" && payload.type !== "custom_tool_call_output") return undefined;
  const raw = payload.historyTruncated === true ? "[content truncated: history item exceeds display budget]"
    : codexToolOutputText(payload.output);
  const wrapped = raw.startsWith("{") ? callArguments(raw) : {};
  const output = text(wrapped.output) ?? raw;
  const exitCode = object(wrapped.metadata).exit_code ?? /^Process exited with code (-?\d+)$/m.exec(output)?.[1];
  return { id: `${call}:output`, seq: 0, type: "tool_result", content: "", toolId: call, toolResult: output,
    ...(exitCode === undefined ? {} : { toolExitCode: Number(exitCode), toolError: Number(exitCode) !== 0 }) };
}
