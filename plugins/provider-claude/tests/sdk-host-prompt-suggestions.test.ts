import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DIRECT_LOCAL_OWNER_ORIGIN, PINNED_SDK_VERSION } from "../sdk-host/environment.mjs";
import { ClaudeSdkSessionManager } from "../sdk-host/sessionManager.mjs";

function makeProbeQuery(accountInfo: any) {
  const gen: any = (async function* () {})();
  gen.initializationResult = async () => ({ commands: [] });
  gen.accountInfo = async () => accountInfo;
  gen.supportedCommands = async () => [];
  gen.close = async () => {};
  return gen;
}

function defer<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

interface FakeQueryHandle {
  options: any;
  receivedUsers: any[];
  interrupted: number;
  closed: boolean;
  onClose: ReturnType<typeof defer>;
  pushIdle: (msg: any) => void;
  endStream: () => void;
}

function createInteractiveQueryHarness({
  sid,
  onTurn,
}: {
  sid: string;
  onTurn: (turnIndex: number, userMsg: any, ctx: { emit: (m: any) => void; options: any; queryIndex: number }) => Promise<void>;
}) {
  const queries: FakeQueryHandle[] = [];
  const sdkLoader = async () => ({
    version: PINNED_SDK_VERSION,
    module: {
      query: ({ prompt, options }: any) => {
        if (options.persistSession === false) {
          return makeProbeQuery({ email: "api@example.test", apiKeySource: "user", tokenSource: "api_key" });
        }
        const queryIndex = queries.length;
        const outQueue: any[] = [];
        let wake: (() => void) | null = null;
        let ended = false;
        const notify = () => { const fn = wake; wake = null; fn?.(); };
        const emitOut = (msg: any) => { if (!ended) { outQueue.push(msg); notify(); } };
        const endStream = () => { if (!ended) { ended = true; notify(); } };
        const handle: FakeQueryHandle = {
          options,
          receivedUsers: [],
          interrupted: 0,
          closed: false,
          onClose: defer(),
          pushIdle: emitOut,
          endStream,
        };
        queries.push(handle);

        void (async () => {
          let turnIdx = 0;
          try {
            for await (const userMsg of prompt) {
              handle.receivedUsers.push(userMsg);
              turnIdx += 1;
              if (turnIdx === 1) emitOut({ type: "system", subtype: "init", session_id: sid });
              emitOut({
                type: "user",
                isReplay: true,
                uuid: userMsg.uuid,
                session_id: sid,
                parent_tool_use_id: null,
                message: userMsg.message,
              });
              await onTurn(turnIdx, userMsg, { emit: emitOut, options, queryIndex });
              if (handle.closed) break;
            }
          } finally {
            endStream();
          }
        })();

        const gen: any = (async function* () {
          while (true) {
            if (outQueue.length > 0) {
              yield outQueue.shift();
              continue;
            }
            if (ended) return;
            await new Promise<void>((resolve) => {
              if (outQueue.length > 0 || ended) { resolve(); return; }
              wake = resolve;
            });
          }
        })();
        gen.close = async () => { handle.closed = true; endStream(); handle.onClose.resolve(); };
        gen.interrupt = async () => { handle.interrupted += 1; };
        gen.setModel = async () => {};
        gen.setPermissionMode = async () => {};
        return gen;
      },
    },
  });
  return { queries, sdkLoader };
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "domios-claude-reusable-"));
const fakeClaudeBin = path.join(tmpDir, process.platform === "win32" ? "claude.exe" : "claude");
fs.writeFileSync(fakeClaudeBin, "#!/bin/sh\n");
if (process.platform !== "win32") fs.chmodSync(fakeClaudeBin, 0o755);

