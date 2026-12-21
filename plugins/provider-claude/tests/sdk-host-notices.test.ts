import assert from "node:assert/strict";
import { mock } from "node:test";
import type { RuntimeContext } from "@codeterm/plugin-sdk";
import { runCompaction } from "../sdk-host/compaction.mjs";
import { runtimeReduce } from "../src/runtimeReduce";
import { cleanup, liveTurn, SID, tmpDir } from "./fixtures/live-turn";
import { storeTranscript } from "./scripted-session";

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
  executablePath: "claude", scopedEnv: {}, streamContext: { emit: (frame: any) => failedEvents.push(frame), secrets: [] },
  fail: (_code: number, message: string) => { throw new Error(message); },
} as any);
await assert.rejects(failed, /Not enough messages to compact\. Nothing was lost/);
assert.equal(failedEvents.filter((e) => e.method === "item/completed").length, 0);

// A successful RPC result can also follow a local command that never compacted.
for (const result of [undefined, "Not enough messages to compact."]) {
  const events: any[] = [];
  let diagnostics: unknown;
  await assert.rejects(runCompaction({
    sdk: { query: () => (async function* () {
      yield { type: "system", subtype: "init", session_id: SID, slash_commands: ["compact"] };
      yield { type: "system", subtype: "compact_boundary", session_id: "other-session", compact_metadata: { post_tokens: 100 } };
      yield { type: "result", subtype: "success", is_error: false, session_id: SID, result };
    })() },
    session: { sessionId: SID, cwd: ".", allowedTools: [], disallowedTools: [] },
    executablePath: "claude", scopedEnv: {},
    streamContext: { emit: (frame: any) => events.push(frame), secrets: [] },
    fail: (_code: number, message: string, data: unknown) => { diagnostics = data; throw new Error(message); },
    typed: true,
  } as any), result ? /Not enough messages to compact/ : /without confirming/);
  assert.deepEqual(events, []);
  assert.deepEqual(diagnostics, {
    diagnostic: result ? "insufficient_history" : "result_without_boundary",
    compactAdmitted: true,
    compactCommandAdvertised: true,
    compactAssistantSeen: false,
    compactBoundarySeen: false,
  });
}

for (const resultFirst of [true, false]) {
  const result = { type: "result", subtype: "success", session_id: SID, result: "Command finished" };
  const refusal = {
    type: "system", subtype: "local_command_output", session_id: SID,
    content: "<local-command-stderr>A PreCompact hook declined the request.</local-command-stderr>",
  };
  await assert.rejects(runCompaction({
    sdk: { query: () => (async function* () {
      yield* (resultFirst ? [result, refusal] : [refusal, result]);
    })() },
    session: { sessionId: SID, cwd: tmpDir, allowedTools: [], disallowedTools: [] },
    executablePath: "claude",
    streamContext: { emit: () => assert.fail("A refusal must not publish compaction"), secrets: [] },
    fail: (_code: number, message: string) => { throw new Error(message); },
  } as any), /A PreCompact hook declined the request/);
}

// A frame arriving after the stamped wall-clock expiry loses even before the timer callback runs.
{
  let now = Date.now();
  const clock = mock.method(Date, "now", () => now);
  try {
    let release!: (boundary: object) => void;
    const boundary = new Promise((resolve) => { release = resolve; });
    const expiresAtMs = now + 5_000;
    const events: any[] = [];
    let signal!: AbortSignal;
    const refused = assert.rejects(runCompaction({
      sdk: { query: ({ options }: any) => {
        signal = options.abortController.signal;
        return (async function* () { yield await boundary; })();
      } },
      session: { sessionId: SID, cwd: tmpDir, allowedTools: [], disallowedTools: [] },
      executablePath: "claude",
      expiresAtMs,
      streamContext: { emit: (frame: any) => events.push(frame), secrets: [] },
      fail: (_code: number, message: string) => { throw new Error(message); },
      typed: true,
    } as any), /timed out/);
    now = expiresAtMs;
    release({ type: "system", subtype: "compact_boundary", session_id: SID, compact_metadata: { post_tokens: 100 } });
    await refused;
    assert.equal(signal.aborted, true);
    assert.deepEqual(events, []);
  } finally {
    clock.mock.restore();
  }
}

