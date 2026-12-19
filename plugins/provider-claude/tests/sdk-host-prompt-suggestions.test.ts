import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DIRECT_LOCAL_OWNER_ORIGIN, PINNED_SDK_VERSION } from "../sdk-host/environment.mjs";
import { ClaudeSdkSessionManager } from "../sdk-host/sessionManager.mjs";
import { storeTranscript } from "./scripted-session";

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

// Production expiry timers are unreferenced. Keep the fixture alive only until its event or deadline.
async function expectEvent(event: Promise<unknown>, name: string) {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([event, new Promise<never>((_, reject) => {
      deadline = setTimeout(() => reject(new Error(`Missing SDK event: ${name}`)), 5_000);
    })]);
  } finally {
    clearTimeout(deadline);
  }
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
  initModel = "claude-haiku-4-5-20251001",
  initPermissionMode = "default",
  onTurn,
  replayUsers = true,
}: {
  sid: string;
  initModel?: string;
  initPermissionMode?: string;
  onTurn: (turnIndex: number, userMsg: any, ctx: { emit: (m: any) => void; endStream: () => void; options: any; queryIndex: number }) => Promise<void>;
  replayUsers?: boolean;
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
              if (turnIdx === 1) {
                emitOut({
                  type: "system",
                  subtype: "init",
                  session_id: sid,
                  model: initModel,
                  permissionMode: initPermissionMode,
                });
              }
              if (replayUsers) {
                emitOut({
                  type: "user",
                  isReplay: true,
                  uuid: userMsg.uuid,
                  session_id: sid,
                  parent_tool_use_id: null,
                  message: userMsg.message,
                });
              }
              await onTurn(turnIdx, userMsg, { emit: emitOut, endStream, options, queryIndex });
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
        gen.initializationResult = async () => ({ commands: [] });
        gen.close = async () => { handle.closed = true; endStream(); handle.onClose.resolve(); };
        gen.interrupt = async () => { handle.interrupted += 1; };
        // This Claude cannot change its model while it runs, so a change replaces the process.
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
    const env: Record<string, string> = {
      DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin,
      HOME: "/home/owner",
      DOMIOS_RUNTIME_BILLING_METHOD: "api",
    };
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
      env,
      nodeVersion: "v22.14.0",
      suggestionTailTimeoutMs: 40,
      idleQueryTtlMs: 5_000,
      emit: (msg: any) => {
        evs.push(msg);
        if (msg.method === "permission/request") {
          mgr.handleClientResponse(msg.id, { decision: "allow_once" }, null);
        }
        if (msg.method === "prompt/suggestion") waitHint.resolve();
        if (msg.method === "prompt/suggestionDiagnostic" && msg.params?.outcome === "timeout") waitTimeoutDiag.resolve();
        if (msg.method === "prompt/suggestionDiagnostic" && msg.params?.outcome === "rejected_late") waitDiagLate.resolve();
      },
      sdkLoader: harness.sdkLoader,
    });
    await mgr.handle("initialize", { cwd: tmpDir });
    await mgr.handle("session/start", { cwd: tmpDir, model: "haiku" });

    // Turn 1 (fresh query with alias "haiku", CLI system/init resolves "claude-haiku-4-5-20251001";
    // post-result session_state_changed frame arrives, no prompt_suggestion -> times out; idle canUseTool denies).
    const t1 = await mgr.handle("turn/start", {
      prompt: "first message",
      sendId: "s-1",
      model: "haiku",
      promptSuggestions: true,
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      hostSuggestionDiagnostics: true,
    });
    assert.equal(harness.queries.length, 1);
    assert.equal(harness.queries[0].receivedUsers.length, 1);
    const idleDeny = await harness.queries[0].options.canUseTool("Bash", { command: "idle" }, {});
    assert.equal(idleDeny.behavior, "deny");
    harness.queries[0].pushIdle({ type: "system", subtype: "session_state_changed", state: "idle", session_id: sid });
    await expectEvent(waitTimeoutDiag.promise, "suggestion window expired");

    // Late frame arriving after timeout is dropped and recorded as rejected_late / idle_late.
    harness.queries[0].pushIdle({ type: "prompt_suggestion", session_id: sid, suggestion: "Too late for t1" });
    await expectEvent(waitDiagLate.promise, "late suggestion rejected");
    assert.equal(evs.filter((e) => e.method === "prompt/suggestion").length, 0);

    // No-op control calls (original alias OR CLI-resolved model ID) must NOT close the reusable query.
    await mgr.handle("session/setSettings", { model: "haiku" });
    await mgr.handle("session/setModel", { model: "claude-haiku-4-5-20251001" });
    assert.equal(harness.queries[0].closed, false);

    // Turn 2 (resolved concrete model after system/init mutation -> reuses SAME sdk.query(), sendCount=2).
    const t2 = await mgr.handle("turn/start", {
      prompt: "second message",
      sendId: "s-2",
      model: "claude-haiku-4-5-20251001",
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

    // Unrecognized idle frame + foreign prompt_suggestion increment counters; own frame emits once; duplicate ignored.
    harness.queries[0].pushIdle({ type: "unrecognized_probe_frame", session_id: sid });
    harness.queries[0].pushIdle({ type: "prompt_suggestion", session_id: "99999999-9999-4999-8999-999999999999", suggestion: "Foreign" });
    harness.queries[0].pushIdle({ type: "prompt_suggestion", session_id: sid, suggestion: "Run focused suite" });
    harness.queries[0].pushIdle({ type: "prompt_suggestion", session_id: sid, suggestion: "Duplicate dropped" });
    await expectEvent(waitHint.promise, "suggestion received");
    const hints = evs.filter((e) => e.method === "prompt/suggestion");
    assert.equal(hints.length, 1);
    assert.deepEqual(hints[0].params, { threadId: sid, turnId: t2.turnId, suggestion: "Run focused suite" });

    const queryDiags = evs.filter((e) => e.method === "prompt/suggestionDiagnostic" && e.params.stage === "sdk_query").map((e) => e.params);
    assert.deepEqual(queryDiags, [
      { stage: "sdk_query", requested: true, optionPassed: true, resumedHistory: false, queryReused: false, reuseReject: "no_query", querySends: 1, initAck: "pending" },
      { stage: "sdk_query", requested: true, optionPassed: true, resumedHistory: true, queryReused: true, reuseReject: "none", querySends: 2, initAck: "ok" },
    ]);
    const tailDiags = evs.filter((e) => e.method === "prompt/suggestionDiagnostic" && e.params.stage === "sdk_tail").map((e) => e.params);
    assert.deepEqual(tailDiags.slice(0, 3), [
      { stage: "sdk_tail", threadId: sid, turnId: t1.turnId, outcome: "timeout", mismatchCount: 0, stageAtEnd: "post_result_tail", idleSysState: 1, idleOther: 0, lastIdleKind: "sys_state", preResultSuggestions: 0, initAck: "ok" },
      { stage: "sdk_tail", threadId: sid, turnId: t1.turnId, outcome: "rejected_late", mismatchCount: 0, stageAtEnd: "idle_late", idleSysState: 1, idleOther: 0, lastIdleKind: "sys_state", preResultSuggestions: 0, initAck: "ok" },
      { stage: "sdk_tail", threadId: sid, turnId: t2.turnId, outcome: "received", mismatchCount: 1, stageAtEnd: "post_result_tail", idleSysState: 0, idleOther: 1, lastIdleKind: "other", preResultSuggestions: 0, initAck: "ok" },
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
      hostSuggestionDiagnostics: true,
    });
    assert.equal(harness.queries.length, 2);
    assert.equal(harness.queries[1].options.model, "sonnet");

    // Inline model change on turn/start rejects reuse with exact reuseReject="model" and spawns fresh query.
    await mgr.handle("turn/start", {
      prompt: "inline model switch",
      sendId: "s-3b",
      model: "opus",
      promptSuggestions: true,
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      hostSuggestionDiagnostics: true,
    });
    await harness.queries[1].onClose.promise;
    assert.equal(harness.queries.length, 3);
    assert.equal(harness.queries[2].options.model, "opus");
    const lastQueryDiag = evs.filter((e) => e.method === "prompt/suggestionDiagnostic" && e.params.stage === "sdk_query").pop();
    assert.equal(lastQueryDiag.params.reuseReject, "model");

    // Provider opt-out suppresses suggestions on the running process without killing it.
    env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION = "false";
    const vetoed = await mgr.handle("turn/start", {
      prompt: "provider opted out",
      sendId: "s-provider-veto",
      promptSuggestions: true,
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    assert.equal(harness.queries.length, 3);
    assert.equal(harness.queries[2].closed, false);
    const vetoedTail = evs.find((e) => e.params?.turnId === vetoed.turnId && e.params?.stage === "sdk_tail");
    assert.equal(vetoedTail?.params.outcome, "disabled_provider");

    // A fresh process after opt-out launches without options.promptSuggestions; disabling on a turn reuses it too.
    await (mgr as any).reusableQuery.close("cancelled");
    await harness.queries[2].onClose.promise;
    await mgr.handle("turn/start", {
      prompt: "fresh opted out",
      sendId: "s-provider-veto-fresh",
      promptSuggestions: true,
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    assert.equal(harness.queries.length, 4);
    assert.equal(harness.queries[3].options.promptSuggestions, undefined);
    assert.equal(harness.queries[3].options.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION, "false");

    env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION = "true";
    await (mgr as any).reusableQuery.close("cancelled");
    await harness.queries[3].onClose.promise;
    await mgr.handle("turn/start", {
      prompt: "provider opted in",
      sendId: "s-provider-opt-in",
      promptSuggestions: true,
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    assert.equal(harness.queries[4].options.promptSuggestions, true);
    await mgr.handle("turn/start", {
      prompt: "disabled turn",
      sendId: "s-4",
      promptSuggestions: false,
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    assert.equal(harness.queries.length, 5);
    assert.equal(harness.queries[4].closed, false);
    await mgr.close();
  }

  // 3b. Pre-result prompt_suggestion is never emitted pre-result and is counted in DEV diagnostics.
  {
    const evs: any[] = [];
    const waitPreDiag = defer();
    const harness = createInteractiveQueryHarness({
      sid,
      onTurn: async (turnIdx, _user, { emit }) => {
        emit({ id: `pre-${turnIdx}`, text: "ok", session_id: sid });
        emit({ type: "prompt_suggestion", session_id: sid, suggestion: "Too early" });
        emit({ type: "result", subtype: "success", is_error: false, session_id: sid });
      },
    });
    const preMgr = new ClaudeSdkSessionManager({
      env: { DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin, HOME: "/home/owner", DOMIOS_RUNTIME_BILLING_METHOD: "api" },
      nodeVersion: "v22.14.0",
      suggestionTailTimeoutMs: 25,
      emit: (msg: any) => {
        evs.push(msg);
        if (msg.method === "prompt/suggestionDiagnostic" && msg.params?.stage === "sdk_tail") waitPreDiag.resolve();
      },
      sdkLoader: harness.sdkLoader,
    });
    await preMgr.handle("initialize", { cwd: tmpDir });
    await preMgr.handle("session/start", { cwd: tmpDir, model: "haiku" });
    await preMgr.handle("turn/start", {
      prompt: "pre-result test",
      sendId: "s-pre",
      promptSuggestions: true,
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      hostSuggestionDiagnostics: true,
    });
    await expectEvent(waitPreDiag.promise, "pre-result suggestion diagnostic");
    assert.equal(evs.filter((e) => e.method === "prompt/suggestion").length, 0);
    const tail = evs.find((e) => e.method === "prompt/suggestionDiagnostic" && e.params?.stage === "sdk_tail");
    assert.equal(tail.params.preResultSuggestions, 1);
    assert.equal(tail.params.outcome, "timeout");
    await preMgr.close();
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
    await expectEvent(harness.queries[0].onClose.promise, "idle query closed");
    assert.equal(harness.queries[0].closed, true);
    await ttlMgr.close();
  }

  // 5. Interrupt aborts active turn, calls query.interrupt(), and never reuses a query that did not settle it.
  {
    const blockTurn1 = defer();
    const turn1Delivered = defer();
    const harness = createInteractiveQueryHarness({
      sid,
      onTurn: async (turnIdx, _user, { emit, queryIndex }) => {
        if (queryIndex === 0) {
          await blockTurn1.promise;
          emit({ type: "result", subtype: "error_during_execution", is_error: true, session_id: sid });
          return;
        }
        emit({ id: `post-int-${turnIdx}`, text: "recovered", session_id: sid });
        emit({ type: "result", subtype: "success", is_error: false, session_id: sid });
      },
    });
    const intMgr = new ClaudeSdkSessionManager({
      interruptSettleTimeoutMs: 20,
      emit: (msg: any) => {
        if (msg.method === "user/delivered" && msg.params.sendId === "s-int-1") turn1Delivered.resolve();
      },
      env: { DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin, HOME: "/home/owner", DOMIOS_RUNTIME_BILLING_METHOD: "api" },
      nodeVersion: "v22.14.0",
      sdkLoader: harness.sdkLoader,
    });
    await intMgr.handle("initialize", { cwd: tmpDir });
    await intMgr.handle("session/start", { cwd: tmpDir, model: "haiku" });
    const pendingTurn = intMgr.handle("turn/start", { prompt: "slow", sendId: "s-int-1", promptSuggestions: true, hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
    await expectEvent(turn1Delivered.promise, "first user message delivered before interrupt");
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

  {
    const evs: any[] = [];
    const historyRead = defer();
    const historyReadStarted = defer();
    const open = fs.promises.open;
    fs.promises.open = async (...args) => {
      historyReadStarted.resolve();
      await historyRead.promise;
      return open(...args);
    };
    const harness = createInteractiveQueryHarness({
      sid,
      replayUsers: false,
      onTurn: async (_turn, user, { emit, endStream }) => {
        storeTranscript(tmpDir, tmpDir, sid, [{ type: "user", uuid: user.uuid }]);
        emit({ type: "result", subtype: "success", is_error: false, session_id: sid });
        emit({ type: "prompt_suggestion", session_id: sid, suggestion: "Inspect the patch" });
        endStream();
      },
    });
    const mgr = new ClaudeSdkSessionManager({
      env: { DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin, CLAUDE_CONFIG_DIR: tmpDir, HOME: "/home/owner", DOMIOS_RUNTIME_BILLING_METHOD: "api" },
      nodeVersion: "v22.14.0",
      emit: (msg: any) => evs.push(msg),
      sdkLoader: harness.sdkLoader,
    });
    await mgr.handle("initialize", { cwd: tmpDir });
    await mgr.handle("session/start", { cwd: tmpDir, model: "haiku" });
    const submit = mgr.handle("turn/start", {
      prompt: "result before transcript verification",
      turnId: "t-eof",
      promptSuggestions: true,
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    await expectEvent(historyReadStarted.promise, "SDK history check started");
    await expectEvent(harness.queries[0].onClose.promise, "SDK EOF before history read completes");
    assert.equal(evs.some((e) => e.method === "prompt/suggestion"), false);
    historyRead.resolve();
    await submit;
    fs.promises.open = open;
    const tailEvents = evs.filter((e) => e.params?.turnId === "t-eof").slice(-3);
    assert.deepEqual(tailEvents.map((e) => e.method), [
      "turn/completed", "prompt/suggestion", "prompt/suggestionDiagnostic",
    ]);
    assert.equal(tailEvents[1].params.suggestion, "Inspect the patch");
    assert.equal(tailEvents[2].params.outcome, "received");
    await mgr.close();
  }

  // 4. Child-scoped CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=true on eligible direct-owner turns,
  // honoring settings.json provider opt-out and Domios/non-owner vetoes across query reuse.
  {
    const evs: any[] = [];
    const cfgDir = path.join(tmpDir, "claude-cfg-optout");
    const projDir = path.join(tmpDir, "claude-proj-optout");
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.mkdirSync(path.join(projDir, ".claude"), { recursive: true });
    const harness = createInteractiveQueryHarness({
      sid,
      onTurn: async (_turn, user, { emit }) => {
        emit({ type: "user", uuid: user.uuid, session_id: sid, parent_tool_use_id: null, message: user.message });
        emit({ type: "result", subtype: "success", is_error: false, session_id: sid });
      },
    });
    const hostEnv: Record<string, string> = {
      DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin,
      CLAUDE_CONFIG_DIR: cfgDir,
      DOMIOS_RUNTIME_BILLING_METHOD: "api",
    };
    const mgr = new ClaudeSdkSessionManager({
      env: hostEnv,
      nodeVersion: "v22.14.0",
      emit: (msg: any) => evs.push(msg),
      sdkLoader: harness.sdkLoader,
    });
    await mgr.handle("initialize", { cwd: projDir });
    await mgr.handle("session/start", { cwd: projDir, model: "haiku" });

    // Eligible direct-owner turn with no opt-out injects child-scoped env=true without mutating hostEnv.
    await mgr.handle("turn/start", {
      prompt: "eligible turn",
      sendId: "s-opt-1",
      promptSuggestions: true,
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    assert.equal(harness.queries[0].options.promptSuggestions, true);
    assert.equal(harness.queries[0].options.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION, "true");
    assert.equal(hostEnv.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION, undefined);

    // User settings.json promptSuggestionEnabled=false vetoes suggestions without killing the running process.
    fs.writeFileSync(path.join(cfgDir, "settings.json"), JSON.stringify({ promptSuggestionEnabled: false }));
    const vetoedBySettings = await mgr.handle("turn/start", {
      prompt: "settings opt-out",
      sendId: "s-opt-2",
      promptSuggestions: true,
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    assert.equal(harness.queries.length, 1);
    assert.equal(harness.queries[0].closed, false);
    const settingsTail = evs.find((e) => e.params?.turnId === vetoedBySettings.turnId && e.params?.stage === "sdk_tail");
    assert.equal(settingsTail?.params.outcome, "disabled_provider");

    // A fresh process after settings opt-out starts without promptSuggestions, and project local env opt-out wins over user settings.
    await (mgr as any).reusableQuery.close("cancelled");
    await harness.queries[0].onClose.promise;
    fs.writeFileSync(path.join(cfgDir, "settings.json"), JSON.stringify({ promptSuggestionEnabled: true }));
    fs.writeFileSync(
      path.join(projDir, ".claude", "settings.local.json"),
      JSON.stringify({ env: { CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false" } }),
    );
    await mgr.handle("turn/start", {
      prompt: "project local opt-out",
      sendId: "s-opt-3",
      promptSuggestions: true,
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    assert.equal(harness.queries.length, 2);
    assert.equal(harness.queries[1].options.promptSuggestions, undefined);
    assert.equal(harness.queries[1].options.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION, undefined);

    // Clearing project opt-out takes effect on the next fresh query; non-owner turn never reuses or injects env=true.
    fs.rmSync(path.join(projDir, ".claude", "settings.local.json"));
    await (mgr as any).reusableQuery.close("cancelled");
    await harness.queries[1].onClose.promise;
    await mgr.handle("turn/start", {
      prompt: "re-enabled turn",
      sendId: "s-opt-4",
      promptSuggestions: true,
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    assert.equal(harness.queries.length, 3);
    assert.equal(harness.queries[2].options.promptSuggestions, true);
    assert.equal(harness.queries[2].options.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION, "true");

    await mgr.handle("turn/start", {
      prompt: "non-owner turn",
      sendId: "s-opt-5",
      promptSuggestions: true,
    });
    await harness.queries[2].onClose.promise;
    assert.equal(harness.queries.length, 4);
    assert.equal(harness.queries[3].options.promptSuggestions, undefined);
    assert.equal(harness.queries[3].options.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION, undefined);
    await mgr.close();
  }

  console.log("sdk-host-prompt-suggestions.test.ts: all assertions passed");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
