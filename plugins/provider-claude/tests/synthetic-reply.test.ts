import assert from "node:assert/strict";
import { installTestIo } from "../../provider-shared/tests/hostIo";
import plugin from "../src/plugin";
import { unansweredTurnReplies } from "../sdk-host/transcriptRecords.mjs";

const prompt = { type: "user", uuid: "prompt", timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: "opaque prompt" } };
const reply = {
  type: "assistant", uuid: "reply", parentUuid: "prompt", timestamp: "2026-01-01T00:00:01Z", isApiErrorMessage: false,
  message: { id: "opaque", role: "assistant", model: "<synthetic>", stop_reason: "stop_sequence", stop_sequence: "",
    usage: { input_tokens: 0, output_tokens: 0 }, content: [{ type: "text", text: "opaque words" }] },
};
const command = { ...prompt, uuid: "command", message: { role: "user", content: "<command-name>/opaque</command-name>" } };

const hidden = (...records: unknown[]) => {
  const matches = unansweredTurnReplies();
  return records.map(matches).at(-1);
};
assert.equal(hidden(prompt, reply), true);
assert.equal(hidden(prompt, { ...reply, isApiErrorMessage: true }), false, "an API error stays visible");
assert.equal(hidden(prompt, { ...reply, error: "opaque" }), false);
assert.equal(hidden(prompt, { ...reply, message: { ...reply.message, model: "opaque-model" } }), false);
assert.equal(hidden(prompt, { ...reply, message: { ...reply.message, usage: { input_tokens: 3, output_tokens: 1 } } }), false);
assert.equal(hidden(command, { ...reply, parentUuid: "command" }), false, "local command output stays visible");

(globalThis as { host?: unknown }).host = installTestIo({ manifestJson: () => "null", log: () => undefined });
const parser = plugin as unknown as { parseSessionDelta(chunk: string): { messages: Array<{ role: string; uuid: string | null }> } };
const visible = (...records: unknown[]) => parser.parseSessionDelta(records.map(record => JSON.stringify(record)).join("\n")).messages
  .filter(message => message.role === "assistant").map(message => message.uuid);
assert.deepEqual(visible(prompt, reply), []);
assert.deepEqual(visible(prompt, { ...reply, isApiErrorMessage: true }), ["reply"]);
console.log("claude synthetic reply: 8 structural assertions passed");
