import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { HostTranscriptReader, HostTranscriptUnavailableError, type HostTranscriptChange, type HostTranscriptPage } from "@codeterm/chat-core";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { createHostChatPort } from "./hostChatPort";

const page: HostTranscriptPage = { epoch: "source/visit", revision: 1, rows: [{ id: "row", seq: 1, type: "user", content: "opaque" }], start: 0, end: 2, older: "complete" };
const change: HostTranscriptChange = { epoch: page.epoch, revision: 2, upserts: [{ id: "next", seq: 2, type: "assistant", content: "opaque" }], removals: [], appends: [] };
type Args = Record<string, unknown>;
function callsWith(load: (command: string, args: Args) => unknown | Promise<unknown>) {
  const calls: { command: string; args: Args }[] = [];
  __setInvokeForTest((async (command: string, args: Args = {}) => {
    calls.push({ command, args });
    return load(command, args);
  }) as Parameters<typeof __setInvokeForTest>[0]);
  return calls;
}
afterEach(() => { __setInvokeForTest(null); __setListenForTest(null); });

test("the real adapter subscribes before the cut and closing one reader leaves the other reader's lease and events intact", async () => {
  const handlers = new Set<(event: { payload: { tab_id: string; transcript_change?: HostTranscriptChange } }) => void>();
  __setListenForTest((async (event: string, handler: (event: { payload: { tab_id: string; transcript_change?: HostTranscriptChange } }) => void) => {
    assert.equal(event, "tab-chat-msg-tab"); handlers.add(handler); return () => { handlers.delete(handler); };
  }) as Parameters<typeof __setListenForTest>[0]);
  const calls = callsWith((command, args) => {
    if (command === "chat_start") {
      assert.ok(handlers.size > 0);
      return { transcript: { kind: "page", page }, subscription_id: args.subscriptionId, source_session_id: "session", session_binding_nonce: "binding" };
    }
  });
  const port = createHostChatPort("tab", "session", "binding");
  const first = new HostTranscriptReader(port), second = new HostTranscriptReader(port);
  try {
    await first.attach(); await second.attach();
    const starts = calls.filter(value => value.command === "chat_start");
    assert.equal(starts.length, 2); assert.notEqual(starts[0].args.subscriptionId, starts[1].args.subscriptionId);
    first.close();
    assert.equal(handlers.size, 1);
    assert.deepEqual(calls.filter(value => value.command === "chat_stop").map(value => value.args.subscriptionId), [starts[0].args.subscriptionId]);
    for (const handler of handlers) handler({ payload: { tab_id: "other", transcript_change: change } });
    assert.deepEqual(second.snapshot().rows.map(row => row.id), ["row"]);
    for (const handler of handlers) handler({ payload: { tab_id: "tab", transcript_change: change } });
    assert.deepEqual(second.snapshot().rows.map(row => row.id), ["row", "next"]);
  } finally { first.close(); second.close(); }
  assert.equal(handlers.size, 0);
});

test("the adapter carries the exact cut and epoch-ID targets and preserves unavailable separately from transport errors", async () => {
  __setListenForTest(async () => () => {});
  let unavailable: "epoch_changed" | "not_found" | "history_unavailable" | null = null;
  let failure: Error | null = null;
  const calls = callsWith((command, args) => {
    if (failure) throw failure;
    if (command === "chat_start") return { transcript: { kind: "changes", epoch: page.epoch, revision: 2, changes: [change] },
      subscription_id: args.subscriptionId, source_session_id: "session", session_binding_nonce: null };
    return { transcript: unavailable ? { kind: "unavailable", reason: unavailable } : { kind: "page", page } };
  });
  const port = createHostChatPort("tab", "session", null), controller = new AbortController();
  const release = await port.subscribe(() => {}, controller.signal);
  try {
    const cut = { epoch: page.epoch, revision: 1 };
    assert.equal((await port.page(controller.signal, cut)).kind, "changes");
    assert.deepEqual(calls[0].args.knownCut, cut);
    assert.equal(await port.backfill(0, page.epoch, controller.signal, "edge"), page);
    assert.equal(await port.newer("edge", page.epoch, controller.signal), page);
    assert.deepEqual(calls.slice(1).map(value => [value.command, value.args.epoch, value.args.target]), [
      ["chat_page", page.epoch, { kind: "before", id: "edge" }], ["chat_page", page.epoch, { kind: "after", id: "edge" }],
    ]);
    for (const reason of ["epoch_changed", "not_found", "history_unavailable"] as const) {
      unavailable = reason;
      assert.deepEqual(await port.around("target", page.epoch, controller.signal), { kind: "unavailable", reason });
      await assert.rejects(port.newer("edge", page.epoch, controller.signal), error => error instanceof HostTranscriptUnavailableError && error.reason === reason);
    }
    failure = new Error("unreachable");
    await assert.rejects(port.around("target", page.epoch, controller.signal), error => error === failure);
  } finally { release(); controller.abort(); }
});

test("a failed or cancelled attachment releases only its own minted subscription, including a late native reply", async () => {
  __setListenForTest(async () => () => {});
  let resolve!: (value: unknown) => void, captured!: () => void;
  const started = new Promise<void>(next => { captured = next; });
  const late = new Promise<unknown>(next => { resolve = next; });
  let delayed = false;
  const calls = callsWith((command, args) => {
    if (command !== "chat_start") return;
    if (delayed) { captured(); return late; }
    return { transcript: { kind: "page", page }, subscription_id: "foreign-reader", source_session_id: "session", session_binding_nonce: null };
  });
  const port = createHostChatPort("tab", "session", null), controller = new AbortController();
  await port.subscribe(() => {}, controller.signal);
  await assert.rejects(port.page(controller.signal, null), /does not belong/);
  const own = calls.find(value => value.command === "chat_start")!.args.subscriptionId;
  assert.deepEqual(calls.filter(value => value.command === "chat_stop").map(value => value.args.subscriptionId), [own]);
  controller.abort();
  delayed = true;
  const second = new AbortController(), release = await port.subscribe(() => {}, second.signal);
  const reading = port.page(second.signal, null);
  await started; second.abort();
  await assert.rejects(reading, error => error instanceof Error && error.name === "AbortError");
  const latest = calls.filter(value => value.command === "chat_start").at(-1)!.args.subscriptionId;
  resolve({ transcript: { kind: "page", page }, subscription_id: latest, source_session_id: "session", session_binding_nonce: null });
  await late;
  release();
  assert.ok(calls.filter(value => value.command === "chat_stop").every(value => value.args.subscriptionId === own || value.args.subscriptionId === latest));
});
