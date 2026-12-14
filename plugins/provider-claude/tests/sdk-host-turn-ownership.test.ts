import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DIRECT_LOCAL_OWNER_ORIGIN, PINNED_SDK_VERSION } from "../sdk-host/environment.mjs";
import { ClaudeSdkSessionManager } from "../sdk-host/sessionManager.mjs";

const SID = "44444444-5555-4666-8777-888888888888";
const OTHER_SID = "77777777-5555-4666-8777-888888888888";
const API_ACCOUNT = { apiKeySource: "user", tokenSource: "api_key" };

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "domios-claude-turn-"));
const fakeClaudeBin = path.join(tmpDir, process.platform === "win32" ? "claude.exe" : "claude");
fs.writeFileSync(fakeClaudeBin, "#!/bin/sh\n");
if (process.platform !== "win32") fs.chmodSync(fakeClaudeBin, 0o755);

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
    env: { DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin, HOME: "/home/owner", DOMIOS_RUNTIME_BILLING_METHOD: "api" },
    nodeVersion: "v22.14.0",
    emit: (msg: any) => { events.push(msg); if (msg.method === "user/delivered") delivered(); },
    sdkLoader: async () => ({
      version: PINNED_SDK_VERSION,
      module: { query, getSessionMessages: async () => [{ type: "user", uuid: "earlier" }] },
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

  console.log("sdk-host-turn-ownership.test.ts: all assertions passed");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
