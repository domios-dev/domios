import assert from "node:assert/strict";
import type { RuntimeContext } from "@codeterm/plugin-sdk";
import { runCompaction } from "../sdk-host/compaction.mjs";
import { runtimeReduce } from "../src/runtimeReduce";
import { cleanup, liveTurn, SID } from "./fixtures/live-turn";

const tick = () => new Promise((resolve) => setImmediate(resolve));
const t = await liveTurn();
await t.acceptUser();
const system = (subtype: string, fields: object = {}) => t.live.emit({ type: "system", subtype, ...fields });
const notices = () => t.events.filter((e) => e.method === "session/notice").map((e) => e.params.message);
const commands = () => t.events.filter((e) => e.method === "session/updated").at(-1)?.params.commands;

system("commands_changed", { commands: [{ name: "deploy", description: "Ship it" }] });
const init = { model: "m", permissionMode: "default", slash_commands: ["deploy", "new-skill"], mcp_servers: [{ name: "docs", status: "failed" }, { name: "mail", status: "needs-auth" }] };
system("init", init);
system("init", init);
await tick();
assert.deepEqual(commands(), [{ name: "deploy", description: "Ship it" }, { name: "new-skill" }]);
assert.equal(notices().length, 1, "a failed MCP server is named once, not with every turn");
assert.match(notices()[0], /docs/);
assert.doesNotMatch(notices()[0], /mail/);

system("local_command_output", { uuid: "out", content: "<local-command-stdout>All good</local-command-stdout>" });
system("informational", { level: "info", content: "transcript only" });
system("informational", { level: "warning", content: "Setting x is not valid" });
system("notification", { priority: "low", text: "tip" });
system("notification", { priority: "high", text: "Update needed" });
system("status", { status: "compacting" });
system("status", { status: "compacting" });
system("status", { status: null, compact_result: "failed", compact_error: "too little to compact" });
system("status", { status: "requesting", permissionMode: "acceptEdits" });
await tick();
const output = t.events.find((e) => e.method === "item/completed");
assert.deepEqual([output.params.item.type, output.params.item.content], ["local_command", "All good"]);
assert.deepEqual(notices().slice(1, 3), ["Setting x is not valid", "Update needed"]);
assert.match(notices()[3], /too little to compact/);
assert.equal(notices().length, 4);
const compacting = t.events.filter((e) => e.method === "turn/compacting");
assert.deepEqual(compacting.map((e) => e.params.compacting), [true, false]);
assert.equal(t.events.filter((e) => e.method === "session/updated").at(-1)!.params.permissionMode, "acceptEdits");

t.ownResult();
await t.turn;
// Claude reloads its commands between turns as well.
system("commands_changed", { commands: [{ name: "late" }] });
await tick();
assert.deepEqual(commands(), [{ name: "late" }]);
await t.mgr.close();

const ctx = { tabId: "tab", epoch: 1, bindingNonce: "n", threadId: SID, activeTurnId: "t1", claimedSends: [], threadParents: [], activeTurns: [] } as unknown as RuntimeContext;
const frames = [...compacting, t.events.find((e) => e.method === "session/notice")].map((e) => ({ kind: "notification", ...e }) as any);
assert.deepEqual(runtimeReduce(ctx, null, frames).events.filter((e: any) => e.kind !== "chatItem"), [
  { kind: "turnState", threadId: SID, turnId: "t1", state: "working", detail: "compacting" },
  { kind: "turnState", threadId: SID, turnId: "t1", state: "working" },
  { kind: "notice", threadId: SID, message: notices()[0] },
]);

// Compaction from the button says why it did not happen and emits no transcript rows.
const failedEvents: any[] = [];
const failed = runCompaction({
  sdk: { query: () => (async function* () {
    yield { type: "system", subtype: "status", session_id: SID, status: null, compact_result: "failed", compact_error: "Not enough messages to compact." };
    yield { type: "result", subtype: "success", is_error: false, session_id: SID };
  })() },
  session: { sessionId: SID, cwd: ".", allowedTools: [], disallowedTools: [] },
  executablePath: "claude", scopedEnv: {}, streamContext: { emit: (frame: any) => failedEvents.push(frame), secrets: [] }, isClosed: () => false,
  fail: (_code: number, message: string) => { throw new Error(message); },
} as any);
await assert.rejects(failed, /Not enough messages to compact\. Nothing was lost/);
assert.equal(failedEvents.filter((e) => e.method === "item/completed").length, 0);

