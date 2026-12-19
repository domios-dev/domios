import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DIRECT_LOCAL_OWNER_ORIGIN, PINNED_SDK_VERSION } from "../sdk-host/environment.mjs";
import { ClaudeSdkSessionManager } from "../sdk-host/sessionManager.mjs";
import { cleanup, liveTurn, SID, tmpDir } from "./fixtures/live-turn";
import { tick } from "./fixtures/settings-turn";

const cases: Array<[string, () => Promise<void>]> = [];
const test = (name: string, run: () => Promise<void>) => cases.push([name, run]);

const API_ACCOUNT = { apiKeySource: "user", tokenSource: "api_key" };
const fakeClaudeBin = path.join(tmpDir, process.platform === "win32" ? "claude.exe" : "claude");

async function settle(p: Promise<any>) {
  return p.then(
    (value) => ({ value, error: null as any }),
    (error) => ({ value: null as any, error }),
  );
}

// 1. Stop arrives while turn/start is still in async setup (tearing down old query / spawning a new one).
test("stop during turn/start async teardown cancels before query spawn and lets the next turn run", async () => {
  const t = await liveTurn();
  await t.acceptUser();
  t.ownResult();
  assert.equal((await t.turn).value.status, "completed");

  // Force a fresh query (different model without setModel) and hold old query close open.
  let notifyCloseStarted!: () => void;
  const closeStarted = new Promise<void>((resolve) => { notifyCloseStarted = resolve; });
  let releaseClose!: () => void;
  const closing = new Promise<void>((resolve) => { releaseClose = resolve; });
  t.live.query.close = () => {
    t.live.closed = true;
    t.live.end();
    notifyCloseStarted();
    return closing;
  };

  const turn2 = settle(t.mgr.handle("turn/start", {
    prompt: "count 1 to 4000",
    turnId: "t2",
    sendId: "s2",
    model: "claude-sonnet-4-6",
    hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
  }));
  await closeStarted;
  assert.equal((t.mgr as any).activeTurn, null, "turn/start is still in async teardown before activeTurn");

  const stopping = t.mgr.handle("turn/interrupt", { threadId: SID, turnId: "t2" });
  await tick();
  releaseClose();

  const intRes: any = await stopping;
  assert.equal(intRes.interrupted, true);
  assert.equal(intRes.turnId, "t2");

  const t2Out = await turn2;
  assert.equal(t2Out.error, null);
  assert.equal(t2Out.value.status, "interrupted");
  assert.equal(t.queries.length, 1, "must not spawn a new CLI process after Stop");
  assert.equal(t.written.length, 1, "stopped prompt must never be pushed to the CLI");
  assert.deepEqual(
    t.events.filter((e) => e.method === "user/withdrawn").map((e) => [e.params.turnId, e.params.sendId]),
    [["t2", "s2"]],
  );
  assert.deepEqual(
    t.events.filter((e) => e.method === "turn/completed" && e.params.turnId === "t2").map((e) => e.params.status),
    ["interrupted"],
  );

  // Next turn starts and completes normally — never killed by the earlier Stop.
  const nextReceived = t.nextUser();
  const turn3 = t.mgr.handle("turn/start", {
    prompt: "hello after stop",
    turnId: "t3",
    sendId: "s3",
    hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
  });
  const user3 = await nextReceived;
  const live3 = t.queries.at(-1);
  assert.equal(t.queries.length, 2);
  live3.emit({ type: "user", isReplay: true, uuid: user3.uuid, parent_tool_use_id: null, message: user3.message });
  live3.emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: user3.uuid, user_message_uuids: [user3.uuid] });
  assert.equal(((await turn3) as any).status, "completed");
  await t.mgr.close();
});

