import assert from "node:assert/strict";
import { test } from "node:test";
import { typedCommandText, withoutRepeatedCommands } from "./commandEcho";
import type { NormalizedChatMessage } from "./types";

const T0 = Date.UTC(2026, 0, 1);
const record = (name: string, args = "") =>
  `<command-name>/${name}</command-name>\n            <command-message>${name}</command-message>\n            <command-args>${args}</command-args>`;
const row = (id: string, content: string, seconds: number, type: NormalizedChatMessage["type"] = "user"): NormalizedChatMessage =>
  ({ id, type, content, timestamp: new Date(T0 + seconds * 1000).toISOString() });
const shown = (rows: NormalizedChatMessage[]) => withoutRepeatedCommands(rows).map((entry) => entry.id);

test("only a pure command record reads as the typed command", () => {
  assert.equal(typedCommandText(record("cost")), "/cost");
  assert.equal(typedCommandText(record("compact", "keep the plan")), "/compact keep the plan");
  assert.equal(typedCommandText(`${record("cost")} and then explain it`), null);
  assert.equal(typedCommandText("explain <command-name>/cost</command-name>"), null);
});

test("a sent command and the CLI's record of it show once, and each repeat keeps its own row", () => {
  assert.deepEqual(shown([
    row("sent-1", "/cost", 0), row("record-1", record("cost"), 1), row("out-1", "Total cost", 2, "assistant"),
    row("sent-2", "/cost", 20), row("record-2", record("cost"), 21),
  ]), ["sent-1", "out-1", "sent-2"]);
});

test("a command sent by its alias hides the record kept under the main name", () => {
  assert.deepEqual(shown([row("sent", "/cost", 0), row("record", record("usage"), 1)]), ["sent"]);
});

test("a record with no sent message beside it stays, as after a restart", () => {
  assert.deepEqual(shown([row("record", record("cost"), 0)]), ["record"]);
  assert.deepEqual(shown([row("sent", "/cost", 0), row("later", record("cost"), 600)]), ["sent", "later"]);
  assert.deepEqual(shown([row("sent", "/cost", 0), row("other", record("compact"), 1)]), ["sent", "other"]);
});
