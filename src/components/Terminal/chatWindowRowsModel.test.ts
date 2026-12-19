import assert from "node:assert/strict";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { chatWindowRows } from "./chatWindowRowsModel";

function thinking(id: string): NormalizedChatMessage {
  return { id, type: "thinking", content: "", collapsed: true };
}

function tool(id: string): NormalizedChatMessage {
  return {
    id,
    type: "tool_call",
    content: "",
    toolName: "commandExecution",
    toolKind: "command",
    toolSummary: "Run focused command",
    toolDetail: "Run focused command",
    toolInput: { status: "completed" },
  };
}

function thinkingRange(from: number, to: number): NormalizedChatMessage[] {
  return Array.from({ length: to - from }, (_, index) => thinking(`thinking-${from + index}`));
}

const sequence = [
  ...thinkingRange(80, 88),
  tool("tool-88"),
  thinking("thinking-89"),
  tool("tool-90"),
  thinking("thinking-91"),
  tool("tool-92"),
  thinking("thinking-93"),
  tool("tool-94"),
  thinking("thinking-95"),
  tool("tool-96"),
  thinking("thinking-97"),
  thinking("thinking-98"),
  tool("tool-99"),
  thinking("thinking-100"),
  tool("tool-101"),
  { id: "user-102", type: "user", content: "Transcript fixture boundary" },
  ...thinkingRange(103, 106),
  tool("tool-106"),
  thinking("thinking-107"),
  tool("tool-108"),
  ...thinkingRange(109, 122),
  tool("tool-122"),
  thinking("thinking-123"),
  tool("tool-124"),
  thinking("thinking-125"),
  tool("tool-126"),
  thinking("thinking-127"),
  { ...tool("tool-128"), toolStatus: "running" },
  ...thinkingRange(129, 164),
  tool("tool-164"),
  ...thinkingRange(165, 175),
] satisfies NormalizedChatMessage[];

const rows = chatWindowRows(sequence.map((msg) => ({ msg })));
assert.deepEqual(rows.map(({ msg }) => msg.id), [
  "tool-88", "tool-90", "tool-92", "tool-94", "tool-96", "tool-99", "tool-101", "user-102",
  "tool-106", "tool-108", "tool-122", "tool-124", "tool-126", "tool-128", "tool-164",
]);

const visible = chatWindowRows([{ msg: { id: "thought", type: "thinking", content: "Reasoning" } }]);
const collapsed = chatWindowRows([{ msg: thinking("thought") }]);
assert.deepEqual(visible.map(({ msg }) => msg.id), ["thought"]);
assert.deepEqual(collapsed, []);

const invisibleMessages = [
  { id: "empty-assistant", type: "assistant", content: " " },
  { id: "empty-status", type: "status", content: "" },
  { id: "label-only-system", type: "system", systemSubtype: "Update", content: " " },
  { id: "empty-tool-call", type: "tool_call", content: "" },
  { id: "empty-tool-result", type: "tool_result", content: "", toolResult: "unrendered" },
  { id: "internal-flow", type: "tool_flow", content: "start" },
  { id: "empty-custom", type: "custom", content: "" },
] satisfies NormalizedChatMessage[];
assert.deepEqual(chatWindowRows(invisibleMessages.map((msg) => ({ msg }))), []);
assert.deepEqual(chatWindowRows([{ msg: { id: "aborted", type: "system", systemSubtype: "turn_aborted", content: "" } }]).map(({ msg }) => msg.id), ["aborted"]);
assert.deepEqual(chatWindowRows([{ msg: { id: "interrupted", type: "system", systemSubtype: "turn_interrupted", content: "" } }]).map(({ msg }) => msg.id), ["interrupted"]);
assert.deepEqual(chatWindowRows([{ msg: { id: "model-switch", type: "system", systemSubtype: "model_switch", content: "" } }]).map(({ msg }) => msg.id), ["model-switch"]);

const queuedMessage = {
  id: "queued-message",
  type: "user",
  content: "queued payload",
  timelineMarker: { kind: "queued" },
} satisfies NormalizedChatMessage;
const singleQueued = [{ msg: queuedMessage }];
assert.equal(chatWindowRows(singleQueued), singleQueued, "returns input unchanged when nothing filters or collapses");

const repeatedFailures = chatWindowRows([
  { msg: { id: "f1", type: "system", systemSubtype: "turn_stop_reason", content: "connection refused" } },
  { msg: { id: "f2", type: "system", systemSubtype: "turn_stop_reason", content: "connection refused" } },
] as { msg: NormalizedChatMessage }[]);
assert.deepEqual(repeatedFailures.map(({ msg }) => [msg.id, msg.repeatCount]), [["f2", 2]]);

const retry = { id: "retry", type: "system", systemSubtype: "provider_retry", content: "trying again" } satisfies NormalizedChatMessage;
const after = (...rest: NormalizedChatMessage[]) => chatWindowRows([retry, ...rest].map((msg) => ({ msg }))).map(({ msg }) => msg.id);
assert.deepEqual(after({ id: "waiting", type: "user", content: "next" }), ["retry", "waiting"], "a new message does not end a retry");
assert.deepEqual(after({ id: "answer", type: "assistant", content: "done" }), ["answer"]);
assert.deepEqual(after({ id: "failed", type: "system", systemSubtype: "api_error", content: "gave up" }), ["failed"]);

const interruptedDivider = (id: string, subtype: "turn_interrupted" | "turn_aborted" = "turn_interrupted", reason?: string): NormalizedChatMessage => ({
  id, type: "system", systemSubtype: subtype, content: "", ...(reason ? { toolInput: { reason } } : {}),
});
const duplicateDividers = chatWindowRows([
  { msg: { id: "ans-1", type: "assistant", content: "first answer" } },
  { msg: interruptedDivider("turn-interrupted:t1") },
  { msg: thinking("empty-between") },
  { msg: interruptedDivider("cli-uuid-1") },
  { msg: interruptedDivider("cli-uuid-2", "turn_aborted") },
  { msg: { id: "u2", type: "user", content: "next question" } },
  { msg: { id: "ans-2", type: "assistant", content: "second answer" } },
  { msg: interruptedDivider("turn-interrupted:t2") },
  { msg: interruptedDivider("cli-uuid-3", "turn_interrupted", "tool use") },
  { msg: { id: "u3", type: "user", content: "third question" } },
  { msg: interruptedDivider("cli-uuid-4", "turn_interrupted", "tool use") },
  { msg: interruptedDivider("turn-interrupted:t3") },
  { msg: { id: "u4", type: "user", content: "fourth question" } },
  { msg: interruptedDivider("cli-uuid-5", "turn_interrupted", "tool use") },
  { msg: interruptedDivider("cli-uuid-6", "turn_interrupted", "other reason") },
]);
assert.deepEqual(
  duplicateDividers.map(({ msg }) => msg.id),
  ["ans-1", "turn-interrupted:t1", "u2", "ans-2", "cli-uuid-3", "u3", "cli-uuid-4", "u4", "cli-uuid-5", "cli-uuid-6"],
  "adjacent bare and reasoned interrupted dividers collapse to the reasoned one in either order, while separate turns and distinct reasons stay",
);
