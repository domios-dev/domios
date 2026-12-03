import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { ioTestContext } from "../../provider-shared/tests/hostIo";
import { plain, recordInput } from "../../provider-shared/tests/recordHookFixture";
import { isModelCommandEcho, parseModelCommandStdout } from "../src/modelCommand";

assert.equal(
  isModelCommandEcho("<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args></command-args>"),
  true,
);
assert.equal(
  isModelCommandEcho("<command-name>/effort</command-name>\n<command-message>effort</command-message>\n<command-args>high</command-args>"),
  false,
);
assert.deepEqual(
  parseModelCommandStdout("<local-command-stdout>Set model to `Opus 5.5` for this session only</local-command-stdout>"),
  { action: "switched", model: "Opus 5.5" },
);
assert.deepEqual(
  parseModelCommandStdout("<local-command-stdout>Kept model as `Sonnet 5.5`</local-command-stdout>"),
  { action: "kept", model: "Sonnet 5.5" },
);
assert.deepEqual(
  parseModelCommandStdout("<local-command-stdout>Set model to \x1b[1mSonnet 5.5\x1b[22m for this session only</local-command-stdout>"),
  { action: "switched", model: "Sonnet 5.5" },
);
assert.deepEqual(
  parseModelCommandStdout("<local-command-stdout>Kept the workspace\u2019s current model</local-command-stdout>"),
  { action: "kept" },
);
assert.equal(
  parseModelCommandStdout("<local-command-stdout>Set effort level to high (this session only): details</local-command-stdout>"),
  null,
);
assert.equal(
  parseModelCommandStdout("Why did Claude print <local-command-stdout>Kept model as `Sonnet 5.5`</local-command-stdout>?"),
  null,
);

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

const fixture = fs.readFileSync(path.join(root, "tests/fixtures/model-switch/live-2.1.336-records.jsonl"), "utf8");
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

const modelSwitchRows = fromDelta.messages.filter((m) => m.sourceSubtype === "model_switch");
assert.deepEqual(
  modelSwitchRows.map((m) => ({
    role: m.role,
    uuid: m.uuid,
    subtype: m.blocks[0]?.data.subtype,
    text: m.blocks[0]?.data.text,
    action: m.blocks[0]?.data.action,
    model: m.blocks[0]?.data.model ?? null,
  })),
  [
    { role: "system", uuid: "sys-model-kept", subtype: "model_switch", text: "", action: "kept", model: "Sonnet 5.5" },
    { role: "system", uuid: "u-model-set", subtype: "model_switch", text: "", action: "switched", model: "Opus 5.5" },
    { role: "system", uuid: "sys-model-default", subtype: "model_switch", text: "", action: "switched", model: "Fable 5.2" },
    { role: "system", uuid: "u-model-ansi", subtype: "model_switch", text: "", action: "switched", model: "Sonnet 5.5" },
  ],
);

const modelEchoRows = fromDelta.messages.filter((m) => m.sourceSubtype === "model_switch_command");
assert.deepEqual(
  modelEchoRows.map((m) => ({ role: m.role, uuid: m.uuid, subtype: m.blocks[0]?.data.subtype })),
  [
    { role: "system", uuid: "sys-model-cmd", subtype: "model_switch_command" },
    { role: "system", uuid: "u-model-cmd", subtype: "model_switch_command" },
  ],
);

const searchFromText = plain(plugin.parseSessionMessages(fixture)) as Array<{ role: string; text: string }>;
const searchFromRecords = plain(plugin.parseSessionMessageRecords(input.records, input.meta)) as typeof searchFromText;
assert.deepEqual(searchFromRecords, searchFromText, "search records and text parsers must agree");
assert.equal(searchFromText.length, 5);
assert.ok(searchFromText.some((m) => m.text === "Check the active model"));
assert.ok(searchFromText.some((m) => m.text.includes("<command-name>/effort</command-name>")));
assert.ok(searchFromText.every((m) => !m.text.includes("<command-name>/model</command-name>")));
assert.ok(searchFromText.every((m) => !m.text.includes("Set model to `Opus 5.5`")));

console.log("provider-claude model_switch fixture and parity checks passed");