// A successful RPC result can also follow a local command that never compacted.
for (const output of [null, "<local-command-stderr>Not enough messages to compact.</local-command-stderr>"]) {
  const events: any[] = [];
  await assert.rejects(runCompaction({
    sdk: { query: () => (async function* () {
      yield { type: "system", subtype: "compact_boundary", session_id: "other-session", compact_metadata: { post_tokens: 100 } };
      if (output) yield { type: "system", subtype: "local_command_output", session_id: SID, content: output };
      yield { type: "result", subtype: "success", is_error: false, session_id: SID };
    })() },
    session: { sessionId: SID, cwd: ".", allowedTools: [], disallowedTools: [] },
    executablePath: "claude", scopedEnv: {},
    streamContext: { emit: (frame: any) => events.push(frame), secrets: [] },
    isClosed: () => false,
    fail: (_code: number, message: string) => { throw new Error(message); },
    typed: true,
  } as any), output ? /Not enough messages to compact/ : /without confirming/);
  assert.deepEqual(events, []);
}

// Automatic or button compaction (typed: false) emits ONLY the context_compaction row, never a fake /compact user row.
const autoEvents: any[] = [];
await runCompaction({
  sdk: { query: () => (async function* () {
    yield { type: "system", subtype: "compact_boundary", uuid: "cmp-auto-1", session_id: SID, compact_metadata: { post_tokens: 400 } };
    yield { type: "user", isCompactSummary: true, session_id: SID, message: { role: "user", content: "Auto summary body." } };
    yield { type: "result", subtype: "success", is_error: false, session_id: SID };
  })() },
  session: { sessionId: SID, cwd: ".", allowedTools: [], disallowedTools: [] },
  executablePath: "claude", scopedEnv: {}, streamContext: { emit: (frame: any) => autoEvents.push(frame), secrets: [] }, isClosed: () => false,
  fail: (_code: number, message: string) => { throw new Error(message); },
} as any);
const autoItems = autoEvents.filter((e) => e.method === "item/completed").map((e) => e.params.item);
assert.equal(autoItems.length, 1);
assert.equal(autoItems[0].id, "cmp-auto-1");
assert.equal(autoItems[0].timelineMarker?.kind, "context_compaction");
assert.equal(autoItems[0].fromContext, "auto_compact");
assert.equal(autoItems[0].isCompactSummary, true);
assert.equal(autoItems[0].content, "Auto summary body.");

// Typed /compact emits the user's /compact row and one context_compaction row carrying the summary.
const okEvents: any[] = [];
await runCompaction({
  sdk: { query: () => (async function* () {
    yield { type: "system", subtype: "compact_boundary", uuid: "cmp-live-1", session_id: SID, compact_metadata: { post_tokens: 400 } };
    yield { type: "user", isCompactSummary: true, session_id: SID, message: { role: "user", content: "Live summary body." } };
    yield { type: "result", subtype: "success", is_error: false, session_id: SID };
  })() },
  session: { sessionId: SID, cwd: ".", allowedTools: [], disallowedTools: [] },
  executablePath: "claude", scopedEnv: {}, streamContext: { emit: (frame: any) => okEvents.push(frame), secrets: [] }, isClosed: () => false,
  fail: (_code: number, message: string) => { throw new Error(message); },
  typed: true,
} as any);
const compactItems = okEvents.filter((e) => e.method === "item/completed").map((e) => e.params.item);
assert.equal(compactItems.length, 2);
assert.equal(compactItems[0].type, "user");
assert.equal(compactItems[0].content, "/compact");
assert.equal(compactItems[1].id, "cmp-live-1");
assert.equal(compactItems[1].timelineMarker?.kind, "context_compaction");
assert.equal(compactItems[1].fromContext, undefined);
assert.equal(compactItems[1].isCompactSummary, true);
assert.equal(compactItems[1].content, "Live summary body.");

cleanup();
console.log("notices: ok");
