import assert from "node:assert/strict";
import { ioTestContext } from "../../provider-shared/tests/hostIo";
import { mapHistoryMessages } from "../sdk-host/messages.mjs";
import { withQueuedPrompt } from "../sdk-host/transcriptRecords.mjs";
import { runtimeStoredHistory } from "../src/runtimeStoredHistory";

const SID = "notices-session";
const NOTICE = "<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>";
const STOPPED = "[Request interrupted by user]";
const text = (value: string) => [{ type: "text", text: value }];
const user = (uuid: string, content: unknown, fields = {}) => ({ type: "user", sessionId: SID, uuid, ...fields, message: { role: "user", content } });

const records = [
  user("notice", NOTICE, { origin: { kind: "task-notification", producer: "session-task" }, promptSource: "system" }),
  user("old-notice", NOTICE),
  user("stopped", text(STOPPED), { interruptedByCancel: true }),
  user("stopped-tool", text("[Request interrupted by user for tool use]")),
  user("beside", [{ type: "tool_result", tool_use_id: "t", content: "denied", is_error: true }, ...text(STOPPED)]),
  // A person's text stays a message, even when it is nothing but the marker.
  user("quote", `What does ${NOTICE} mean?`),
  user("typed-notice", NOTICE, { promptSource: "sdk" }),
  user("typed-stop", text(STOPPED), { promptSource: "sdk" }),
  user("human-stop", STOPPED, { origin: { kind: "human" } }),
  user("quoted-stop", text(`Why ${STOPPED}?`)),
  { type: "attachment", sessionId: SID, uuid: "queued", attachment: { type: "queued_command", commandMode: "prompt", prompt: STOPPED } },
];
const expected = [
  ["notice", "status", "task_notification", "Task completed"],
  ["old-notice", "status", "task_notification", "Task completed"],
  ["stopped", "system", "turn_interrupted", ""],
  ["stopped-tool", "system", "turn_interrupted", ""],
  ["beside:interrupted", "system", "turn_interrupted", ""],
  ["quote", "user", undefined, `What does ${NOTICE} mean?`],
  ["typed-notice", "user", undefined, NOTICE],
  ["typed-stop", "user", undefined, STOPPED],
  ["human-stop", "user", undefined, STOPPED],
  ["quoted-stop", "user", undefined, `Why ${STOPPED}?`],
  ["queued", "user", undefined, STOPPED],
];

const readers: Record<string, readonly any[]> = {
  host: mapHistoryMessages(records.map((record) => withQueuedPrompt(record)), { expectedSessionId: SID }),
  stored: runtimeStoredHistory(SID, records.map((record) => JSON.stringify(record)).join("\n")),
};
// A stored window keeps a result whose call is in an older one; the notice beside it follows.
const besideAt = expected.findIndex(([id]) => id === "beside:interrupted");
const expectedRows: Record<string, unknown[][]> = {
  host: expected,
  stored: expected.toSpliced(besideAt, 0, ["t:result", "tool_result", undefined, ""]),
};
for (const [reader, rows] of Object.entries(readers)) {
  assert.deepEqual(rows.map((row) => [row.id, row.type, row.systemSubtype, row.content]), expectedRows[reader], reader);
  assert.deepEqual(rows.find((row) => row.id === "stopped-tool")?.toolInput, { reason: "tool use" }, reader);
  assert.deepEqual(rows.map((row) => row.seq), expectedRows[reader].map((_, index) => index + 1), reader);
}

// The transcript reader applies the same rule.
Object.assign(globalThis, ioTestContext({ host: {
  platform: () => "linux", manifestJson: () => "null", envGet: () => null, expandHome: (value: string) => value, fs: { fileExists: () => false },
} }));
const { default: plugin } = await import("../src/plugin") as { default: any };
const delta = plugin.parseSessionDelta(records.map((record) => JSON.stringify(record)).join("\n"));
assert.deepEqual(
  delta.messages.filter((row: any) => row.blocks.some((block: any) => block.kind === "text")).map((row: any) => [row.uuid, row.role, row.sourceSubtype ?? undefined]),
  expected.map(([id, role, subtype]) => [id, role, subtype]),
);
// Search keeps what a person wrote and leaves out the marker, also where it stands beside a tool result.
const found = plugin.parseSessionMessages(records.map((record) => JSON.stringify(record)).join("\n")) as { text: string }[];
assert.deepEqual(found.map((row) => row.text).filter((value) => value.includes("interrupted")), [STOPPED, STOPPED, `Why ${STOPPED}?`]);

// A call the CLI marks as cut off reads as stopped, without its note to the model; a refused one stays an error.
const call = (id: string) => ({ type: "assistant", sessionId: SID, uuid: `use-${id}`, message: { id: `m-${id}`, role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: "opaque" } }] } });
const ended = (id: string, fields: object) => user(`end-${id}`, [{ type: "tool_result", tool_use_id: id, content: "opaque note", is_error: true }], fields);
const calls = [
  call("lost"), ended("lost", { toolDenialKind: "interrupted" }),
  call("stopped"), ended("stopped", { toolDenialKind: "user-rejected", toolCallEnded: "stopped_during_run" }),
  call("refused"), ended("refused", { toolDenialKind: "permission-rule" }),
  call("open"),
];
const settled = (rows: readonly any[]) => rows.map((row) => [row.id, row.toolStatus, row.toolInterrupted, row.toolResult]);
const recorded = [
  ["lost", "interrupted", true, undefined], ["stopped", "interrupted", true, undefined], ["refused", "error", undefined, "opaque note"],
];
assert.deepEqual(settled(runtimeStoredHistory(SID, calls.map((record) => JSON.stringify(record)).join("\n"))).slice(0, 3), recorded);
// The result is written only when the session next runs, so the host settles a call nothing runs any more.
const hostCalls = (rows: object[], mayStillEnd?: (id: string) => boolean) => settled(mapHistoryMessages(rows, { expectedSessionId: SID, mayStillEnd }));
assert.deepEqual(hostCalls(calls, () => false), [...recorded, ["open", "interrupted", true, undefined]]);
assert.deepEqual(hostCalls(calls, (id) => id === "open").at(-1), ["open", "completed", undefined, undefined]);
const hidden = { type: "oversized_record", uuid: "big" };
assert.equal(hostCalls([call("open"), hidden], () => false)[0][1], "completed", "an unreadable record may hold the result");
console.log("cli-notices.test.ts: all assertions passed");
