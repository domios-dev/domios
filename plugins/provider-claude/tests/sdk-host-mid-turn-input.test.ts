import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DIRECT_LOCAL_OWNER_ORIGIN, PINNED_SDK_VERSION } from "../sdk-host/environment.mjs";
import { ClaudeSdkSessionManager } from "../sdk-host/sessionManager.mjs";

const SID = "44444444-5555-4666-8777-888888888888";
const API_ACCOUNT = { apiKeySource: "user", tokenSource: "api_key" };
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "domios-claude-steer-"));
const fakeClaudeBin = path.join(tmpDir, process.platform === "win32" ? "claude.exe" : "claude");
fs.writeFileSync(fakeClaudeBin, "#!/bin/sh\n");
if (process.platform !== "win32") fs.chmodSync(fakeClaudeBin, 0o755);

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** One running turn whose CLI frames the test writes by hand, in the order the real CLI sent them. */
async function runningTurn({
  capabilities = ["msg_lifecycle_v1"] as string[] | null,
  recorded = () => false,
}: { capabilities?: string[] | null; recorded?: () => boolean } = {}) {
  const events: any[] = [];
  const written: any[] = [];
  const interrupts: any[] = [];
  let live: any;
  const query = ({ prompt, options }: any) => {
    const probe = options.persistSession === false;
    const out: any[] = [];
    let wake = () => {};
    let ended = false;
    let failure: Error | null = null;
    const handle: any = {
      emit: (msg: any) => { out.push({ session_id: SID, ...msg }); wake(); },
      end: (error: Error | null = null) => { failure = error; ended = true; wake(); },
    };
    if (!probe) {
      live = handle;
      void (async () => { for await (const msg of prompt) written.push(msg); })();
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
    gen.accountInfo = async () => API_ACCOUNT;
    gen.supportedCommands = async () => [];
    gen.interrupt = async (options: any) => {
      interrupts.push(options);
      return { still_queued: [], cancelled: options.cancelQueued ? written.slice(1).map((m) => m.uuid) : [] };
    };
    gen.close = async () => handle.end();
    return gen;
  };
  const mgr = new ClaudeSdkSessionManager({
    env: { DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin, HOME: "/home/owner", DOMIOS_RUNTIME_BILLING_METHOD: "api" },
    nodeVersion: "v22.14.0",
    emit: (msg: any) => events.push(msg),
    sdkLoader: async () => ({
      version: PINNED_SDK_VERSION,
      module: { query, getSessionMessages: async () => [
        { type: "user", uuid: "earlier" },
        ...(recorded() ? written.map((m) => ({ type: "user", uuid: m.uuid })) : []),
      ] },
    }),
  } as any);
  await mgr.handle("initialize", { cwd: tmpDir });
  await mgr.handle("session/resume", { threadId: SID, cwd: tmpDir });
  let outcome: any = null;
  const turn = mgr.handle("turn/start", {
    prompt: "work", turnId: "t1", sendId: "s1", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
  }).then((value: any) => { outcome = value; return value; });
  await flush();
  const echo = (msg: any) => live.emit({
    type: "user", isReplay: true, uuid: msg.uuid, parent_tool_use_id: null, message: msg.message,
  });
  if (capabilities) live.emit({ type: "system", subtype: "init", capabilities });
  echo(written[0]);
  await flush();
  return {
    mgr, events, written, interrupts, turn, echo,
    emit: (msg: any) => live.emit(msg),
    end: (error?: Error) => live.end(error),
    steer: (sendId: string, extra: any = {}) => mgr.handle("turn/steer", {
      threadId: SID, turnId: "t1", sendId, prompt: `text ${sendId}`,
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN, ...extra,
    }),
    result: (uuids: string[], extra: any = {}) => live.emit({
      type: "result", subtype: "success", is_error: false,
      user_message_uuid: uuids[0], user_message_uuids: uuids, ...extra,
    }),
    lifecycle: (uuid: string, state: string) => live.emit({ type: "command_lifecycle", command_uuid: uuid, state }),
    settled: async () => { await flush(); await flush(); return outcome; },
    delivered: () => events.filter((e) => e.method === "user/delivered").map((e) => [e.params.sendId, e.params.turnId]),
    completions: () => events.filter((e) => e.method === "turn/completed").length,
  };
}

const declined = (promise: Promise<any>) => assert.rejects(promise, (error: any) => error.rpcCode === -32096);

try {
  // 1. Two messages reach the CLI at once, in order; only their own echoes deliver them, each once.
  {
    const t = await runningTurn();
    const replies = await Promise.all([t.steer("a"), t.steer("b")]);
    assert.deepEqual(replies.map((r: any) => [r.sendId, r.queued]), [["a", true], ["b", true]]);
    await flush();
    const [p, a, b] = t.written;
    assert.deepEqual(t.written.map((m) => m.message.content.at(-1).text), ["work", "text a", "text b"]);
    assert.deepEqual([a.priority, b.priority], ["next", "next"]);
    assert.deepEqual(t.delivered(), [["s1", "t1"]]);
    for (const m of [a, b, a]) t.echo(m);
    await flush();
    assert.deepEqual(t.delivered(), [["s1", "t1"], ["a", "t1"], ["b", "t1"]]);
    t.result([p.uuid, a.uuid, b.uuid]);
    assert.equal((await t.turn).status, "completed");
    assert.equal(t.written.length, 3);
    await declined(t.steer("after"));
    await t.mgr.close();
  }

  // 2. Messages that miss the last tool boundary are answered one native turn each, all in this turn.
  for (const first of [{}, { subtype: "error_max_turns", is_error: true }]) {
    const t = await runningTurn();
    await t.steer("a");
    await t.steer("b");
    await flush();
    const [p, a, b] = t.written;
    t.result([p.uuid], first);
    assert.equal(await t.settled(), null);
    t.lifecycle(p.uuid, "completed");
    t.lifecycle(a.uuid, "started");
    t.echo(a);
    t.emit({ type: "assistant", message: { id: "late", content: [{ type: "text", text: "late answer" }] } });
    t.result([a.uuid]);
    assert.equal(await t.settled(), null);
    t.echo(b);
    t.result([b.uuid]);
    assert.equal((await t.turn).status, "completed");
    assert.equal(t.completions(), 1);
    assert.deepEqual(t.delivered().slice(1), [["a", "t1"], ["b", "t1"]]);
    const late = t.events.find((e) => e.params?.item?.content === "late answer");
    assert.equal(late.params.turnId, "t1");
    await t.mgr.close();
  }

  // 3. The CLI drops the unread message, or answers it without an echo: the turn ends, unconfirmed.
  for (const lose of ["cancelled", "answered"]) {
    const t = await runningTurn();
    await t.steer("a");
    await flush();
    const [p, a] = t.written;
    t.result([p.uuid]);
    assert.equal(await t.settled(), null);
    if (lose === "cancelled") t.lifecycle(a.uuid, "cancelled");
    else t.result([a.uuid]);
    assert.equal((await t.turn).status, "completed");
    assert.deepEqual(t.delivered(), [["s1", "t1"]]);
    assert.equal(t.written.length, 2);
    await t.mgr.close();
  }

  // 4. Stop withdraws unread messages before the turn ends. Only a cancelled message that the
  //    transcript never recorded is reported unread; a read one never is.
  for (const recorded of [false, true]) {
    const t = await runningTurn({ recorded: () => recorded });
    await t.steer("read");
    await t.steer("a");
    await flush();
    t.echo(t.written[1]);
    await flush();
    await t.mgr.handle("turn/interrupt", { threadId: SID, turnId: "t1" });
    assert.equal((await t.turn).status, "interrupted");
    assert.deepEqual(t.interrupts, [{ cancelQueued: true }]);
    assert.deepEqual(t.delivered(), [["s1", "t1"], ["read", "t1"]]);
    const ends = t.events.filter((e) => ["user/withdrawn", "turn/completed"].includes(e.method));
    assert.deepEqual(ends.map((e) => [e.method, e.params.sendId]), [
      ...(recorded ? [] : [["user/withdrawn", "a"]]),
      ["turn/completed", undefined],
    ]);
    await t.mgr.close();
  }

  // 5. A CLI that dies while answering a late message has not completed the turn.
  {
    const t = await runningTurn();
    await t.steer("a");
    await flush();
    t.result([t.written[0].uuid]);
    t.echo(t.written[1]);
    await flush();
    t.end();
    assert.equal((await t.turn).status, "failed");
    await t.mgr.close();
  }

  // 6. Declines write nothing: a command, another turn, or a CLI that cannot report dropped messages.
  {
    const t = await runningTurn();
    await declined(t.steer("a", { prompt: " /compact" }));
    await declined(t.steer("a", { turnId: "t0" }));
    await assert.rejects(t.steer("a", { attachments: [{ id: "x", mimeType: "image/tiff", data: "AA==" }] }));
    assert.equal(t.written.length, 1);
    t.result([t.written[0].uuid]);
    await t.turn;
    await t.mgr.close();
  }
  {
    const t = await runningTurn({ capabilities: [] });
    await declined(t.steer("a"));
    assert.equal(t.written.length, 1);
    await t.mgr.close();
  }

  // 7. An image rides with its message.
  {
    const t = await runningTurn();
    await t.steer("a", { attachments: [{ id: "x", mimeType: "image/png", data: "AA==" }] });
    await flush();
    assert.deepEqual(t.written[1].message.content.map((block: any) => block.type), ["image", "text"]);
    await t.mgr.close();
  }

  console.log("sdk-host-mid-turn-input.test.ts: all assertions passed");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
