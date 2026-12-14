import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DIRECT_LOCAL_OWNER_ORIGIN, PINNED_SDK_VERSION } from "../../sdk-host/environment.mjs";
import { ClaudeSdkSessionManager } from "../../sdk-host/sessionManager.mjs";
import { storeTranscript } from "../scripted-session";

export const SID = "44444444-5555-4666-8777-888888888888";
export const OTHER_SID = "77777777-5555-4666-8777-888888888888";
const API_ACCOUNT = { apiKeySource: "user", tokenSource: "api_key" };

export const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "domios-claude-turn-"));
const fakeClaudeBin = path.join(tmpDir, process.platform === "win32" ? "claude.exe" : "claude");
fs.writeFileSync(fakeClaudeBin, "#!/bin/sh\n");
if (process.platform !== "win32") fs.chmodSync(fakeClaudeBin, 0o755);
const transcripts = new Map([SID, OTHER_SID].map((sid) => [sid, storeTranscript(tmpDir, tmpDir, sid, [{ type: "user", uuid: "earlier" }])]));

export const cleanup = () => fs.rmSync(tmpDir, { recursive: true, force: true });

/** One live query whose frames the test writes by hand, so frame order is exact. */
export async function liveTurn({ freshMode, ...managerOptions }: Record<string, unknown> = {}) {
  const events: any[] = [];
  const queries: any[] = [];
  let liveAccount: () => Promise<any> = async () => API_ACCOUNT;
  const waitingForUser: Array<(msg: any) => void> = [];
  const nextUser = () => new Promise<any>((resolve) => { waitingForUser.push(resolve); });
  const written: any[] = [];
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
      interrupts: 0,
      onInterrupt: async (_options?: any): Promise<any> => {},
      emit: (msg: any) => { out.push({ session_id: SID, ...msg }); wake(); },
      end: (error: Error | null = null) => { failure = error; ended = true; wake(); },
    };
    if (!probe) {
      queries.push(handle);
      void (async () => { for await (const msg of prompt) { written.push(msg); waitingForUser.shift()?.(msg); } })();
    }
    const gen: any = (async function* () {
      while (!probe) {
        if (out.length) { yield out.shift(); continue; }
        if (failure) throw failure;
        if (ended) return;
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    })();
    handle.query = gen;
    gen.initializationResult = async () => ({ commands: [] });
    gen.accountInfo = () => (probe ? Promise.resolve(API_ACCOUNT) : liveAccount());
    gen.supportedCommands = async () => [];
    gen.interrupt = (options: any) => { handle.interrupts += 1; return handle.onInterrupt(options); };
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
    ...managerOptions,
  } as any);
  await mgr.handle("initialize", { cwd: tmpDir });
  if (freshMode === undefined) await mgr.handle("session/resume", { threadId: SID, cwd: tmpDir });
  else {
    const allocate = (mgr as any).allocateSessionId;
    (mgr as any).allocateSessionId = () => SID;
    await mgr.handle("session/start", { cwd: tmpDir, mode: freshMode });
    (mgr as any).allocateSessionId = allocate;
  }

  const received = nextUser();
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
    mgr, events, queries, live, turn, user, nextUser, written,
    record: (line: string) => fs.appendFileSync(transcripts.get(SID)!, line),
    setLiveAccount: (fn: () => Promise<any>) => { liveAccount = fn; },
    isSettled: async () => { await new Promise((resolve) => setImmediate(resolve)); return settled; },
    acceptUser: () => {
      live.emit({ type: "user", isReplay: true, uuid: user.uuid, parent_tool_use_id: null, message: user.message });
      return onDelivered;
    },
    ownResult: () => live.emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: user.uuid, user_message_uuids: [user.uuid] }),
  };
}

