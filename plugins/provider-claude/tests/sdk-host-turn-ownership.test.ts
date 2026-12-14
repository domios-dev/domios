import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DIRECT_LOCAL_OWNER_ORIGIN, PINNED_SDK_VERSION } from "../sdk-host/environment.mjs";
import { ClaudeSdkSessionManager } from "../sdk-host/sessionManager.mjs";
import { storeTranscript } from "./scripted-session";

const SID = "44444444-5555-4666-8777-888888888888";
const OTHER_SID = "77777777-5555-4666-8777-888888888888";
const API_ACCOUNT = { apiKeySource: "user", tokenSource: "api_key" };

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "domios-claude-turn-"));
const fakeClaudeBin = path.join(tmpDir, process.platform === "win32" ? "claude.exe" : "claude");
fs.writeFileSync(fakeClaudeBin, "#!/bin/sh\n");
if (process.platform !== "win32") fs.chmodSync(fakeClaudeBin, 0o755);
for (const sid of [SID, OTHER_SID]) storeTranscript(tmpDir, tmpDir, sid, [{ type: "user", uuid: "earlier" }]);

/** One live query whose frames the test writes by hand, so frame order is exact. */
async function liveTurn() {
  const events: any[] = [];
  const queries: any[] = [];
  let liveAccount: () => Promise<any> = async () => API_ACCOUNT;
  let onUser: (msg: any) => void = () => {};
  let delivered = () => {};
  const onDelivered = new Promise<void>((resolve) => { delivered = resolve; });

  const query = ({ prompt, options }: any) => {
    const probe = options.persistSession === false;
    const out: any[] = [];
    let wake = () => {};
    let ended = false;
    let failure: Error | null = null;
    const handle: any = {
      options,
      closed: false,
      emit: (msg: any) => { out.push({ session_id: SID, ...msg }); wake(); },
      end: (error: Error | null = null) => { failure = error; ended = true; wake(); },
    };
    if (!probe) {
      queries.push(handle);
      void (async () => { for await (const msg of prompt) onUser(msg); })();
    }
    const gen: any = (async function* () {
      while (!probe) {
        if (out.length) { yield out.shift(); continue; }
        if (failure) throw failure;
        if (ended) return;
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    })();
    gen.initializationResult = async () => ({ commands: [] });
    gen.accountInfo = () => (probe ? Promise.resolve(API_ACCOUNT) : liveAccount());
    gen.supportedCommands = async () => [];
    gen.interrupt = async () => {};
    gen.close = async () => { handle.closed = true; handle.end(); };
    return gen;
  };

  const mgr = new ClaudeSdkSessionManager({
    env: { DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin, CLAUDE_CONFIG_DIR: tmpDir, HOME: "/home/owner", DOMIOS_RUNTIME_BILLING_METHOD: "api" },
    nodeVersion: "v22.14.0",
    emit: (msg: any) => { events.push(msg); if (msg.method === "user/delivered") delivered(); },
    sdkLoader: async () => ({
      version: PINNED_SDK_VERSION,
      module: { query },
    }),
  } as any);
  await mgr.handle("initialize", { cwd: tmpDir });
  await mgr.handle("session/resume", { threadId: SID, cwd: tmpDir });

  const received = new Promise<any>((resolve) => { onUser = resolve; });
  let settled = false;
  const turn = mgr.handle("turn/start", {
    prompt: "continue", turnId: "t1", sendId: "s1", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
  }).then(
    (value: any) => { settled = true; return { value, error: null as any }; },
    (error: any) => { settled = true; return { value: null as any, error }; },
  );
  const user = await received;
  const live = queries[0];
  return {
    mgr, events, live, turn, user,
    setLiveAccount: (fn: () => Promise<any>) => { liveAccount = fn; },
    isSettled: async () => { await new Promise((resolve) => setImmediate(resolve)); return settled; },
    acceptUser: () => {
      live.emit({ type: "user", isReplay: true, uuid: user.uuid, parent_tool_use_id: null, message: user.message });
      return onDelivered;
    },
    ownResult: () => live.emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: user.uuid, user_message_uuids: [user.uuid] }),
  };
}

