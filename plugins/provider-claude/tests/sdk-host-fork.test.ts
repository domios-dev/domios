import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OWNER_SUBSCRIPTION_SCOPE, PINNED_SDK_VERSION } from "../sdk-host/environment.mjs";
import { copyTranscript } from "../sdk-host/forkTranscript.mjs";
import { RPC_ERROR } from "../sdk-host/protocol.mjs";
import { ClaudeSdkSessionManager } from "../sdk-host/sessionManager.mjs";
import { mapHistoryMessages } from "../sdk-host/messages.mjs";
import { runtimePlan, runtimeResponse } from "../src/runtime";
import { runtimeStoredHistory } from "../src/runtimeStoredHistory";
import { storeTranscript } from "./scripted-session";

const SOURCE_SID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CHILD_SID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const FOREIGN_SID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const UUID_U_A = "10000000-0000-4000-8000-000000000001";
const UUID_A_A = "10000000-0000-4000-8000-000000000002";
const UUID_U_B = "20000000-0000-4000-8000-000000000001";
const UUID_A_B = "20000000-0000-4000-8000-000000000002";
const UUID_U_C = "30000000-0000-4000-8000-000000000001";
const UUID_A_C = "30000000-0000-4000-8000-000000000002";
const UUID_MISSING = "99999999-9999-4999-8999-999999999999";
const UUID_TOOL_A = "40000000-0000-4000-8000-000000000001";
const UUID_TOOL_RES = "40000000-0000-4000-8000-000000000002";
const UUID_COMPACT = "50000000-0000-4000-8000-000000000001";
const UUID_META_A = "50000000-0000-4000-8000-000000000002";
const UUID_NO_SID_A = "50000000-0000-4000-8000-000000000003";

function makeProbeQuery(accountInfo: Record<string, unknown>) {
  const gen: any = (async function* () {})();
  gen.initializationResult = async () => ({ commands: [] });
  gen.accountInfo = async () => accountInfo;
  gen.supportedCommands = async () => [];
  gen.close = async () => {};
  return gen;
}