// 2. Stop arrives while turn/start is waiting on async live settings reuse (background work survives).
test("stop during async reuseWithSettings cancels unread before write and keeps background work", async () => {
  const t = await liveTurn();
  await t.acceptUser();
  t.live.emit({ type: "system", subtype: "task_started", task_id: "bg1", tool_use_id: "toolu_bg", task_type: "local_agent", description: "bg", is_backgrounded: true });
  await tick();
  t.ownResult();
  assert.equal((await t.turn).value.status, "completed");

  let releaseSetModel!: () => void;
  t.live.query.setModel = () => new Promise<void>((resolve) => { releaseSetModel = resolve; });
  t.live.query.applyFlagSettings = async () => {};
  t.live.query.setPermissionMode = async () => ({ mode: "default" });

  const turn2 = settle(t.mgr.handle("turn/start", {
    prompt: "stopped during model change",
    turnId: "t2",
    sendId: "s2",
    model: "claude-sonnet-4-6",
    hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
  }));
  await tick();
  assert.equal((t.mgr as any).activeTurn, null);

  const stopping = t.mgr.handle("turn/interrupt", { threadId: SID });
  await tick();
  releaseSetModel();

  const intRes: any = await stopping;
  assert.equal(intRes.interrupted, true);
  assert.equal(intRes.turnId, "t2");
  assert.equal((await turn2).value.status, "interrupted");
  assert.equal(t.written.length, 1, "prompt must not be written after Stop");
  assert.equal(t.live.closed, false, "reusable query and background work stay alive");
  const task = [...(t.mgr as any).session.backgroundTasks.tasks.values()].find((entry: any) => entry.nativeTaskId === "bg1");
  assert.equal(task.status, "running");
  assert.deepEqual(
    t.events.filter((e) => e.method === "user/withdrawn").map((e) => e.params.sendId),
    ["s2"],
  );
  await t.mgr.close();
});

// 3. Reused query: prompt pushed but unread, interrupt acknowledged while unread, then CLI starts it.
test("reused query: interrupt acknowledged while own prompt is unread stops it as soon as CLI starts it", async () => {
  const t = await liveTurn({ interruptSettleTimeoutMs: 5_000 });
  await t.acceptUser();
  t.live.emit({ type: "system", subtype: "task_started", task_id: "bg2", tool_use_id: "toolu_bg2", task_type: "local_agent", description: "bg", is_backgrounded: true });
  await tick();
  t.ownResult();
  assert.equal((await t.turn).value.status, "completed");

  const interruptOptions: any[] = [];
  const received2 = t.nextUser();
  const turn2 = settle(t.mgr.handle("turn/start", {
    prompt: "count 1 to 4000",
    turnId: "t2",
    sendId: "s2",
    hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
  }));
  const user2 = await received2;
  assert.equal(t.queries.length, 1, "query was reused");

  // CLI acks 1st interrupt immediately while prompt is still unread, then starts the prompt.
  t.live.onInterrupt = async (opts: any) => {
    interruptOptions.push(opts);
    if (t.live.interrupts === 1) {
      setImmediate(() => {
        t.live.emit({ type: "user", isReplay: true, uuid: user2.uuid, parent_tool_use_id: null, message: user2.message });
      });
      return { still_queued: [user2.uuid], cancelled: [] };
    }
    t.live.emit({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      user_message_uuid: user2.uuid,
      user_message_uuids: [user2.uuid],
    });
  };

  const intRes: any = await t.mgr.handle("turn/interrupt", { threadId: SID, turnId: "t2" });
  assert.equal(intRes.interrupted, true);
  assert.equal((await turn2).value.status, "interrupted");
  assert.equal(interruptOptions[0]?.cancelQueued, true, "first interrupt must request cancelQueued:true for unread own prompt");
  assert.equal(t.live.interrupts, 2, "second interrupt stops the prompt as soon as it echoes");
  assert.equal(t.live.closed, false, "reused query stays alive");
  assert.equal(t.written.filter((m) => m.uuid === user2.uuid).length, 1, "payload written at most once");
  assert.deepEqual(
    t.events.filter((e) => e.method === "user/delivered" && e.params.sendId === "s2").length,
    1,
    "read message is marked delivered once",
  );
  assert.equal(t.events.filter((e) => e.method === "user/withdrawn").length, 0);
  assert.equal(t.events.filter((e) => e.method === "turn/completed" && e.params.turnId === "t2").length, 1);
  const task = [...(t.mgr as any).session.backgroundTasks.tasks.values()].find((entry: any) => entry.nativeTaskId === "bg2");
  assert.equal(task.status, "running");

  // Next turn runs normally on the same reused query.
  const received3 = t.nextUser();
  const turn3 = t.mgr.handle("turn/start", {
    prompt: "next after reused stop",
    turnId: "t3",
    sendId: "s3",
    hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
  });
  const user3 = await received3;
  t.live.emit({ type: "user", isReplay: true, uuid: user3.uuid, parent_tool_use_id: null, message: user3.message });
  t.live.emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: user3.uuid, user_message_uuids: [user3.uuid] });
  assert.equal(((await turn3) as any).status, "completed");
  assert.equal(t.queries.length, 1);
  await t.mgr.close();
});

