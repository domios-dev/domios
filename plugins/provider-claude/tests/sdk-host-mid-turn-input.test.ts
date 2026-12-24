import assert from "node:assert/strict";
import { DIRECT_LOCAL_OWNER_ORIGIN, LIMITED_PEER_ORIGIN } from "../sdk-host/environment.mjs";
import { createMidTurnInput, steerRunningTurn } from "../sdk-host/midTurnInput.mjs";
import { MAX_RECORD_BYTES } from "../sdk-host/transcriptWindow.mjs";
import { SID, cleanup, liveTurn } from "./fixtures/live-turn";

const NOTIFICATION = { kind: "task-notification", producer: "session-task" };
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** One running turn whose CLI frames the test writes by hand, in the order the real CLI sent them. */
async function runningTurn({
  capabilities = ["msg_lifecycle_v1"] as string[],
  options = {},
}: { capabilities?: string[]; options?: Record<string, unknown> } = {}) {
  const t = await liveTurn(options);
  const { live, events, written, mgr } = t;
  const interrupts: any[] = [];
  const result = (uuids: string[], extra: any = {}) => live.emit({
    type: "result", subtype: "success", is_error: false,
    ...(uuids.length ? { user_message_uuid: uuids[0], user_message_uuids: uuids } : {}), ...extra,
  });
  const stopResult = () => result([], { subtype: "error_during_execution", is_error: true });
  live.onInterrupt = async (asked: any) => {
    interrupts.push(asked);
    stopResult();
    return { still_queued: [], cancelled: asked.cancelQueued ? written.slice(1).map((m) => m.uuid) : [] };
  };
  live.emit({ type: "system", subtype: "init", capabilities });
  await t.acceptUser();
  await flush();
  let outcome: any = null;
  const turn = t.turn.then(({ value, error }: any) => { if (error) throw error; outcome = value; return value; });
  const named = (method: string) => events.filter((e) => e.method === method).map((e) => e.params);
  return {
    mgr, events, written, interrupts, turn, live, named, result, stopResult, record: t.record,
    emit: live.emit, end: live.end,
    echo: (msg: any) => live.emit({
      type: "user", isReplay: true, uuid: msg.uuid, parent_tool_use_id: null, message: msg.message,
    }),
    steer: (sendId: string, extra: any = {}) => mgr.handle("turn/steer", {
      threadId: SID, turnId: "t1", sendId, prompt: `text ${sendId}`,
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN, ...extra,
    }),
    lifecycle: (uuid: string, state: string) => live.emit({ type: "command_lifecycle", command_uuid: uuid, state }),
    settled: async () => { await flush(); await flush(); return outcome; },
    delivered: () => named("user/delivered").map((p) => [p.sendId, p.turnId]),
    completions: () => named("turn/completed").length,
    say: (id: string, text: string) => live.emit({
      type: "assistant", parent_tool_use_id: null, message: { id, content: [{ type: "text", text }] },
    }),
    said: () => named("item/completed").filter((p) => p.item.type === "assistant").map((p) => [p.turnId, p.item.content]),
    startTask: (id: string) => live.emit({
      type: "system", subtype: "task_started", task_id: id, tool_use_id: `call-${id}`, task_type: "local_bash", is_backgrounded: true,
    }),
    finishTask: (id: string) => live.emit({
      type: "system", subtype: "task_notification", task_id: id, tool_use_id: `call-${id}`, status: "completed",
    }),
    openCliTurn: async () => {
      live.emit({ type: "system", subtype: "init", capabilities });
      live.emit({ type: "system", subtype: "status", status: "requesting" });
      await flush();
      return mgr.activeTurn?.turnId as string;
    },
    cliResult: () => result([], { num_turns: 1, origin: NOTIFICATION }),
  };
}

const declined = (promise: Promise<any>) => assert.rejects(promise, (error: any) => error.rpcCode === -32096);