function makeSessionMessagesABC(sid = SOURCE_SID) {
  // Public @anthropic-ai/claude-agent-sdk SessionMessage shape only (no forkedFrom field).
  return [
    { type: "user", uuid: UUID_U_A, session_id: sid, parent_tool_use_id: null, message: { role: "user", content: "Prompt A" } },
    {
      type: "assistant", uuid: UUID_A_A, session_id: sid, parent_tool_use_id: null,
      message: { id: "msg_a", role: "assistant", model: "claude-haiku-4-5", stop_reason: "end_turn", content: [{ type: "text", text: "Reply A" }] },
    },
    { type: "user", uuid: UUID_U_B, session_id: sid, parent_tool_use_id: null, message: { role: "user", content: "Prompt B" } },
    {
      type: "assistant", uuid: UUID_A_B, session_id: sid, parent_tool_use_id: null,
      message: {
        id: "msg_b", role: "assistant", model: "claude-haiku-4-5", stop_reason: "end_turn",
        content: [{ type: "thinking", thinking: "Thinking B" }, { type: "text", text: "Reply B" }],
      },
    },
    { type: "user", uuid: UUID_U_C, session_id: sid, parent_tool_use_id: null, message: { role: "user", content: "Prompt C" } },
    {
      type: "assistant", uuid: UUID_A_C, session_id: sid, parent_tool_use_id: null,
      message: { id: "msg_c", role: "assistant", model: "claude-haiku-4-5", stop_reason: "end_turn", content: [{ type: "text", text: "Reply C" }] },
    },
  ];
}

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-fork-host-"));
  const fakeCli = path.join(tmpDir, process.platform === "win32" ? "claude.cmd" : "claude");
  fs.writeFileSync(fakeCli, "echo ok\n");
  fs.chmodSync(fakeCli, 0o755);

  try {
    // 1. History mapping attaches forkCursor ONLY to complete own-session root assistant text blocks.
    const historyMixed = [
      ...makeSessionMessagesABC(),
      {
        type: "assistant", uuid: UUID_TOOL_A, session_id: SOURCE_SID, parent_tool_use_id: null,
        message: {
          id: "msg_tool", role: "assistant", model: "claude-haiku-4-5", stop_reason: "tool_use",
          content: [{ type: "text", text: "Running tool" }, { type: "tool_use", id: "tu-1", name: "Bash", input: { command: "pwd" } }],
        },
      },
      {
        type: "user", uuid: UUID_TOOL_RES, session_id: SOURCE_SID, parent_tool_use_id: null,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-1", content: "/tmp" }] },
      },
      {
        // Real SDK 0.3.321 projection of isVisibleInTranscriptOnly: true -> snake_case is_meta: true only.
        type: "assistant", uuid: UUID_META_A, session_id: SOURCE_SID, parent_tool_use_id: null, is_meta: true,
        message: { id: "msg_meta", role: "assistant", model: "claude-haiku-4-5", stop_reason: "end_turn", content: [{ type: "text", text: "transcript only" }] },
      },
      {
        // Missing session_id must never receive a forkCursor.
        type: "assistant", uuid: UUID_NO_SID_A, parent_tool_use_id: null,
        message: { id: "msg_no_sid", role: "assistant", model: "claude-haiku-4-5", stop_reason: "end_turn", content: [{ type: "text", text: "unowned reply" }] },
      },
    ];
    const mappedRoot = mapHistoryMessages(historyMixed, { isSubagent: false, expectedSessionId: SOURCE_SID });
    const cursorsById = new Map(mappedRoot.filter((r: any) => r.forkCursor).map((r: any) => [r.id, r.forkCursor]));
    assert.deepEqual([...cursorsById.entries()], [
      ["msg_a:text:0", UUID_A_A],
      ["msg_b:text:1", UUID_A_B],
      ["msg_c:text:0", UUID_A_C],
    ]);
    assert.equal(mappedRoot.find((r: any) => r.id === "msg_b:thinking:0")?.forkCursor, undefined);
    assert.equal(mappedRoot.find((r: any) => r.id === "msg_tool:text:0")?.forkCursor, undefined);
    assert.equal(mappedRoot.find((r: any) => r.id === "msg_meta:text:0")?.forkCursor, undefined);
    assert.equal(mappedRoot.find((r: any) => r.id === "msg_no_sid:text:0")?.forkCursor, undefined);
    // Stored history raw/projected metadata parity: rejects isVisibleInTranscriptOnly, is_meta, and missing sessionId.
    const storedRecordsJsonl = [
      ...makeSessionMessagesABC().map((entry) => JSON.stringify(entry)),
      JSON.stringify({
        type: "assistant", uuid: UUID_META_A, sessionId: SOURCE_SID, parent_tool_use_id: null, isVisibleInTranscriptOnly: true,
        message: { id: "msg_raw_tx", role: "assistant", model: "claude-haiku-4-5", stop_reason: "end_turn", content: [{ type: "text", text: "raw transcript only" }] },
      }),
      JSON.stringify({
        type: "assistant", uuid: "50000000-0000-4000-8000-000000000004", session_id: SOURCE_SID, parent_tool_use_id: null, is_meta: true,
        message: { id: "msg_snake_meta", role: "assistant", model: "claude-haiku-4-5", stop_reason: "end_turn", content: [{ type: "text", text: "snake meta" }] },
      }),
      JSON.stringify({
        type: "assistant", uuid: UUID_NO_SID_A, parent_tool_use_id: null,
        message: { id: "msg_stored_no_sid", role: "assistant", model: "claude-haiku-4-5", stop_reason: "end_turn", content: [{ type: "text", text: "missing sid" }] },
      }),
    ].join("\n");
    const storedRows = runtimeStoredHistory(SOURCE_SID, storedRecordsJsonl);
    const storedCursors = new Map(storedRows.filter((r: any) => r.forkCursor).map((r: any) => [r.id, r.forkCursor]));
    assert.deepEqual([...storedCursors.entries()], [
      ["msg_a:text:0", UUID_A_A],
      ["msg_b:text:1", UUID_A_B],
      ["msg_c:text:0", UUID_A_C],
    ]);
    assert.equal(storedRows.find((r: any) => r.id === "msg_raw_tx:text:0")?.forkCursor, undefined);
    assert.equal(storedRows.find((r: any) => r.id === "msg_stored_no_sid:text:0")?.forkCursor, undefined);
    // Subagent history never exposes forkCursor.
    const mappedSub = mapHistoryMessages(makeSessionMessagesABC(), { isSubagent: true, expectedSessionId: SOURCE_SID });
    assert.equal(mappedSub.some((r: any) => Boolean(r.forkCursor)), false);

    // 2. A cursor fork checks scope and fork point first, then writes a new session up to that point.
    const configDir = path.join(tmpDir, "acct-owner-config");
    const foreignConfigDir = path.join(tmpDir, "acct-b-config");
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(foreignConfigDir, { recursive: true });
    const ownerScope = {
      expectedAccountId: "acct-owner",
      expectedInstallationId: "inst-owner",
      expectedLaunchProfile: "work",
      expectedConfigDir: configDir,
    };
    const ownerEnv = {
      DOMIOS_CLAUDE_EXECUTABLE: fakeCli,
      DOMIOS_RUNTIME_ACCOUNT_ID: "acct-owner",
      DOMIOS_RUNTIME_INSTALLATION_ID: "inst-owner",
      DOMIOS_RUNTIME_LAUNCH_PROFILE: "work",
      CLAUDE_CONFIG_DIR: configDir,
      DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE: OWNER_SUBSCRIPTION_SCOPE,
    };
    const queries: any[] = [];
    const initialized = async (env: Record<string, string>) => {
      const mgr = new ClaudeSdkSessionManager({
        env,
        nodeVersion: "v22.14.0",
        sdkLoader: async () => ({
          version: PINNED_SDK_VERSION,
          module: {
            query: ({ options }: any) => {
              if (options?.persistSession !== false) queries.push(options);
              return makeProbeQuery({ subscriptionType: "max", email: "owner@example.com" });
            },
          },
        }),
      });
      return { mgr, init: await mgr.handle("initialize", { cwd: tmpDir }) };
    };
    const { mgr: owner, init } = await initialized(ownerEnv);
    assert.equal(init.sessionCapabilities.fork, true);
    assert.equal(init.sessionCapabilities.assistantCursorFork, true);

    const linked = (records: any[]) => records.map((record, index) => ({ parentUuid: records[index - 1]?.uuid ?? null, ...record }));
    const store = (records: any[]) => storeTranscript(configDir, tmpDir, SOURCE_SID, records);
    const sourceFile = store(linked(makeSessionMessagesABC()));
    const folder = path.dirname(sourceFile);
    const read = (sid: string): any[] => fs.readFileSync(path.join(folder, `${sid}.jsonl`), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const messages = (sid: string) => read(sid).filter((record) => ["user", "assistant", "system"].includes(record.type));
    const fork = (extra: any = {}, mgr = owner) => mgr.handle("session/fork", {
      sourceThreadId: SOURCE_SID, upToMessageId: UUID_A_B, cwd: tmpDir, ...ownerScope, ...extra,
    });
    const refused = async (code: number, extra: any = {}, mgr = owner) => {
      await assert.rejects(() => fork(extra, mgr), (e: any) => e.rpcCode === code);
      assert.equal(mgr.session, null, "a refused fork binds no session");
      assert.deepEqual(fs.readdirSync(folder), [path.basename(sourceFile)], "a refused fork leaves no file");
    };

    for (const key of Object.keys(ownerScope)) await refused(RPC_ERROR.ACCOUNT_MISMATCH, { [key]: undefined });
    for (const bad of [
      { expectedInstallationId: null },
      { expectedLaunchProfile: null },
      { expectedConfigDir: null },
      { expectedAccountId: "acct-other" },
      { expectedInstallationId: "inst-other" },
      { expectedLaunchProfile: "personal" },
      { expectedConfigDir: foreignConfigDir },
    ]) await refused(RPC_ERROR.ACCOUNT_MISMATCH, bad);

    // Another account neither passes the owner's scope nor finds the session in its own store.
    const other = await initialized({ ...ownerEnv, DOMIOS_RUNTIME_ACCOUNT_ID: "acct-b", CLAUDE_CONFIG_DIR: foreignConfigDir });
    await refused(RPC_ERROR.ACCOUNT_MISMATCH, {}, other.mgr);
    await refused(RPC_ERROR.RUNTIME_UNAVAILABLE, { expectedAccountId: "acct-b", expectedConfigDir: foreignConfigDir }, other.mgr);
    await other.mgr.close();

    for (const upToMessageId of [UUID_MISSING, "not-a-uuid", UUID_U_B]) await refused(RPC_ERROR.INVALID_PARAMS, { upToMessageId });

    const base = makeSessionMessagesABC();
    const assistant = (uuid: string, id: string, extra: any = {}) => ({
      type: "assistant", uuid, session_id: SOURCE_SID,
      message: { id, role: "assistant", model: "claude-haiku-4-5", stop_reason: "end_turn", content: [{ type: "text", text: id }] }, ...extra,
    });
    const toolResult = {
      type: "user", uuid: UUID_TOOL_RES, session_id: SOURCE_SID,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-9", content: "out" }] },
    };
    const toolCall = assistant("50000000-0000-4000-8000-000000000009", "msg_loop", {
      message: { id: "msg_loop", role: "assistant", content: [{ type: "tool_use", id: "tu-9", name: "Bash", input: {} }] },
    });
    const unowned = { ...base[3] } as any;
    delete unowned.session_id;
    const badSources: Array<[number, string, any[]]> = [
      [RPC_ERROR.INVALID_PARAMS, UUID_A_B, [...base, base[3]]],
      [RPC_ERROR.ACCOUNT_MISMATCH, UUID_A_B, [...base.slice(0, 4), { ...base[5], session_id: FOREIGN_SID }]],
      [RPC_ERROR.ACCOUNT_MISMATCH, UUID_A_B, [...base.slice(0, 3), unowned, ...base.slice(4)]],
      [RPC_ERROR.INVALID_PARAMS, UUID_TOOL_A, [...base.slice(0, 2), assistant(UUID_TOOL_A, "msg_loop"), assistant(UUID_META_A, "m", { is_meta: true }), toolResult]],
      [RPC_ERROR.INVALID_PARAMS, UUID_TOOL_A, [...base.slice(0, 2), assistant(UUID_TOOL_A, "msg_loop"), toolCall, toolResult]],
      [RPC_ERROR.INVALID_PARAMS, UUID_TOOL_A, [...base.slice(0, 2), toolCall, toolResult, assistant(UUID_TOOL_A, "msg_loop")]],
      [RPC_ERROR.INVALID_PARAMS, UUID_META_A, [...base.slice(0, 2), assistant(UUID_META_A, "msg_meta", { is_meta: true })]],
      [RPC_ERROR.INVALID_PARAMS, UUID_COMPACT, [...base.slice(0, 2), assistant(UUID_COMPACT, "msg_sum", { isCompactSummary: true })]],
    ];
    for (const [code, upToMessageId, records] of badSources) {
      store(linked(records));
      await refused(code, { upToMessageId });
    }

    // The child holds exactly the messages up to the fork point, under its own session id, links intact.
    store([
      { type: "ai-title", sessionId: SOURCE_SID, aiTitle: "opaque title" },
      ...linked(base),
      { type: "content-replacement", sessionId: SOURCE_SID, replacements: ["opaque"] },
      { type: "last-prompt", sessionId: SOURCE_SID, leafUuid: UUID_A_C },
    ]);
    const before = fs.readFileSync(sourceFile, "utf8");
    const forked = await fork();
    assert.deepEqual([forked.sourceThreadId, forked.turnId], [SOURCE_SID, UUID_A_B]);
    assert.notEqual(forked.threadId, SOURCE_SID);
    assert.equal(fs.readFileSync(sourceFile, "utf8"), before);
    assert.deepEqual(fs.readdirSync(folder).sort(), [SOURCE_SID, forked.threadId].map((sid) => `${sid}.jsonl`).sort());
    const child = read(forked.threadId);
    assert.ok(child.every((record) => record.sessionId === forked.threadId));
    assert.deepEqual(
      messages(forked.threadId).map(({ uuid, parentUuid, message }) => ({ uuid, parentUuid, message })),
      linked(base).slice(0, 4).map(({ uuid, parentUuid, message }: any) => ({ uuid, parentUuid, message })),
    );
    assert.deepEqual(child.slice(4).map((record) => [record.type, record.replacements ?? record.customTitle]), [
      ["content-replacement", ["opaque"]], ["custom-title", "opaque title (fork)"],
    ]);
    const history = await owner.handle("session/history", { threadId: forked.threadId });
    assert.deepEqual(
      history.items.filter((row: any) => row.type === "user" || row.type === "assistant").map((row: any) => row.content),
      ["Prompt A", "Reply A", "Prompt B", "Reply B"],
    );
    const again = await fork({ sourceThreadId: forked.threadId });
    assert.deepEqual(messages(again.threadId).map((r) => r.uuid), messages(forked.threadId).map((r) => r.uuid), "a fork can be forked");
    const whole = await owner.handle("session/fork", { sourceThreadId: SOURCE_SID, turnId: "latest", cwd: tmpDir });
    assert.equal(messages(whole.threadId).length, 6);
    assert.equal(whole.turnId, "latest");

    // A compaction the conversation went through is copied; one left by an abandoned branch is not.
    const boundary = (uuid: string, extra: any = {}) => ({ type: "system", subtype: "compact_boundary", uuid, parentUuid: null, sessionId: SOURCE_SID, ...extra });
    const summary = (uuid: string, parentUuid: string) => ({
      type: "user", uuid, parentUuid, sessionId: SOURCE_SID, isCompactSummary: true, message: { role: "user", content: "opaque" },
    });
    const [b1, s1] = ["70000000-0000-4000-8000-000000000001", "70000000-0000-4000-8000-000000000002"];
    const [first, second] = [linked(base).slice(0, 2), linked(base).slice(2, 4)];
    const compactions: Array<[boolean, any[]]> = [
      [true, [...first, boundary(b1), summary(s1, b1), { ...second[0], parentUuid: s1 }, second[1]]],
      [true, [...first, boundary(b1, { compactMetadata: { preservedMessages: { anchorUuid: s1, uuids: [UUID_A_A] } } }), summary(s1, b1), ...second]],
      [false, [...first, boundary(b1), summary(s1, b1), ...second]],
      [true, [...first, boundary(b1), summary(s1, b1), { ...second[0], parentUuid: UUID_MISSING }, second[1]]],
    ];
    for (const [kept, records] of compactions) {
      store(records);
      const ids = messages((await fork()).threadId).map((record) => record.uuid);
      assert.deepEqual(ids, records.map((record) => record.uuid).filter((uuid) => kept || (uuid !== b1 && uuid !== s1)));
    }
    // A copy that cannot finish leaves nothing behind.
    const copies = fs.readdirSync(folder).length;
    await assert.rejects(
      () => copyTranscript(ownerEnv, { cwd: tmpDir, sourceId: SOURCE_SID, childId: CHILD_SID, timeLimitMs: -1 }),
      (e: any) => e.reason === "too_slow",
    );
    assert.equal(fs.readdirSync(folder).length, copies);

    // The next fork removes the copy a killed host left a day ago, and nothing else.
    const dayOld = new Date(Date.now() - 25 * 60 * 60 * 1000);
    const abandoned = `${UUID_MISSING}.jsonl.partial`;
    const fresh = `${FOREIGN_SID}.jsonl.partial`;
    const strangers = [`${UUID_MISSING}.jsonl.partial.bak`, "notes.jsonl.partial", `${UUID_MISSING}.partial`];
    for (const name of [abandoned, fresh, ...strangers]) fs.writeFileSync(path.join(folder, name), "x");
    for (const name of [abandoned, ...strangers]) fs.utimesSync(path.join(folder, name), dayOld, dayOld);
    await assert.rejects(() => copyTranscript(ownerEnv, { cwd: tmpDir, sourceId: SOURCE_SID, childId: CHILD_SID, timeLimitMs: -1 }));
    const left = fs.readdirSync(folder);
    assert.ok(!left.includes(abandoned));
    for (const name of [fresh, ...strangers]) assert.ok(left.includes(name), name);
    for (const name of [fresh, ...strangers]) fs.rmSync(path.join(folder, name));
    assert.equal(queries.length, 0, "a fork runs no inference");
    await owner.close();

    // An isolated account without a verified config directory is refused.
    const { mgr: noConfigDir } = await initialized({
      DOMIOS_CLAUDE_EXECUTABLE: fakeCli, DOMIOS_RUNTIME_ACCOUNT_ID: "acct-owner", DOMIOS_RUNTIME_BILLING_METHOD: "api",
    });
    await assert.rejects(
      () => fork({ expectedInstallationId: null, expectedLaunchProfile: null, expectedConfigDir: null }, noConfigDir),
      (e: any) => e.rpcCode === RPC_ERROR.ACCOUNT_MISMATCH,
    );
    await noConfigDir.close();

    // 3. runtimePlan / runtimeResponse enforce native UUID for cursor forks and preserve whole-session "latest".
    const unboundCtx: any = { cwd: tmpDir, epoch: 1, bindingNonce: "n1", hostVersion: "1.24.3", threadParents: [], activeTurns: [], claimedSends: [] };
    const cursorPlan = runtimePlan(unboundCtx, { kind: "forkThread", sourceThreadId: SOURCE_SID, turnId: UUID_A_B } as any);
    assert.deepEqual((cursorPlan.action as any).call.params, {
      sessionId: SOURCE_SID,
      sourceThreadId: SOURCE_SID,
      turnId: UUID_A_B,
      upToMessageId: UUID_A_B,
      cwd: tmpDir,
    });
    const wholePlan = runtimePlan(unboundCtx, { kind: "forkThread", sourceThreadId: SOURCE_SID, turnId: "latest" } as any);
    assert.equal((wholePlan.action as any).call.params.upToMessageId, undefined);
    assert.throws(
      () => runtimePlan(unboundCtx, { kind: "forkThread", sourceThreadId: SOURCE_SID, turnId: "synthetic:turn:1" } as any),
      (e: any) => e?.code === "invalid_schema",
    );
    const badTurnReply = runtimeResponse(
      unboundCtx,
      { kind: "forkThread", sourceThreadId: SOURCE_SID, turnId: UUID_A_B } as any,
      null,
      { kind: "success", value: { sourceThreadId: SOURCE_SID, threadId: CHILD_SID, turnId: UUID_A_C } },
    );
    assert.equal(badTurnReply.kind, "refused");
    assert.equal((badTurnReply as any).reason.code, "binding_mismatch");
    const missingSourceReply = runtimeResponse(
      unboundCtx,
      { kind: "forkThread", sourceThreadId: SOURCE_SID, turnId: UUID_A_B } as any,
      null,
      { kind: "success", value: { threadId: CHILD_SID, turnId: UUID_A_B } },
    );
    assert.equal(missingSourceReply.kind, "refused");
    assert.equal((missingSourceReply as any).reason.code, "binding_mismatch");

    console.log("Claude SDK host fork cursor tests passed");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