// 4. Fresh/resumed query: prompt pushed while CLI booting/unread, interrupt acked, then CLI starts it.
test("fresh/resumed query: interrupt acknowledged while own prompt is unread stops it when CLI starts", async () => {
  const t = await liveTurn({ interruptSettleTimeoutMs: 5_000 });
  const interruptOptions: any[] = [];
  t.live.onInterrupt = async (opts: any) => {
    interruptOptions.push(opts);
    if (t.live.interrupts === 1) {
      setImmediate(() => {
        t.live.emit({ type: "system", subtype: "init", capabilities: ["msg_lifecycle_v1"] });
        t.live.emit({ type: "user", isReplay: true, uuid: t.user.uuid, parent_tool_use_id: null, message: t.user.message });
      });
      return undefined;
    }
    t.live.emit({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      user_message_uuid: t.user.uuid,
      user_message_uuids: [t.user.uuid],
    });
  };

  const intRes: any = await t.mgr.handle("turn/interrupt", { threadId: SID, turnId: "t1" });
  assert.equal(intRes.interrupted, true);
  assert.equal((await t.turn).value.status, "interrupted");
  assert.equal(interruptOptions[0]?.cancelQueued, true);
  assert.equal(t.live.interrupts, 2);
  assert.equal(t.live.closed, false);
  assert.equal(t.written.length, 1);
  assert.equal(t.events.filter((e) => e.method === "turn/completed" && e.params.turnId === "t1").length, 1);

  // Next turn runs normally.
  const received2 = t.nextUser();
  const turn2 = t.mgr.handle("turn/start", {
    prompt: "next after fresh stop",
    turnId: "t2",
    sendId: "s2",
    hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
  });
  const user2 = await received2;
  t.live.emit({ type: "user", isReplay: true, uuid: user2.uuid, parent_tool_use_id: null, message: user2.message });
  t.live.emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: user2.uuid, user_message_uuids: [user2.uuid] });
  assert.equal(((await turn2) as any).status, "completed");
  await t.mgr.close();
});