try {
  // 1. Re-reading the thread that is running keeps its turn, and the turn still completes once.
  {
    const t = await liveTurn();
    await t.acceptUser();
    const view = await t.mgr.handle("session/resume", { threadId: SID, cwd: tmpDir });
    assert.equal(view.threadId, SID);
    assert.equal(t.live.closed, false);
    assert.equal(await t.isSettled(), false);
    t.ownResult();
    const { value } = await t.turn;
    assert.equal(value.status, "completed");
    assert.equal(t.events.filter((e) => e.method === "turn/completed").length, 1);
    assert.equal(t.events.filter((e) => e.method === "user/delivered").length, 1);
    await t.mgr.close();
  }

  // 2. Moving to another session still ends the running turn.
  {
    const t = await liveTurn();
    await t.acceptUser();
    await t.mgr.handle("session/resume", { threadId: OTHER_SID, cwd: tmpDir });
    const { value } = await t.turn;
    assert.equal(value.status, "failed");
    assert.equal(t.live.closed, true);
    await t.mgr.close();
  }

  // 3. An account probe that fails, or a control refused because of it, leaves the running turn alone.
  {
    const t = await liveTurn();
    await t.acceptUser();
    t.setLiveAccount(async () => { throw new Error("probe timed out"); });
    const account = await t.mgr.handle("account/read");
    assert.equal(account.cliAuth, "unknown");
    assert.equal(account.allowedForInference, false);
    await assert.rejects(() => t.mgr.handle("session/mcpStatus", { threadId: SID, hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN }));
    assert.equal(t.live.closed, false);
    assert.equal(await t.isSettled(), false);
    t.ownResult();
    assert.equal((await t.turn).value.status, "completed");
    await t.mgr.close();
  }

  // 4. A proven sign-out or a different billing account still ends it.
  for (const proven of [{ loggedIn: false }, { subscriptionType: "pro", tokenSource: "oauth" }]) {
    const t = await liveTurn();
    await t.acceptUser();
    t.setLiveAccount(async () => proven);
    await t.mgr.handle("account/read");
    assert.equal(t.live.closed, true);
    assert.equal((await t.turn).value.status, "failed");
    await t.mgr.close();
  }

  // 5. Frame order the pinned CLI sends when a restart orphaned background work: its own notification
  //    settles first with an unattributed zero-turn result, then our prompt is replayed and answered.
  for (const foreign of [
    { subtype: "success", is_error: false, num_turns: 0, result: "", origin: { kind: "task-notification" } },
    { subtype: "error_during_execution", is_error: true, errors: ["foreign failure"], origin: { kind: "task-notification" } },
    { subtype: "success", is_error: false, user_message_uuid: "99999999-0000-4000-8000-000000000000" },
  ]) {
    const t = await liveTurn();
    t.live.emit({ type: "system", subtype: "init" });
    t.live.emit({ type: "result", ...foreign });
    assert.equal(await t.isSettled(), false);
    await t.acceptUser();
    t.live.emit({ type: "result", ...foreign });
    assert.equal(await t.isSettled(), false);
    t.ownResult();
    assert.equal((await t.turn).value.status, "completed");
    assert.equal(t.events.filter((e) => e.method === "user/delivered").length, 1);
    assert.equal(t.events.filter((e) => e.method === "turn/completed").length, 1);
    assert.equal(t.events.filter((e) => e.method === "error").length, 0);
    await t.mgr.close();
  }

  // 6. A batch result that lists our prompt among others is ours.
  {
    const t = await liveTurn();
    await t.acceptUser();
    const last = "99999999-0000-4000-8000-000000000000";
    t.live.emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: last, user_message_uuids: [t.user.uuid, last] });
    assert.equal((await t.turn).value.status, "completed");
    await t.mgr.close();
  }

  // 7. An unproven delivery still fails, whether the CLI settles it or exits after foreign output only.
  {
    const t = await liveTurn();
    t.live.emit({ type: "result", subtype: "success", is_error: false });
    const { error } = await t.turn;
    assert.match(error.message, /without confirming user message delivery/);
    assert.equal(t.events.filter((e) => e.method === "user/delivered").length, 0);
    await t.mgr.close();
  }
  {
    const t = await liveTurn();
    t.live.emit({ type: "assistant", message: { id: "foreign", content: [{ type: "text", text: "not ours" }] } });
    t.live.emit({ type: "result", subtype: "success", is_error: false, origin: { kind: "task-notification" } });
    t.live.end();
    assert.ok((await t.turn).error);
    assert.equal(t.events.filter((e) => e.method === "user/delivered").length, 0);
    await t.mgr.close();
  }

  // 8. The failure names who ended the stream and carries the CLI's redacted stderr.
  for (const exit of [null, new Error("Claude Code process exited with code 3")]) {
    const t = await liveTurn();
    await t.acceptUser();
    t.mgr.secrets = ["opaque-secret-value"];
    t.live.options.stderr("boom opaque-secret-value\n");
    t.live.end(exit);
    const { value } = await t.turn;
    assert.equal(value.status, "failed");
    assert.match(value.error, /boom/);
    assert.doesNotMatch(value.error, /opaque-secret-value/);
    if (exit) assert.match(value.error, /code 3/);
    await t.mgr.close();
  }

  console.log("sdk-host-turn-ownership.test.ts: all assertions passed");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