try {
  // 0. The order of sending holds, also when a later message is prepared first.
  {
    const written: string[] = [];
    const turn: any = { turnId: "t", midTurn: createMidTurnInput({ capability: { note() {}, proven: async () => true } as any }) };
    turn.push = (message: any) => { written.push(message.text); return true; };
    let first = () => {};
    const marks = [new Promise<void>((resolve) => { first = resolve; }), Promise.resolve()];
    const steer = (prompt: string) => steerRunningTurn({
      params: { threadId: "s", turnId: "t", sendId: prompt, prompt }, getTurn: () => turn, session: { sessionId: "s" },
      buildMessage: (text: string) => ({ text }), describeAttachments: () => [], markTranscript: () => marks.shift(),
      decline: (reason: string) => { throw new Error(reason); },
    } as any);
    const sent = [steer("a"), steer("b")];
    await flush();
    first();
    await Promise.all(sent);
    assert.deepEqual(written, ["a", "b"]);
  }

  // 1. Two messages reach the CLI at once, in order; only their own echoes deliver them, each once.
  {
    const t = await runningTurn();
    const replies = await Promise.all([t.steer("a"), t.steer("b")]);
    assert.deepEqual(replies.map((r: any) => [r.sendId, r.queued]), [["a", true], ["b", true]]);
    await flush();
    const [p, a, b] = t.written;
    assert.deepEqual(t.written.map((m) => m.message.content.at(-1).text), ["continue", "text a", "text b"]);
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
  //    An unfinished or unreadably large record after it leaves the question open.
  const queued = (uuid: string) => `${JSON.stringify({
    type: "attachment", uuid: "stored", attachment: { type: "queued_command", prompt: "opaque", source_uuid: uuid },
  })}\n`;
  const afterwards: Array<[boolean, (uuid: string) => string]> = [
    [true, () => ""],
    [true, () => queued("another")],
    [false, queued],
    [false, (uuid) => queued(uuid).trimEnd()],
    [false, () => `${JSON.stringify({ type: "user", uuid: "big", message: { content: "x".repeat(MAX_RECORD_BYTES) } })}\n`],
  ];
  for (const [withdrawn, line] of afterwards) {
    const t = await runningTurn();
    await t.steer("read");
    await t.steer("a");
    await flush();
    t.echo(t.written[1]);
    t.record(line(t.written[2].uuid));
    await flush();
    await t.mgr.handle("turn/interrupt", { threadId: SID, turnId: "t1" });
    t.record("\n");
    assert.equal((await t.turn).status, "interrupted");
    assert.deepEqual(t.interrupts, [{ cancelQueued: true }]);
    assert.deepEqual(t.delivered(), [["s1", "t1"], ["read", "t1"]]);
    const ends = t.events.filter((e) => ["user/withdrawn", "turn/completed"].includes(e.method));
    assert.deepEqual(ends.map((e) => [e.method, e.params.sendId]), [
      ...(withdrawn ? [["user/withdrawn", "a"]] : []),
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
    await declined(t.steer("a", { hostTurnOrigin: LIMITED_PEER_ORIGIN }));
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

  // 7. An image tag rides as path text only with no base64 image block.
  {
    const t = await runningTurn();
    const prompt = 'check <domios type="attachment" kind="image" path="/tmp/shot.png" />';
    await t.steer("a", { prompt, attachments: [{ id: "x", mimeType: "image/png", data: "AA==" }] });
    await flush();
    assert.deepEqual(t.written[1].message.content, [{ type: "text", text: prompt }]);
    await t.mgr.close();
  }

  // 8. A message joins a turn Claude started by itself. Claude's own result, which names nobody,
  //    does not end it while the message is unread.
  {
    const t = await runningTurn();
    t.startTask("bg");
    await flush();
    t.result([t.written[0].uuid]);
    await t.turn;
    t.finishTask("bg");
    const cli = await t.openCliTurn();
    assert.match(cli, /^cli-/);
    await t.steer("read", { turnId: cli });
    await t.steer("late", { turnId: cli });
    await flush();
    const [, read, late] = t.written;
    t.echo(read);
    t.say("m1", "task answer");
    t.cliResult();
    await flush();
    assert.equal(t.completions(), 1);
    assert.equal(t.mgr.activeTurn.turnId, cli);
    t.echo(late);
    t.say("m2", "late answer");
    t.result([late.uuid]);
    await flush();
    assert.deepEqual(t.delivered().slice(1), [["read", cli], ["late", cli]]);
    assert.deepEqual(t.said(), [[cli, "task answer"], [cli, "late answer"]]);
    assert.deepEqual(t.named("turn/completed").map((p) => [p.turnId, p.status]), [["t1", "completed"], [cli, "completed"]]);
    // A turn the host still believes in, such as one restored from history, takes nothing.
    for (const turnId of [cli, "restored"]) await declined(t.steer("stale", { turnId }));
    assert.equal(t.written.length, 3);
    await t.mgr.close();
  }

  // 9. A background answer that runs before an unread message ends neither the turn nor the message.
  {
    const t = await runningTurn();
    t.startTask("bg");
    await t.steer("a");
    await flush();
    t.finishTask("bg");
    t.result([t.written[0].uuid]);
    assert.equal(await t.openCliTurn(), "t1");
    t.say("m1", "task answer");
    t.cliResult();
    assert.equal(await t.settled(), null);
    t.echo(t.written[1]);
    t.say("m2", "message answer");
    t.result([t.written[1].uuid]);
    assert.equal((await t.turn).status, "completed");
    assert.equal(t.completions(), 1);
    assert.deepEqual(t.named("turn/started").map((p) => p.turnId), ["t1"]);
    assert.deepEqual(t.delivered(), [["s1", "t1"], ["a", "t1"]]);
    await t.mgr.close();
  }

  // 10. Stop gives the unread message back and keeps the process: the background command still reports.
  //     The cancellation may come in the receipt or as a lifecycle frame after the result.
  for (const proof of ["receipt", "lifecycle"]) {
    const t = await runningTurn();
    t.startTask("bg");
    await t.steer("a");
    await flush();
    const [, a] = t.written;
    if (proof === "lifecycle") {
      t.live.onInterrupt = async () => { t.stopResult(); setImmediate(() => t.lifecycle(a.uuid, "cancelled")); };
    }
    await t.mgr.handle("turn/interrupt", { threadId: SID, turnId: "t1" });
    assert.equal((await t.turn).status, "interrupted");
    assert.equal(t.live.closed, false);
    assert.deepEqual(t.named("user/withdrawn").map((p) => p.sendId), proof === "receipt" ? ["a"] : []);
    t.finishTask("bg");
    const cli = await t.openCliTurn();
    t.say("m1", "task answer");
    t.cliResult();
    await flush();
    assert.deepEqual(t.said(), [[cli, "task answer"]]);
    assert.deepEqual(t.delivered(), [["s1", "t1"]]);
    assert.equal(t.written.length, 2);
    await t.mgr.close();
  }

  // 11. Stop between the two native turns: no further result comes, the cancellation ends the turn.
  {
    const t = await runningTurn();
    await t.steer("a");
    await flush();
    t.result([t.written[0].uuid]);
    assert.equal(await t.settled(), null);
    t.live.onInterrupt = async () => ({ cancelled: [t.written[1].uuid] });
    await t.mgr.handle("turn/interrupt", { threadId: SID, turnId: "t1" });
    assert.equal((await t.turn).status, "interrupted");
    assert.equal(t.live.closed, false);
    assert.deepEqual(t.named("user/withdrawn").map((p) => p.sendId), ["a"]);
    await t.mgr.close();
  }

  // 12. A CLI that never says what became of the message loses its process, so it cannot run it later.
  for (const answer of [{ cancelled: [] }, undefined, "hang"]) {
    const t = await runningTurn({ options: { interruptSettleTimeoutMs: 20 } });
    await t.steer("a");
    await flush();
    t.live.onInterrupt = () => { t.stopResult(); return answer === "hang" ? new Promise(() => {}) : Promise.resolve(answer); };
    await t.mgr.handle("turn/interrupt", { threadId: SID, turnId: "t1" });
    assert.equal((await t.turn).status, "interrupted");
    assert.equal(t.live.closed, true);
    assert.equal(t.named("user/withdrawn").length, 0);
    assert.deepEqual(t.delivered(), [["s1", "t1"]]);
    await t.mgr.close();
  }

  // 13. Steered mid-turn messages merged by the CLI (last uuid on record.uuid, earlier uuids in mergedSendUuids) emit user/delivered in arrival order.
  {
    const t = await runningTurn();
    await Promise.all([t.steer("m2"), t.steer("m3")]);
    await flush();
    const [p, m2, m3] = t.written;
    t.emit({
      type: "user",
      isReplay: true,
      uuid: m3.uuid,
      mergedSendUuids: [m2.uuid],
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: [
          { type: "text", text: "text m2\n" },
          { type: "text", text: "text m3" },
        ],
      },
    });
    await flush();
    assert.deepEqual(
      t.named("user/delivered").map((d) => [d.sendId, d.itemId]),
      [["s1", p.uuid], ["m2", m2.uuid], ["m3", m3.uuid]],
    );
    t.result([p.uuid, m2.uuid, m3.uuid]);
    assert.equal((await t.turn).status, "completed");
    await t.mgr.close();
  }

  console.log("sdk-host-mid-turn-input.test.ts: all assertions passed");
} finally {
  cleanup();
}
