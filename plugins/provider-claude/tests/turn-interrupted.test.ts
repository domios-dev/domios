import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { ioTestContext } from "../../provider-shared/tests/hostIo";
import { plain, recordInput } from "../../provider-shared/tests/recordHookFixture";
import { parseTurnInterruptedText } from "../sdk-host/cliNotices.mjs";

assert.deepEqual(parseTurnInterruptedText("[Request interrupted by user]"), {});
assert.deepEqual(parseTurnInterruptedText("  [Request interrupted by user for tool use]  "), { reason: "tool use" });
assert.equal(parseTurnInterruptedText("Why did it say [Request interrupted by user]?"), null);
assert.equal(parseTurnInterruptedText("[Request interrupted by user] and continue"), null);
assert.equal(parseTurnInterruptedText("[Request interrupted by user for ]"), null);
assert.equal(parseTurnInterruptedText("[Request interrupted by user for tool use ]"), null);
assert.equal(parseTurnInterruptedText("[Request interrupted by user for tool\nuse]"), null);

const root = path.resolve(import.meta.dirname, "..");
const context = {
  module: { exports: {} as { default: Record<string, (...args: unknown[]) => unknown> } },
  host: {
    platform: () => "linux",
    manifestJson: () => "null",
    envGet: () => null,
    expandHome: (value: string) => value,
    fs: { fileExists: () => false },
  },
};
vm.runInNewContext(fs.readFileSync(path.join(root, "plugin.js"), "utf8"), ioTestContext(context));
const plugin = context.module.exports.default;

const fixture = fs.readFileSync(path.join(root, "tests/fixtures/turn-interrupted.jsonl"), "utf8");
const input = recordInput(fixture);
const fromDelta = plain(plugin.parseSessionDelta(fixture)) as {
  messages: Array<{
    role: string;
    uuid: string | null;
    sourceSubtype: string | null;
    blocks: Array<{ kind: string; data: Record<string, unknown> }>;
  }>;
};
const fromRecords = plain(plugin.parseSessionRecords(input.records, input.meta)) as {
  messages: typeof fromDelta.messages;
  new_offset: number;
};

assert.deepEqual(fromRecords.messages, fromDelta.messages, "records and text delta parsers must agree");
assert.equal(fromRecords.new_offset, input.meta.newOffset);

const interruptedRows = fromDelta.messages.filter((m) => m.sourceSubtype === "turn_interrupted");
assert.deepEqual(
  interruptedRows.map((m) => ({
    role: m.role,
    uuid: m.uuid,
    subtype: m.blocks[0]?.data.subtype,
    text: m.blocks[0]?.data.text,
    reason: m.blocks[0]?.data.reason ?? null,
  })),
  [
    { role: "system", uuid: "u-tool-int:interrupted", subtype: "turn_interrupted", text: "", reason: "tool use" },
    { role: "system", uuid: "u-str-tool", subtype: "turn_interrupted", text: "", reason: "tool use" },
    { role: "system", uuid: "u-str-bare", subtype: "turn_interrupted", text: "", reason: null },
    { role: "system", uuid: "u-arr-bare", subtype: "turn_interrupted", text: "", reason: null },
  ],
);

const toolResultRow = fromDelta.messages.find((m) => m.uuid === "u-tool-int");
assert.equal(toolResultRow?.role, "user");
assert.deepEqual(toolResultRow?.blocks.map((b) => b.kind), ["tool_result"]);

const userTextRows = fromDelta.messages.filter(
  (m) => m.role === "user" && m.blocks.some((b) => b.kind === "text"),
);
assert.deepEqual(
  userTextRows.map((m) => ({ uuid: m.uuid, text: m.blocks[0]?.data.text })),
  [
    { uuid: "u-prompt", text: "Run the build check" },
    { uuid: "u-prose", text: "Why did it say [Request interrupted by user]?" },
  ],
);

const searchFromText = plain(plugin.parseSessionMessages(fixture)) as Array<{ role: string; text: string }>;
const searchFromRecords = plain(plugin.parseSessionMessageRecords(input.records, input.meta)) as typeof searchFromText;
assert.deepEqual(searchFromRecords, searchFromText, "search records and text parsers must agree");
assert.deepEqual(
  searchFromText.map((m) => ({ role: m.role, text: m.text })),
  [
    { role: "user", text: "Run the build check" },
    { role: "user", text: "Why did it say [Request interrupted by user]?" },
    { role: "assistant", text: "Because the turn was stopped." },
  ],
);

console.log("provider-claude turn_interrupted fixture and parity checks passed");