// A read and teardown which never settle must leave the request bounded by its deadline or session close.
for (const cancelledByClose of [false, true]) {
  const lifecycle = new AbortController();
  let reading!: () => void;
  const readStarted = new Promise<void>((resolve) => { reading = resolve; });
  let signal!: AbortSignal;
  let closes = 0;
  const events: any[] = [];
  const compact = runCompaction({
    sdk: { query: ({ options }: any) => {
      signal = options.abortController.signal;
      return {
        [Symbol.asyncIterator]() { return this; },
        next() { reading(); return new Promise(() => {}); },
        close() { closes++; return new Promise(() => {}); },
      };
    } },
    session: { sessionId: SID, cwd: tmpDir, allowedTools: [], disallowedTools: [] },
    executablePath: "claude", scopedEnv: {},
    streamContext: { emit: (frame: any) => events.push(frame), secrets: [] },
    lifecycle: lifecycle.signal,
    ...(cancelledByClose ? {} : { timeoutMs: 0 }),
    fail: (_code: number, message: string) => { throw new Error(message); },
  } as any);
  const refused = assert.rejects(compact, cancelledByClose ? /session closed or changed/ : /timed out/);
  await readStarted;
  if (cancelledByClose) lifecycle.abort();
  await refused;
  assert.equal(signal.aborted, true);
  assert.equal(closes, 1);
  assert.deepEqual(events, []);
}

const boundaryRecord = (uuid: string) => ({ type: "system", subtype: "compact_boundary", uuid });
const storedSummary = (content: string) => ({ type: "user", isCompactSummary: true, message: { role: "user", content } });
storeTranscript(tmpDir, tmpDir, SID, [
  boundaryRecord("cmp-auto-1"), storedSummary("Auto summary body."),
  boundaryRecord("cmp-live-1"),
  boundaryRecord("cmp-later"), storedSummary("Unrelated summary body."),
]);

// Automatic or button compaction (typed: false) emits ONLY the context_compaction row, never a fake /compact user row.
const autoEvents: any[] = [];
let completionSignal!: AbortSignal;
await runCompaction({
  sdk: { query: ({ options }: any) => {
    completionSignal = options.abortController.signal;
    return (async function* () {
      yield { type: "system", subtype: "compact_boundary", uuid: "cmp-auto-1", session_id: SID, compact_metadata: { post_tokens: 400 } };
      assert.fail("A confirmed boundary settles without reading again");
    })();
  } },
  session: { sessionId: SID, cwd: tmpDir, allowedTools: [], disallowedTools: [] },
  executablePath: "claude", scopedEnv: { CLAUDE_CONFIG_DIR: tmpDir },
  streamContext: { emit: (frame: any) => autoEvents.push(frame), secrets: [] },
  fail: (_code: number, message: string) => { throw new Error(message); },
} as any);
assert.equal(completionSignal.aborted, true);
assert.equal(autoEvents.find((e) => e.method === "context/updated")?.params.used_tokens, 400);
const autoItems = autoEvents.filter((e) => e.method === "item/completed").map((e) => e.params.item);
assert.equal(autoItems.length, 1);
assert.equal(autoItems[0].id, "cmp-auto-1");
assert.equal(autoItems[0].timelineMarker?.kind, "context_compaction");
assert.equal(autoItems[0].fromContext, "auto_compact");
assert.equal(autoItems[0].isCompactSummary, true);
assert.equal(autoItems[0].content, "Auto summary body.");

// Typed /compact emits the user's row and skips summaries from neighbouring boundaries.
const okEvents: any[] = [];
await runCompaction({
  sdk: { query: () => (async function* () {
    yield { ...storedSummary("Earlier streamed summary"), session_id: SID };
    yield { type: "system", subtype: "compact_boundary", uuid: "cmp-live-1", session_id: SID, compact_metadata: { post_tokens: 400 } };
  })() },
  session: { sessionId: SID, cwd: tmpDir, allowedTools: [], disallowedTools: [] },
  executablePath: "claude", scopedEnv: { CLAUDE_CONFIG_DIR: tmpDir },
  streamContext: { emit: (frame: any) => okEvents.push(frame), secrets: [] },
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
assert.equal(compactItems[1].isCompactSummary, undefined);
assert.equal(compactItems[1].content, "Context compacted");

cleanup();
console.log("notices: ok");
