import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OWNER_ORIGIN, OWNER_SUBSCRIPTION_SCOPE, PINNED_SDK_VERSION } from "../sdk-host/environment.mjs";
import { RPC_ERROR } from "../sdk-host/protocol.mjs";
import { ClaudeSdkSessionManager } from "../sdk-host/sessionManager.mjs";
import { mapHistoryMessages } from "../sdk-host/messages.mjs";
import { runtimePlan, runtimeResponse } from "../src/runtime";
import { runtimeStoredHistory } from "../src/runtimeStoredHistory";
import { storeTranscript } from "./scripted-session";

const SOURCE_SID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CHILD_SID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const FOREIGN_SID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const DEFERRED_CHILD_SID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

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

function remapChildMessages(prefix: any[], childSid: string) {
  return prefix.map((entry, idx) => ({
    ...entry,
    uuid: `f0000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
    session_id: childSid,
  }));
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

    // 2. Explicit per-session capability reflects actual SDK support (non-claiming when getSessionMessages absent).
    const noHistoryMgr = new ClaudeSdkSessionManager({
      env: { DOMIOS_CLAUDE_EXECUTABLE: fakeCli, DOMIOS_RUNTIME_BILLING_METHOD: "api" },
      nodeVersion: "v22.14.0",
      sdkLoader: async () => ({
        version: PINNED_SDK_VERSION,
        module: {
          query: () => makeProbeQuery({ email: "api@example.test", apiKeySource: "user", tokenSource: "api_key" }),
        },
      }),
    });
    const noHistoryInit = await noHistoryMgr.handle("initialize", { cwd: tmpDir });
    assert.equal(noHistoryInit.sessionCapabilities.fork, true);
    assert.equal(noHistoryInit.sessionCapabilities.assistantCursorFork, false);
    const noHistoryRuntimeStep = runtimeResponse(
      { cwd: tmpDir, epoch: 1, bindingNonce: "n1", hostVersion: "1.24.3", threadParents: [], activeTurns: [], claimedSends: [] } as any,
      { kind: "initialize" } as any,
      null,
      { kind: "success", value: noHistoryInit },
    );
    assert.equal(noHistoryRuntimeStep.kind, "complete");
    assert.equal((noHistoryRuntimeStep as any).result.sessionCapabilities.assistantCursorFork, undefined);
    await noHistoryMgr.close();

    // 3. Eager verified cursor fork: A/B/C -> branch at B -> verify remapped prefix A/B, zero inference during fork,
    //    reload before D retains A/B only, then explicit send D produces A/B/D on child across reload while parent remains A/B/C.
    const storeA = new Map<string, any[]>([[SOURCE_SID, makeSessionMessagesABC()]]);
    const storeB = new Map<string, any[]>([
      [SOURCE_SID, [
        { type: "user", uuid: UUID_U_A, session_id: SOURCE_SID, parent_tool_use_id: null, message: { role: "user", content: "Foreign B Prompt" } },
      ]],
    ]);
    const forkCalls: Array<{ sourceId: string; opts: any }> = [];
    const queryCalls: Array<{ options: any }> = [];
    const liveNotifications: Array<{ method: string; params: any }> = [];
    let getSessionMessagesCalls = 0;
    let childForkBehavior: "prefix" | "leaked_c" | "truncated" | "same_id" | "foreign_sid" | "missing_child_sid" | "dup_uuid" = "prefix";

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

    const makeOwnerSdkLoader = () => async () => ({
      version: PINNED_SDK_VERSION,
      module: {
        getSessionMessages: async (sessionId: string) => {
          getSessionMessagesCalls += 1;
          const list = storeA.get(sessionId);
          return list ? list.map((m) => ({ ...m })) : [];
        },
        forkSession: async (sourceId: string, opts: any) => {
          forkCalls.push({ sourceId, opts });
          if (childForkBehavior === "same_id") return { sessionId: sourceId };
          const src = storeA.get(sourceId) || [];
          let sliced = src;
          if (opts?.upToMessageId) {
            const idx = src.findIndex((m) => m.uuid === opts.upToMessageId);
            assert.ok(idx >= 0);
            if (childForkBehavior === "prefix") sliced = src.slice(0, idx + 1);
            else if (childForkBehavior === "leaked_c") sliced = src;
            else if (childForkBehavior === "truncated") sliced = src.slice(0, 2);
            else sliced = src.slice(0, idx + 1);
          }
          const childMsgs = remapChildMessages(sliced, CHILD_SID);
          if (childForkBehavior === "foreign_sid") childMsgs[0].session_id = FOREIGN_SID;
          if (childForkBehavior === "missing_child_sid") delete (childMsgs[0] as any).session_id;
          if (childForkBehavior === "dup_uuid" && childMsgs.length >= 2) childMsgs[1].uuid = childMsgs[0].uuid;
          storeA.set(CHILD_SID, childMsgs);
          return { sessionId: CHILD_SID };
        },
        query: ({ prompt, options }: any) => {
          if (options?.persistSession === false) {
            return makeProbeQuery({ subscriptionType: "max", email: "owner@example.com" });
          }
          queryCalls.push({ options });
          return (async function* () {
            let userMsg: any = null;
            for await (const msg of prompt) {
              userMsg = msg;
              break;
            }
            const sid = options.resume;
            yield { type: "system", subtype: "init", session_id: sid, model: "claude-haiku-4-5", permissionMode: "default" };
            yield { type: "user", uuid: userMsg.uuid, session_id: sid, parent_tool_use_id: null, message: userMsg.message };
            const answerUuid = "60000000-0000-4000-8000-000000000001";
            yield {
              type: "assistant",
              uuid: answerUuid,
              session_id: sid,
              parent_tool_use_id: null,
              message: {
                id: "msg_d",
                role: "assistant",
                model: "claude-haiku-4-5",
                stop_reason: "end_turn",
                content: [{ type: "text", text: "Reply D" }],
              },
            };
            const cur = storeA.get(sid) || [];
            cur.push(
              { type: "user", uuid: userMsg.uuid, session_id: sid, parent_tool_use_id: null, message: userMsg.message },
              {
                type: "assistant", uuid: answerUuid, session_id: sid, parent_tool_use_id: null,
                message: { id: "msg_d", role: "assistant", model: "claude-haiku-4-5", stop_reason: "end_turn", content: [{ type: "text", text: "Reply D" }] },
              },
            );
            storeA.set(sid, cur);
            yield { type: "result", subtype: "success", is_error: false, session_id: sid };
          })();
        },
      },
    });

    const ownerEnv = {
      DOMIOS_CLAUDE_EXECUTABLE: fakeCli,
      DOMIOS_RUNTIME_ACCOUNT_ID: "acct-owner",
      DOMIOS_RUNTIME_INSTALLATION_ID: "inst-owner",
      DOMIOS_RUNTIME_LAUNCH_PROFILE: "work",
      CLAUDE_CONFIG_DIR: configDir,
      DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE: OWNER_SUBSCRIPTION_SCOPE,
    };

    const eagerMgr = new ClaudeSdkSessionManager({
      env: ownerEnv,
      nodeVersion: "v22.14.0",
      emit: (frame: any) => {
        if (frame?.method) liveNotifications.push({ method: frame.method, params: frame.params });
      },
      sdkLoader: makeOwnerSdkLoader(),
    });

    const eagerInit = await eagerMgr.handle("initialize", { cwd: tmpDir });
    assert.equal(eagerInit.sessionCapabilities.fork, true);
    assert.equal(eagerInit.sessionCapabilities.assistantCursorFork, true);

    // Pre-I/O refusal on missing or mismatched host-stamped scope fields (zero transcript reads or writes).
    const badScopes = [
      {},
      { ...ownerScope, expectedAccountId: undefined },
      { ...ownerScope, expectedInstallationId: undefined },
      { ...ownerScope, expectedLaunchProfile: undefined },
      { ...ownerScope, expectedConfigDir: undefined },
      { ...ownerScope, expectedInstallationId: null },
      { ...ownerScope, expectedLaunchProfile: null },
      { ...ownerScope, expectedConfigDir: null },
      { ...ownerScope, expectedAccountId: "acct-other" },
      { ...ownerScope, expectedInstallationId: "inst-other" },
      { ...ownerScope, expectedLaunchProfile: "personal" },
      { ...ownerScope, expectedConfigDir: foreignConfigDir },
    ];
    for (const bad of badScopes) {
      const payload: Record<string, unknown> = { sourceThreadId: SOURCE_SID, upToMessageId: UUID_A_B, cwd: tmpDir };
      for (const [k, v] of Object.entries(bad)) {
        if (v !== undefined) payload[k] = v;
      }
      await assert.rejects(
        () => eagerMgr.handle("session/fork", payload),
        (e: any) => e.rpcCode === RPC_ERROR.ACCOUNT_MISMATCH,
      );
    }
    assert.equal(getSessionMessagesCalls, 0, "scope mismatches must refuse before any transcript read");
    assert.equal(forkCalls.length, 0, "refused forks must never call sdk.forkSession");
    assert.equal(queryCalls.length, 0, "refused forks must never invoke inference");

    // Second account (acct-b / store-b) cannot fork acct-owner's cursor or read store-a.
    let foreignForkCalled = false;
    const acctBMgr = new ClaudeSdkSessionManager({
      env: {
        DOMIOS_CLAUDE_EXECUTABLE: fakeCli,
        DOMIOS_RUNTIME_ACCOUNT_ID: "acct-b",
        DOMIOS_RUNTIME_INSTALLATION_ID: "inst-owner",
        DOMIOS_RUNTIME_LAUNCH_PROFILE: "work",
        CLAUDE_CONFIG_DIR: foreignConfigDir,
        DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE: OWNER_SUBSCRIPTION_SCOPE,
      },
      nodeVersion: "v22.14.0",
      sdkLoader: async () => ({
        version: PINNED_SDK_VERSION,
        module: {
          getSessionMessages: async (sid: string) => storeB.get(sid) || [],
          forkSession: async () => {
            foreignForkCalled = true;
            return { sessionId: FOREIGN_SID };
          },
          query: () => makeProbeQuery({ subscriptionType: "max", email: "b@example.com" }),
        },
      }),
    });
    await acctBMgr.handle("initialize", { cwd: tmpDir });
    await assert.rejects(
      () => acctBMgr.handle("session/fork", { sourceThreadId: SOURCE_SID, upToMessageId: UUID_A_B, cwd: tmpDir, ...ownerScope }),
      (e: any) => e.rpcCode === RPC_ERROR.ACCOUNT_MISMATCH,
    );
    await assert.rejects(
      () => acctBMgr.handle("session/fork", {
        sourceThreadId: SOURCE_SID,
        upToMessageId: UUID_A_B,
        cwd: tmpDir,
        expectedAccountId: "acct-b",
        expectedInstallationId: "inst-owner",
        expectedLaunchProfile: "work",
        expectedConfigDir: foreignConfigDir,
      }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );
    assert.equal(foreignForkCalled, false, "second account must never write a fork");
    await acctBMgr.close();

    // Isolated account missing CLAUDE_CONFIG_DIR refuses before any I/O.
    const noConfigDirMgr = new ClaudeSdkSessionManager({
      env: {
        DOMIOS_CLAUDE_EXECUTABLE: fakeCli,
        DOMIOS_RUNTIME_ACCOUNT_ID: "acct-owner",
        DOMIOS_RUNTIME_BILLING_METHOD: "api",
      },
      nodeVersion: "v22.14.0",
      sdkLoader: async () => ({
        version: PINNED_SDK_VERSION,
        module: {
          getSessionMessages: async () => {
            throw new Error("must not read transcript without verified configDir");
          },
          forkSession: async () => {
            throw new Error("must not fork without verified configDir");
          },
          query: () => makeProbeQuery({ email: "api@example.test", apiKeySource: "user", tokenSource: "api_key" }),
        },
      }),
    });
    await noConfigDirMgr.handle("initialize", { cwd: tmpDir });
    await assert.rejects(
      () => noConfigDirMgr.handle("session/fork", {
        sourceThreadId: SOURCE_SID,
        upToMessageId: UUID_A_B,
        cwd: tmpDir,
        expectedAccountId: "acct-owner",
        expectedInstallationId: null,
        expectedLaunchProfile: null,
        expectedConfigDir: null,
      }),
      (e: any) => e.rpcCode === RPC_ERROR.ACCOUNT_MISMATCH,
    );
    await noConfigDirMgr.close();

    // Safe refusal BEFORE writes on missing cursor, non-UUID cursor, or user cursor.
    await assert.rejects(
      () => eagerMgr.handle("session/fork", { sourceThreadId: SOURCE_SID, upToMessageId: UUID_MISSING, cwd: tmpDir, ...ownerScope }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );
    await assert.rejects(
      () => eagerMgr.handle("session/fork", { sourceThreadId: SOURCE_SID, upToMessageId: "not-a-uuid", cwd: tmpDir, ...ownerScope }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );
    await assert.rejects(
      () => eagerMgr.handle("session/fork", { sourceThreadId: SOURCE_SID, upToMessageId: UUID_U_B, cwd: tmpDir, ...ownerScope }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );
    assert.equal(forkCalls.length, 0, "refused forks must never call sdk.forkSession");
    assert.equal(queryCalls.length, 0, "refused forks must never invoke inference");

    // Duplicate UUID, foreign session entry, compact summary, and interrupted tool loop all fail closed before forkSession.
    storeA.set(SOURCE_SID, [...makeSessionMessagesABC(), { ...makeSessionMessagesABC()[3] }]);
    await assert.rejects(
      () => eagerMgr.handle("session/fork", { sourceThreadId: SOURCE_SID, upToMessageId: UUID_A_B, cwd: tmpDir, ...ownerScope }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );
    storeA.set(SOURCE_SID, [
      ...makeSessionMessagesABC().slice(0, 4),
      { type: "assistant", uuid: UUID_A_C, session_id: FOREIGN_SID, parent_tool_use_id: null, message: { content: [{ type: "text", text: "foreign" }] } },
    ]);
    await assert.rejects(
      () => eagerMgr.handle("session/fork", { sourceThreadId: SOURCE_SID, upToMessageId: UUID_A_B, cwd: tmpDir, ...ownerScope }),
      (e: any) => e.rpcCode === RPC_ERROR.ACCOUNT_MISMATCH,
    );
    storeA.set(SOURCE_SID, [
      ...makeSessionMessagesABC().slice(0, 2),
      {
        type: "assistant", uuid: UUID_TOOL_A, session_id: SOURCE_SID, parent_tool_use_id: null,
        message: { id: "msg_loop", role: "assistant", content: [{ type: "text", text: "Checking" }] },
      },
      {
        type: "assistant", uuid: UUID_META_A, session_id: SOURCE_SID, parent_tool_use_id: null, is_meta: true,
        message: { id: "msg_meta_mid", role: "assistant", model: "claude-haiku-4-5", stop_reason: "end_turn", content: [{ type: "text", text: "transcript only" }] },
      },
      {
        type: "user", uuid: UUID_TOOL_RES, session_id: SOURCE_SID, parent_tool_use_id: null,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-9", content: "out" }] },
      },
      {
        type: "assistant", uuid: UUID_COMPACT, session_id: SOURCE_SID, parent_tool_use_id: null, isCompactSummary: true,
        message: { id: "msg_compact", role: "assistant", content: [{ type: "text", text: "Summary" }] },
      },
    ]);
    await assert.rejects(
      () => eagerMgr.handle("session/fork", { sourceThreadId: SOURCE_SID, upToMessageId: UUID_TOOL_A, cwd: tmpDir, ...ownerScope }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );
    await assert.rejects(
      () => eagerMgr.handle("session/fork", { sourceThreadId: SOURCE_SID, upToMessageId: UUID_META_A, cwd: tmpDir, ...ownerScope }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );
    await assert.rejects(
      () => eagerMgr.handle("session/fork", { sourceThreadId: SOURCE_SID, upToMessageId: UUID_COMPACT, cwd: tmpDir, ...ownerScope }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );
    // Standalone real-SDK snake_case is_meta assistant (matching session_id, native UUID, end_turn, ordinary text) rejects before fork.
    storeA.set(SOURCE_SID, [
      ...makeSessionMessagesABC().slice(0, 2),
      {
        type: "assistant", uuid: UUID_META_A, session_id: SOURCE_SID, parent_tool_use_id: null, is_meta: true,
        message: { id: "msg_meta_only", role: "assistant", model: "claude-haiku-4-5", stop_reason: "end_turn", content: [{ type: "text", text: "transcript only" }] },
      },
    ]);
    await assert.rejects(
      () => eagerMgr.handle("session/fork", { sourceThreadId: SOURCE_SID, upToMessageId: UUID_META_A, cwd: tmpDir, ...ownerScope }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );
    // Missing session_id on all source entries (or on target entry) fails closed with ACCOUNT_MISMATCH before forkSession.
    storeA.set(
      SOURCE_SID,
      makeSessionMessagesABC().map(({ session_id: _omitted, ...rest }) => rest),
    );
    await assert.rejects(
      () => eagerMgr.handle("session/fork", { sourceThreadId: SOURCE_SID, upToMessageId: UUID_A_B, cwd: tmpDir, ...ownerScope }),
      (e: any) => e.rpcCode === RPC_ERROR.ACCOUNT_MISMATCH,
    );
    const missingOneSid = makeSessionMessagesABC().map((entry) => ({ ...entry }));
    delete (missingOneSid[3] as any).session_id;
    storeA.set(SOURCE_SID, missingOneSid);
    await assert.rejects(
      () => eagerMgr.handle("session/fork", { sourceThreadId: SOURCE_SID, upToMessageId: UUID_A_B, cwd: tmpDir, ...ownerScope }),
      (e: any) => e.rpcCode === RPC_ERROR.ACCOUNT_MISMATCH,
    );
    assert.equal(forkCalls.length, 0);

    // Restore clean A/B/C source; verify misbehaving child outputs (leaked C, truncated, same ID, foreign/missing SID, dup UUID) are rejected.
    storeA.set(SOURCE_SID, makeSessionMessagesABC());
    for (const mode of ["leaked_c", "truncated", "same_id", "foreign_sid", "missing_child_sid", "dup_uuid"] as const) {
      childForkBehavior = mode;
      await assert.rejects(
        () => eagerMgr.handle("session/fork", { sourceThreadId: SOURCE_SID, upToMessageId: UUID_A_B, cwd: tmpDir, ...ownerScope }),
        (e: any) => mode === "missing_child_sid" || mode === "foreign_sid"
          ? e.rpcCode === RPC_ERROR.ACCOUNT_MISMATCH
          : Boolean(e),
      );
      assert.equal(eagerMgr.session, null, `failed child verification (${mode}) must not bind session`);
    }

    // Valid eager cursor fork at B succeeds with zero inference calls and distinct remapped child A/B.
    childForkBehavior = "prefix";
    const forkResult = await eagerMgr.handle("session/fork", {
      sourceThreadId: SOURCE_SID,
      upToMessageId: UUID_A_B,
      cwd: tmpDir,
      ...ownerScope,
    });
    assert.equal(forkResult.sourceThreadId, SOURCE_SID);
    assert.equal(forkResult.threadId, CHILD_SID);
    assert.equal(forkResult.turnId, UUID_A_B);
    assert.deepEqual(forkCalls.at(-1), { sourceId: SOURCE_SID, opts: { dir: tmpDir, upToMessageId: UUID_A_B } });
    assert.equal(queryCalls.length, 0, "eager cursor fork must not run extra model inference");

    // Simulated reload BEFORE send D: fresh session manager resumes CHILD_SID and reads ONLY A/B (never C).
    const reloadBeforeD = new ClaudeSdkSessionManager({
      env: ownerEnv,
      nodeVersion: "v22.14.0",
      sdkLoader: makeOwnerSdkLoader(),
    });
    await reloadBeforeD.handle("initialize", { cwd: tmpDir });
    storeTranscript(configDir, tmpDir, CHILD_SID, storeA.get(CHILD_SID)!);
    await reloadBeforeD.handle("session/resume", { threadId: CHILD_SID, cwd: tmpDir });
    const historyBeforeD = await reloadBeforeD.handle("session/history", { threadId: CHILD_SID });
    assert.deepEqual(
      historyBeforeD.items.filter((row: any) => row.type === "user" || row.type === "assistant").map((row: any) => row.content),
      ["Prompt A", "Reply A", "Prompt B", "Reply B"],
    );
    await reloadBeforeD.close();

    // Explicit send D on child continues from CHILD_SID once (no forkSession/resumeSessionAt) and emits verified live forkCursor.
    const turnD = await eagerMgr.handle("turn/start", { prompt: "Prompt D", sendId: "send-d", hostTurnOrigin: OWNER_ORIGIN });
    assert.equal(turnD.threadId, CHILD_SID);
    assert.equal(turnD.status, "completed");
    assert.equal(queryCalls.length, 1);
    assert.equal(queryCalls[0].options.resume, CHILD_SID);
    assert.equal(queryCalls[0].options.forkSession, undefined);
    assert.equal(queryCalls[0].options.resumeSessionAt, undefined);
    const liveReplyD = liveNotifications.find((n) => n.method === "item/completed" && n.params?.item?.id === "msg_d:text:0");
    assert.equal(liveReplyD?.params?.item?.forkCursor, "60000000-0000-4000-8000-000000000001");
    // Parent A/B/C remains completely unchanged; child holds A/B/D across reload.
    const reloadAfterD = new ClaudeSdkSessionManager({
      env: ownerEnv,
      nodeVersion: "v22.14.0",
      sdkLoader: makeOwnerSdkLoader(),
    });
    await reloadAfterD.handle("initialize", { cwd: tmpDir });
    storeTranscript(configDir, tmpDir, CHILD_SID, storeA.get(CHILD_SID)!);
    await reloadAfterD.handle("session/resume", { threadId: CHILD_SID, cwd: tmpDir });
    const historyAfterD = await reloadAfterD.handle("session/history", { threadId: CHILD_SID });
    assert.deepEqual(
      historyAfterD.items.filter((row: any) => row.type === "user" || row.type === "assistant").map((row: any) => row.content),
      ["Prompt A", "Reply A", "Prompt B", "Reply B", "Prompt D", "Reply D"],
    );
    await reloadAfterD.close();
    assert.equal(storeA.get(SOURCE_SID)!.length, 6);
    assert.equal(storeA.get(SOURCE_SID)![5].message.content[0].text, "Reply C");

    // Compaction before cursor B (with real SDK is_meta: true + isCompactSummary: true) still allows branching at B while excluding C.
    storeA.set(SOURCE_SID, [
      ...makeSessionMessagesABC().slice(0, 2),
      { type: "user", uuid: UUID_COMPACT, session_id: SOURCE_SID, parent_tool_use_id: null, isCompactSummary: true, is_meta: true, message: { role: "user", content: "Compacted summary" } },
      ...makeSessionMessagesABC().slice(2),
    ]);
    const compactedFork = await eagerMgr.handle("session/fork", {
      sourceThreadId: SOURCE_SID,
      upToMessageId: UUID_A_B,
      cwd: tmpDir,
      ...ownerScope,
    });
    assert.equal(compactedFork.threadId, CHILD_SID);
    assert.equal(storeA.get(CHILD_SID)!.length, 5);

    // Ordinary whole-session fork (no upToMessageId, turnId: "latest") remains intact.
    storeA.set(SOURCE_SID, makeSessionMessagesABC());
    const wholeFork = await eagerMgr.handle("session/fork", { sourceThreadId: SOURCE_SID, turnId: "latest", cwd: tmpDir });
    assert.equal(wholeFork.threadId, CHILD_SID);
    assert.deepEqual(forkCalls.at(-1), { sourceId: SOURCE_SID, opts: { dir: tmpDir } });
    await eagerMgr.close();

    // 4. Fail-closed eager-only cursor support when sdk.forkSession is absent:
    //    assistantCursorFork is false, cursor fork refuses before I/O, ordinary whole-session deferred fork stays intact.
    const deferredOpts: any[] = [];
    let deferredHistoryReads = 0;
    const noForkSessionMgr = new ClaudeSdkSessionManager({
      env: {
        DOMIOS_CLAUDE_EXECUTABLE: fakeCli,
        DOMIOS_RUNTIME_BILLING_METHOD: "api",
      },
      nodeVersion: "v22.14.0",
      sdkLoader: async () => ({
        version: PINNED_SDK_VERSION,
        module: {
          getSessionMessages: async (sid: string) => {
            deferredHistoryReads += 1;
            return sid === SOURCE_SID ? makeSessionMessagesABC() : [];
          },
          query: ({ prompt, options }: any) => {
            if (options?.persistSession === false) {
              return makeProbeQuery({ email: "api@example.test", apiKeySource: "user", tokenSource: "api_key" });
            }
            deferredOpts.push({ ...options });
            return (async function* () {
              let userMsg: any = null;
              for await (const msg of prompt) {
                userMsg = msg;
                break;
              }
              yield { type: "system", subtype: "init", session_id: DEFERRED_CHILD_SID, model: "claude-haiku-4-5" };
              yield { type: "user", uuid: userMsg.uuid, session_id: DEFERRED_CHILD_SID, parent_tool_use_id: null, message: userMsg.message };
              yield { type: "result", subtype: "success", is_error: false, session_id: DEFERRED_CHILD_SID };
            })();
          },
        },
      }),
    });
    const defInit = await noForkSessionMgr.handle("initialize", { cwd: tmpDir });
    assert.equal(defInit.sessionCapabilities.fork, true);
    assert.equal(defInit.sessionCapabilities.assistantCursorFork, false);
    // Default-scope mismatch check: non-null expectedConfigDir fails against null launch configDir.
    await assert.rejects(
      () => noForkSessionMgr.handle("session/fork", {
        sourceThreadId: SOURCE_SID,
        upToMessageId: UUID_A_B,
        cwd: tmpDir,
        expectedAccountId: "default",
        expectedInstallationId: null,
        expectedLaunchProfile: null,
        expectedConfigDir: configDir,
      }),
      (e: any) => e.rpcCode === RPC_ERROR.ACCOUNT_MISMATCH,
    );
    // Matching default scope still refuses cursor fork when sdk.forkSession is unavailable (zero transcript reads/writes).
    await assert.rejects(
      () => noForkSessionMgr.handle("session/fork", {
        sourceThreadId: SOURCE_SID,
        upToMessageId: UUID_A_B,
        cwd: tmpDir,
        expectedAccountId: "default",
        expectedInstallationId: null,
        expectedLaunchProfile: null,
        expectedConfigDir: null,
      }),
      (e: any) => e.rpcCode === RPC_ERROR.RUNTIME_UNAVAILABLE,
    );
    assert.equal(deferredHistoryReads, 0, "unavailable eager cursor fork must refuse before reading transcripts");
    assert.equal(noForkSessionMgr.session, null);
    // Ordinary whole-session deferred fork (turnId: "latest") still binds forkSession once on turn 1 and clears on turn 2.
    await noForkSessionMgr.handle("session/fork", { sourceThreadId: SOURCE_SID, turnId: "latest", cwd: tmpDir });
    await noForkSessionMgr.handle("turn/start", { prompt: "Whole-session turn 1", sendId: "def-1" });
    await noForkSessionMgr.handle("turn/start", { prompt: "Whole-session turn 2", sendId: "def-2" });
    assert.equal(deferredOpts.length, 2);
    assert.equal(deferredOpts[0].resume, SOURCE_SID);
    assert.equal(deferredOpts[0].forkSession, true);
    assert.equal(deferredOpts[0].resumeSessionAt, undefined);
    assert.equal(deferredOpts[1].resume, DEFERRED_CHILD_SID);
    assert.equal(deferredOpts[1].forkSession, undefined);
    assert.equal(deferredOpts[1].resumeSessionAt, undefined);
    await noForkSessionMgr.close();

    // 5. runtimePlan / runtimeResponse enforce native UUID for cursor forks and preserve whole-session "latest".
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