try {
  const sid = "44444444-5555-4666-8777-888888888888";

  // 1. Two compatible interactive turns reuse ONE owned sdk.query(), no replay, tool handlers rebind per turn,
  //    turn 2 receives native suggestion with mismatch tracking, and late frames after timeout are rejected.
  {
    const evs: any[] = [];
    let waitHint = defer();
    let waitDiagLate = defer();
    let waitTimeoutDiag = defer();
    const harness = createInteractiveQueryHarness({
      sid,
      onTurn: async (turnIdx, _user, { emit, options }) => {
        const perm = await options.canUseTool("Bash", { command: `cmd-${turnIdx}` }, { toolUseID: `tu-${turnIdx}` });
        assert.equal(perm.behavior, "allow");
        emit({ id: `a-${turnIdx}`, text: `Reply ${turnIdx}`, session_id: sid });
        emit({ type: "result", subtype: "success", is_error: false, session_id: sid });
      },
    });
    const mgr = new ClaudeSdkSessionManager({
      env: { DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin, HOME: "/home/owner", DOMIOS_RUNTIME_BILLING_METHOD: "api" },
      nodeVersion: "v22.14.0",
      suggestionTailTimeoutMs: 40,
      idleQueryTtlMs: 5_000,
      emit: (msg: any) => {
        evs.push(msg);
        if (msg.method === "permission/request") {
          mgr.resolveControlResponse(msg.id, { behavior: "allow", updatedInput: msg.params.input }, null);
        }
        if (msg.method === "prompt/suggestion") waitHint.resolve();
        if (msg.method === "prompt/suggestionDiagnostic" && msg.params?.outcome === "timeout") waitTimeoutDiag.resolve();
        if (msg.method === "prompt/suggestionDiagnostic" && msg.params?.outcome === "rejected_late") waitDiagLate.resolve();
      },
      sdkLoader: harness.sdkLoader,
    });
    await mgr.handle("initialize", { cwd: tmpDir });
    await mgr.handle("session/start", { cwd: tmpDir, model: "haiku" });

    // Turn 1 (fresh query, no hint emitted -> times out; idle canUseTool denies).
    const t1 = await mgr.handle("turn/start", {
      prompt: "first message",
      sendId: "s-1",
      promptSuggestions: true,
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      hostSuggestionDiagnostics: true,
    });
    assert.equal(harness.queries.length, 1);
    assert.equal(harness.queries[0].receivedUsers.length, 1);
    const idleDeny = await harness.queries[0].options.canUseTool("Bash", { command: "idle" }, {});
    assert.equal(idleDeny.behavior, "deny");
    await waitTimeoutDiag.promise;

    // Late frame arriving after timeout is dropped and recorded as rejected_late / idle_late.
    harness.queries[0].pushIdle({ type: "prompt_suggestion", session_id: sid, suggestion: "Too late for t1" });
    await waitDiagLate.promise;
    assert.equal(evs.filter((e) => e.method === "prompt/suggestion").length, 0);

    // Turn 2 (compatible interactive turn -> reuses SAME sdk.query(), sendCount=2, fresh tool handler turnId).
    const t2 = await mgr.handle("turn/start", {
      prompt: "second message",
      sendId: "s-2",
      promptSuggestions: true,
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      hostSuggestionDiagnostics: true,
    });
    assert.equal(harness.queries.length, 1);
    assert.equal(harness.queries[0].receivedUsers.length, 2);
    assert.equal(harness.queries[0].receivedUsers[0].message.content[0].text, "first message");
    assert.equal(harness.queries[0].receivedUsers[1].message.content[0].text, "second message");
    const permTurnIds = evs.filter((e) => e.method === "permission/request").map((e) => e.params.turnId);
    assert.deepEqual(permTurnIds, [t1.turnId, t2.turnId]);

    // Foreign frame increments mismatchCount without emitting; own frame emits once; duplicate is ignored.
    harness.queries[0].pushIdle({ type: "prompt_suggestion", session_id: "99999999-9999-4999-8999-999999999999", suggestion: "Foreign" });
    harness.queries[0].pushIdle({ type: "prompt_suggestion", session_id: sid, suggestion: "Run focused suite" });
    harness.queries[0].pushIdle({ type: "prompt_suggestion", session_id: sid, suggestion: "Duplicate dropped" });
    await waitHint.promise;
    const hints = evs.filter((e) => e.method === "prompt/suggestion");
    assert.equal(hints.length, 1);
    assert.deepEqual(hints[0].params, { threadId: sid, turnId: t2.turnId, suggestion: "Run focused suite" });

    const queryDiags = evs.filter((e) => e.method === "prompt/suggestionDiagnostic" && e.params.stage === "sdk_query").map((e) => e.params);
    assert.deepEqual(queryDiags, [
      { stage: "sdk_query", requested: true, optionPassed: true, resumedHistory: false, queryReused: false, querySends: 1 },
      { stage: "sdk_query", requested: true, optionPassed: true, resumedHistory: true, queryReused: true, querySends: 2 },
    ]);
    const tailDiags = evs.filter((e) => e.method === "prompt/suggestionDiagnostic" && e.params.stage === "sdk_tail").map((e) => e.params);
    assert.deepEqual(tailDiags.slice(0, 3), [
      { stage: "sdk_tail", outcome: "timeout", mismatchCount: 0, stageAtEnd: "post_result_tail" },
      { stage: "sdk_tail", outcome: "rejected_late", mismatchCount: 0, stageAtEnd: "idle_late" },
      { stage: "sdk_tail", outcome: "received", mismatchCount: 1, stageAtEnd: "post_result_tail" },
    ]);

    // 2. Settings change closes idle reusable query; next turn creates fresh sdk.query() with new model.
    await mgr.handle("session/setSettings", { model: "sonnet" });
    await harness.queries[0].onClose.promise;
    assert.equal(harness.queries[0].closed, true);

    await mgr.handle("turn/start", {
      prompt: "after model change",
      sendId: "s-3",
      promptSuggestions: true,
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    assert.equal(harness.queries.length, 2);
    assert.equal(harness.queries[1].options.model, "sonnet");

    // 3. Disabling promptSuggestions closes reusable query and starts fresh query without options.promptSuggestions.
    await mgr.handle("turn/start", {
      prompt: "disabled turn",
      sendId: "s-4",
      promptSuggestions: false,
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    await harness.queries[1].onClose.promise;
    assert.equal(harness.queries.length, 3);
    assert.equal(harness.queries[2].options.promptSuggestions, undefined);
    await mgr.close();
  }

  // 4. Idle TTL expiry closes idle reusable query cleanly with zero retained handles.
  {
    const harness = createInteractiveQueryHarness({
      sid,
      onTurn: async (turnIdx, _user, { emit }) => {
        emit({ id: `ttl-${turnIdx}`, text: "ok", session_id: sid });
        emit({ type: "result", subtype: "success", is_error: false, session_id: sid });
      },
    });
    const ttlMgr = new ClaudeSdkSessionManager({
      env: { DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin, HOME: "/home/owner", DOMIOS_RUNTIME_BILLING_METHOD: "api" },
      nodeVersion: "v22.14.0",
      suggestionTailTimeoutMs: 20,
      idleQueryTtlMs: 45,
      sdkLoader: harness.sdkLoader,
    });
    await ttlMgr.handle("initialize", { cwd: tmpDir });
    await ttlMgr.handle("session/start", { cwd: tmpDir, model: "haiku" });
    await ttlMgr.handle("turn/start", { prompt: "idle test", sendId: "s-ttl", promptSuggestions: true, hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
    await harness.queries[0].onClose.promise;
    assert.equal(harness.queries[0].closed, true);
    await ttlMgr.close();
  }

  // 5. Interrupt aborts active turn, calls query.interrupt(), and never reuses the interrupted query.
  {
    const blockTurn1 = defer();
    const turn1Started = defer();
    const harness = createInteractiveQueryHarness({
      sid,
      onTurn: async (turnIdx, _user, { emit, queryIndex }) => {
        if (queryIndex === 0) {
          turn1Started.resolve();
          await blockTurn1.promise;
          emit({ type: "result", subtype: "error_during_execution", is_error: true, session_id: sid });
          return;
        }
        emit({ id: `post-int-${turnIdx}`, text: "recovered", session_id: sid });
        emit({ type: "result", subtype: "success", is_error: false, session_id: sid });
      },
    });
    const intMgr = new ClaudeSdkSessionManager({
      env: { DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin, HOME: "/home/owner", DOMIOS_RUNTIME_BILLING_METHOD: "api" },
      nodeVersion: "v22.14.0",
      sdkLoader: harness.sdkLoader,
    });
    await intMgr.handle("initialize", { cwd: tmpDir });
    await intMgr.handle("session/start", { cwd: tmpDir, model: "haiku" });
    const pendingTurn = intMgr.handle("turn/start", { prompt: "slow", sendId: "s-int-1", promptSuggestions: true, hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
    await turn1Started.promise;
    const intRes = await intMgr.handle("turn/interrupt", {});
    assert.equal(intRes.interrupted, true);
    blockTurn1.resolve();
    const t1Out = await pendingTurn;
    assert.equal(t1Out.status, "interrupted");
    await harness.queries[0].onClose.promise;
    assert.equal(harness.queries[0].interrupted, 1);

    await intMgr.handle("turn/start", { prompt: "fresh", sendId: "s-int-2", promptSuggestions: true, hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
    assert.equal(harness.queries.length, 2);
    await intMgr.close();
  }

  console.log("sdk-host-prompt-suggestions.test.ts: all assertions passed");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