// 5. Own unread prompt cancelled by CLI (fresh unpersisted session + late receipt never kills next turn).
test("unread own prompt cancelled by CLI reports withdrawn once, settles promptly, and late answer never hits next turn", async () => {
  const events: any[] = [];
  const written: any[] = [];
  const waitingForUser: Array<(msg: any) => void> = [];
  const nextUser = () => new Promise<any>((resolve) => { waitingForUser.push(resolve); });
  const freshSid = "99999999-5555-4666-8777-888888888888";
  let live: any = null;

  const query = ({ prompt, options }: any) => {
    const probe = options.persistSession === false;
    const out: any[] = [];
    let wake = () => {};
    let ended = false;
    const handle: any = {
      closed: false,
      interrupts: 0,
      onInterrupt: async (): Promise<any> => undefined,
      emit: (msg: any) => { out.push({ session_id: freshSid, ...msg }); wake(); },
      end: () => { ended = true; wake(); },
    };
    if (!probe) {
      live = handle;
      void (async () => { for await (const msg of prompt) { written.push(msg); waitingForUser.shift()?.(msg); } })();
    }
    const gen: any = (async function* () {
      while (!probe) {
        if (out.length) { yield out.shift(); continue; }
        if (ended) return;
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    })();
    gen.initializationResult = async () => ({ commands: [] });
    gen.accountInfo = () => Promise.resolve(API_ACCOUNT);
    gen.supportedCommands = async () => [];
    gen.interrupt = (opts: any) => { handle.interrupts += 1; return handle.onInterrupt(opts); };
    gen.close = async () => { handle.closed = true; handle.end(); };
    return gen;
  };

  const mgr = new ClaudeSdkSessionManager({
    env: { DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin, CLAUDE_CONFIG_DIR: tmpDir, HOME: "/home/owner", DOMIOS_RUNTIME_BILLING_METHOD: "api" },
    nodeVersion: "v22.14.0",
    allocateSessionId: () => (written.length === 0 ? freshSid : `uuid-${written.length + 1}`),
    emit: (msg: any) => events.push(msg),
    sdkLoader: async () => ({ version: PINNED_SDK_VERSION, module: { query } }),
    interruptSettleTimeoutMs: 5_000,
  } as any);
  await mgr.handle("initialize", { cwd: tmpDir });
  await mgr.handle("session/start", { cwd: tmpDir });

  // First turn: prompt pushed, never read, CLI cancels it in interrupt receipt.
  const u1Promise = nextUser();
  const t1 = settle(mgr.handle("turn/start", {
    prompt: "withdraw me",
    turnId: "t1",
    sendId: "s1",
    hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
  }));
  const u1 = await u1Promise;
  live.onInterrupt = async (opts: any) => {
    assert.equal(opts?.cancelQueued, true);
    return { cancelled: [u1.uuid] };
  };
  await mgr.handle("turn/interrupt", { threadId: freshSid, turnId: "t1" });
  const t1Out = await t1;
  assert.equal(t1Out.error, null);
  assert.equal(t1Out.value.status, "interrupted");
  assert.equal(live.closed, false, "withdrawn own prompt settles in place without killing query");
  assert.deepEqual(
    events.filter((e) => e.method === "user/withdrawn").map((e) => [e.params.turnId, e.params.sendId]),
    [["t1", "s1"]],
  );
  assert.equal(events.filter((e) => e.method === "turn/completed" && e.params.turnId === "t1").length, 1);

  // Next turn: verify late/stale cancelled receipt from a timed-out turn never kills a later turn.
  const u2Promise = nextUser();
  const t2 = mgr.handle("turn/start", {
    prompt: "second turn works",
    turnId: "t2",
    sendId: "s2",
    hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
  });
  const u2 = await u2Promise;
  live.emit({ type: "user", isReplay: true, uuid: u2.uuid, parent_tool_use_id: null, message: u2.message });
  live.emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: u2.uuid, user_message_uuids: [u2.uuid] });
  assert.equal(((await t2) as any).status, "completed");
  await mgr.close();
});

// 6. Late withdrawn/cancel receipt from a timed-out Stop never kills or withdraws the next turn.
test("late cancel receipt after a timed-out Stop never affects the next turn", async () => {
  const t = await liveTurn({ interruptSettleTimeoutMs: 25 });
  let resolveLateReceipt!: (value: any) => void;
  t.live.onInterrupt = () => new Promise((resolve) => { resolveLateReceipt = resolve; });

  await t.mgr.handle("turn/interrupt", { threadId: SID, turnId: "t1" });
  const t1Out = await t.turn;
  assert.equal(t1Out.value, null, "unconfirmed prompt after timeout does not falsely claim accepted");
  assert.equal(t.live.closed, true);

  const received2 = t.nextUser();
  const turn2 = t.mgr.handle("turn/start", {
    prompt: "next turn after late receipt",
    turnId: "t2",
    sendId: "s2",
    hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
  });
  const user2 = await received2;
  const live2 = t.queries.at(-1);

  // Late receipt from turn 1 resolves while turn 2 is running.
  resolveLateReceipt({ cancelled: [t.user.uuid, user2.uuid] });
  await tick();
  await tick();
  assert.equal(live2.interrupts, 0, "late receipt from turn 1 must not interrupt turn 2");
  assert.equal(t.events.filter((e) => e.method === "user/withdrawn").length, 0);

  live2.emit({ type: "user", isReplay: true, uuid: user2.uuid, parent_tool_use_id: null, message: user2.message });
  live2.emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: user2.uuid, user_message_uuids: [user2.uuid] });
  assert.equal(((await turn2) as any).status, "completed");
  await t.mgr.close();
});

// 7. Claude working + 3 messages queued + Stop: none run afterwards, each withdrawn once, exactly 1 turn/completed.
test("working turn with 3 queued messages + Stop withdraws each once and emits exactly one turn/completed", async () => {
  const t = await liveTurn({ interruptSettleTimeoutMs: 5_000 });
  t.live.emit({ type: "system", subtype: "init", capabilities: ["msg_lifecycle_v1"] });
  await t.acceptUser();

  for (const id of ["q1", "q2", "q3"]) {
    await t.mgr.handle("turn/steer", {
      threadId: SID,
      turnId: "t1",
      sendId: id,
      prompt: `queued ${id}`,
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
  }
  await tick();
  const [, q1, q2, q3] = t.written;
  assert.equal(t.written.length, 4);

  t.live.onInterrupt = async (opts: any) => {
    assert.equal(opts?.cancelQueued, true);
    t.live.emit({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      user_message_uuid: t.user.uuid,
      user_message_uuids: [t.user.uuid],
    });
    return { cancelled: [q1.uuid, q2.uuid, q3.uuid] };
  };

  const intRes: any = await t.mgr.handle("turn/interrupt", { threadId: SID, turnId: "t1" });
  assert.equal(intRes.interrupted, true);
  assert.equal((await t.turn).value.status, "interrupted");
  assert.equal(t.live.closed, false);

  const withdrawn = t.events.filter((e) => e.method === "user/withdrawn").map((e) => e.params.sendId);
  assert.deepEqual(withdrawn, ["q1", "q2", "q3"], "each queued message reported withdrawn exactly once");
  assert.deepEqual(
    t.events.filter((e) => e.method === "user/delivered").map((e) => e.params.sendId),
    ["s1"],
    "none of the 3 queued messages delivered or ran",
  );
  const completed = t.events.filter((e) => e.method === "turn/completed");
  assert.equal(completed.length, 1, "exactly one turn/completed emitted for the stopped turn");
  assert.deepEqual([completed[0].params.turnId, completed[0].params.status], ["t1", "interrupted"]);
  await t.mgr.close();
});

// 8. Claude working + 3 queued messages + Stop where q1 starts anyway and 2nd interrupt cancels q2 & q3:
//    q1 is stopped immediately, q2 & q3 withdrawn once each, still exactly ONE turn/completed.
test("working turn with 3 queued messages where q1 starts after Stop: 2nd interrupt cancels q2 and q3 with one turn/completed", async () => {
  const t = await liveTurn({ interruptSettleTimeoutMs: 5_000 });
  t.live.emit({ type: "system", subtype: "init", capabilities: ["msg_lifecycle_v1"] });
  await t.acceptUser();

  for (const id of ["q1", "q2", "q3"]) {
    await t.mgr.handle("turn/steer", {
      threadId: SID,
      turnId: "t1",
      sendId: id,
      prompt: `queued ${id}`,
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
  }
  await tick();
  const [, q1, q2, q3] = t.written;

  t.live.onInterrupt = async (opts: any) => {
    assert.equal(opts?.cancelQueued, true);
    if (t.live.interrupts === 1) {
      t.live.emit({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        user_message_uuid: t.user.uuid,
        user_message_uuids: [t.user.uuid],
      });
      setImmediate(() => {
        t.live.emit({ type: "user", isReplay: true, uuid: q1.uuid, parent_tool_use_id: null, message: q1.message });
      });
      return { still_queued: [q1.uuid, q2.uuid, q3.uuid], cancelled: [] };
    }
    t.live.emit({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      user_message_uuid: q1.uuid,
      user_message_uuids: [q1.uuid],
    });
    return { cancelled: [q2.uuid, q3.uuid] };
  };

  await t.mgr.handle("turn/interrupt", { threadId: SID, turnId: "t1" });
  assert.equal((await t.turn).value.status, "interrupted");
  assert.equal(t.live.interrupts, 2);
  assert.equal(t.live.closed, false);
  assert.deepEqual(
    t.events.filter((e) => e.method === "user/withdrawn").map((e) => e.params.sendId),
    ["q2", "q3"],
  );
  assert.deepEqual(
    t.events.filter((e) => e.method === "user/delivered").map((e) => e.params.sendId),
    ["s1", "q1"],
  );
  const completed = t.events.filter((e) => e.method === "turn/completed");
  assert.equal(completed.length, 1, "still exactly one turn/completed for the stopped turn");
  await t.mgr.close();
});

// 9. M1: A persisted session whose transcript is missing on disk must never falsely claim user/withdrawn.
test("persisted session with missing transcript does not emit user/withdrawn", async () => {
  const { markTranscript, userMessagesSince } = await import("../sdk-host/transcriptWindow.mjs");
  const missingEnv = { CLAUDE_CONFIG_DIR: path.join(tmpDir, "missing-config-dir") };
  const persistedSession = { cwd: tmpDir, sessionId: SID, persisted: true };
  const mark = await markTranscript(missingEnv, persistedSession);
  assert.equal(mark.file, null);
  assert.equal(mark.persisted, true);
  assert.equal(await userMessagesSince(missingEnv, persistedSession, mark, ["u-missing"]), null);

  const unpersistedSession = { cwd: tmpDir, sessionId: SID, persisted: false };
  const freshMark = await markTranscript(missingEnv, unpersistedSession);
  assert.equal(freshMark.persisted, false);
  assert.deepEqual(await userMessagesSince(missingEnv, unpersistedSession, freshMark, ["u-fresh"]), new Set());
});

// 10. M2: A CLI turn becoming active while t2 is in startingTurns must not hide t2 from Stop.
test("stop while a CLI turn is active also stops a turn still in startingTurns", async () => {
  const t = await liveTurn({ interruptSettleTimeoutMs: 5_000 });
  await t.acceptUser();
  t.live.emit({ type: "system", subtype: "task_started", task_id: "bg3", tool_use_id: "toolu_bg3", task_type: "local_agent", description: "bg", is_backgrounded: true });
  await tick();
  t.ownResult();
  assert.equal((await t.turn).value.status, "completed");

  let releaseSetModel!: () => void;
  t.live.query.setModel = () => new Promise<void>((resolve) => { releaseSetModel = resolve; });
  t.live.query.applyFlagSettings = async () => {};
  t.live.query.setPermissionMode = async () => ({ mode: "default" });

  // Start t2 (pauses in reuseWithSettings -> startingTurns), then a background task opens a CLI turn.
  const turn2 = settle(t.mgr.handle("turn/start", {
    prompt: "must not run after Stop",
    turnId: "t2",
    sendId: "s2",
    model: "claude-sonnet-4-6",
    hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
  }));
  await tick();
  t.live.emit({ type: "system", subtype: "task_notification", task_id: "bg3", status: "completed", summary: "done" });
  t.live.emit({ type: "system", subtype: "status", status: "requesting" });
  await tick();
  assert.match((t.mgr as any).activeTurn?.turnId ?? "", /^cli-/, "CLI turn became active while t2 was starting");

  t.live.onInterrupt = async () => {
    t.live.emit({ type: "result", subtype: "error_during_execution", is_error: true, origin: { kind: "task-notification" } });
  };
  const stopping = t.mgr.handle("turn/interrupt", { threadId: SID });
  await tick();
  releaseSetModel();

  const intRes: any = await stopping;
  assert.equal(intRes.interrupted, true);
  assert.equal((await turn2).value.status, "interrupted");
  assert.equal(t.written.length, 1, "t2 must never be written after Stop");
  assert.deepEqual(
    t.events.filter((e) => e.method === "user/withdrawn").map((e) => [e.params.turnId, e.params.sendId]),
    [["t2", "s2"]],
  );
  await t.mgr.close();
});

// 11. S1: Streaming output without user echo + background task + interrupt timeout must close the hung query.
test("hung turn that streamed substantive output without user echo still closes on Stop timeout", async () => {
  const t = await liveTurn({ interruptSettleTimeoutMs: 25 });
  t.live.emit({ type: "system", subtype: "task_started", task_id: "bg4", tool_use_id: "toolu_bg4", task_type: "local_agent", description: "bg", is_backgrounded: true });
  t.live.emit({ type: "assistant", message: { id: "m1", role: "assistant", content: [{ type: "text", text: "already streaming" }] } });
  await tick();
  t.live.onInterrupt = async () => undefined;

  await t.mgr.handle("turn/interrupt", { threadId: SID, turnId: "t1" });
  await t.turn;
  assert.equal(t.live.closed, true, "hung streaming query must close even with live background tasks");
  await t.mgr.close();
});

// 12. Stream throws after Stop: catch awaits turn.withdrawal so user/withdrawn precedes turn/completed,
//     and a dead/hung interrupt finishes immediately without hanging.
test("stream throw after Stop emits user/withdrawn before turn/completed and never hangs on dead query", async () => {
  const t = await liveTurn({ interruptSettleTimeoutMs: 5_000 });
  t.live.emit({ type: "system", subtype: "init", capabilities: ["msg_lifecycle_v1"] });
  await t.acceptUser();

  await t.mgr.handle("turn/steer", {
    threadId: SID,
    turnId: "t1",
    sendId: "q-throw",
    prompt: "queued before throw",
    hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
  });
  await tick();
  const [, qThrow] = t.written;

  t.live.onInterrupt = async (opts: any) => {
    assert.equal(opts?.cancelQueued, true);
    // Throw the stream right as the CLI answers cancelled so catch races with reportWithdrawn's disk check.
    setImmediate(() => t.live.end(new Error("CLI stream aborted during Stop")));
    return { cancelled: [qThrow.uuid] };
  };

  await t.mgr.handle("turn/interrupt", { threadId: SID, turnId: "t1" });
  assert.equal((await t.turn).value.status, "interrupted");
  const withdrawnIdx = t.events.findIndex(
    (e) => e.method === "user/withdrawn" && e.params.sendId === "q-throw",
  );
  const completedIdx = t.events.findIndex(
    (e) => e.method === "turn/completed" && e.params.turnId === "t1",
  );
  assert.ok(withdrawnIdx >= 0, "user/withdrawn must be emitted for cancelled queued input");
  assert.ok(completedIdx >= 0, "turn/completed must be emitted");
  assert.ok(
    withdrawnIdx < completedIdx,
    `user/withdrawn (idx ${withdrawnIdx}) must precede turn/completed (idx ${completedIdx})`,
  );
  await t.mgr.close();

  // Dead query whose interrupt never resolves must not hang catch(error).
  const dead = await liveTurn({ interruptSettleTimeoutMs: 5_000 });
  dead.live.emit({ type: "system", subtype: "init", capabilities: ["msg_lifecycle_v1"] });
  await dead.acceptUser();
  await dead.mgr.handle("turn/steer", {
    threadId: SID,
    turnId: "t1",
    sendId: "q-dead",
    prompt: "queued on dead query",
    hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
  });
  await tick();
  dead.live.onInterrupt = () => {
    setImmediate(() => dead.live.end(new Error("CLI crashed")));
    return new Promise(() => {});
  };
  void dead.mgr.handle("turn/interrupt", { threadId: SID, turnId: "t1" }).catch(() => {});
  assert.equal((await dead.turn).value.status, "interrupted");
  assert.equal(
    dead.events.filter((e) => e.method === "turn/completed" && e.params.turnId === "t1").length,
    1,
  );
  assert.equal(dead.events.filter((e) => e.method === "user/withdrawn").length, 0);
  await dead.mgr.close();
});

let failed = 0;
for (const [name, run] of cases) {
  let timer: any;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("did not end")), 8_000); });
  try {
    await Promise.race([run(), late]);
  } catch (error: any) {
    failed += 1;
    console.error(`FAILED: ${name}\n  ${String(error.message).split("\n").slice(0, 6).join("\n  ")}`);
  }
  clearTimeout(timer);
}
cleanup();
assert.equal(failed, 0, `${failed} of ${cases.length} cases failed`);
console.log(`sdk-host-stop-early: ok (${cases.length} cases)`);
