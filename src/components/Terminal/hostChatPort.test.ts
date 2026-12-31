import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { beginHostAttach, createHostList, receiveHostPage, HostTranscriptReader, HostTranscriptUnavailableError,
  type HostTranscriptChange, type HostTranscriptPage } from "@codeterm/chat-core";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { createHostChatPort } from "./hostChatPort";
import { bindRemoteTabEventsTransport, remoteTabEventSubscriptionSnapshot } from "../../lib/remoteTabEvents";
import { createTransportClient, type TransportClient } from "../../lib/transportClient";
import { fireResync } from "../../lib/resync";
import { EVENT_STREAM_READY, setEventStreamId } from "../../lib/eventStreamReady";
import { TERMINAL_VIEWER_RECONNECTED_EVENT } from "../../lib/terminalViewerEvents";
import { HostChatSessionReader } from "./useHostChatReader";
import { clearHostChatPictures, hostChatScope, readHostChatPicture, retainHostChatPicture } from "./hostChatPictures";
import { HostDeliveryProjection } from "./hostDeliveryRows";
import type { DeliverySend } from "./chatDeliveryModel";
import { configureDaemonTransport } from "../../lib/daemonBootstrap";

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

let previousWindow: PropertyDescriptor | undefined;
beforeEach(() => {
  previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: Object.assign(new EventTarget(), { location: { origin: "http://fixture.invalid" } }) });
  configureDaemonTransport({ origin: "http://fixture.invalid", token: "fixture" });
  setEventStreamId("fixture-stream");
});
afterEach(() => {
  __setInvokeForTest(null); __setListenForTest(null);
  clearHostChatPictures();
  setEventStreamId(null);
  if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
  else Reflect.deleteProperty(globalThis, "window");
});

test("an explicit pending unbound page keeps its prior picture until a quiet binding supplies the first real page", async () => {
  let event!: (change: HostTranscriptChange) => void, starts = 0;
  __setListenForTest((async (_name: string, handler: (event: { payload: unknown }) => void) => {
    event = change => handler({ payload: { tab_id: "pending-source", transcript_change: change } });
    return () => {};
  }) as Parameters<typeof __setListenForTest>[0]);
  const pending: HostTranscriptPage = { ...page, epoch: "unbound/tab/nonce", rows: [] };
  const bound: HostTranscriptPage = { ...page, epoch: "bound-visit", rows: [] };
  callsWith((command, args) => command === "chat_start" ? { subscription_id: args.subscriptionId,
    pending: ++starts === 1, transcript: { kind: "page", page: starts === 1 ? pending : bound } } : undefined);
  const initial = beginHostAttach(createHostList()), kept = receiveHostPage(initial, initial.generation, page);
  const reader = new HostTranscriptReader(createHostChatPort("pending-source"), kept), attached = deferred<void>();
  reader.subscribe(() => { if (reader.snapshot().epoch === bound.epoch && reader.snapshot().phase === "attached") attached.resolve(); });
  try {
    await reader.attach();
    assert.equal(reader.snapshot().phase, "pending");
    assert.deepEqual(reader.snapshot().rows.map(row => row.id), ["row"]);
    assert.equal(reader.snapshot().epoch, kept.epoch, "an unbound cut is control metadata, not the visible rows' epoch");
    event({ epoch: bound.epoch, revision: 1, upserts: [], removals: [], appends: [] });
    await attached.promise;
    assert.equal(starts, 2); assert.deepEqual(reader.snapshot().rows, []);
    assert.equal(reader.snapshot().failure, null);
  } finally { reader.close(); }
});

for (const reason of ["no_source", "missing", "unreadable", "provider_removed"] as const) test(`typed ${reason} keeps the picture and the source detail, then Retry can replace it`, async () => {
  __setListenForTest(async () => () => {});
  let unavailable = true;
  const detail = `fixture:${reason}:opaque`;
  callsWith((command, args) => command === "chat_start" ? { subscription_id: args.subscriptionId,
    transcript: unavailable ? { kind: "unavailable", reason, detail } : { kind: "page", page: { ...page, revision: 2 } } } : undefined);
  const initial = beginHostAttach(createHostList()), kept = receiveHostPage(initial, initial.generation, page);
  const reader = new HostTranscriptReader(createHostChatPort("source-failure"), kept);
  try {
    await reader.attach();
    assert.equal(reader.snapshot().phase, "failed");
    assert.deepEqual(reader.snapshot().failure, { reason, detail });
    assert.deepEqual(reader.snapshot().rows.map(row => row.id), ["row"]);
    unavailable = false; await reader.attach();
    assert.equal(reader.snapshot().phase, "attached"); assert.equal(reader.snapshot().failure, null);
  } finally { reader.close(); }
});

for (const changedBinding of [false, true]) test(`a remounted session keeps its latest tab picture before the page, changed binding=${changedBinding}`, async () => {
  __setListenForTest(async () => () => {});
  const secondRequested = deferred<void>(), secondPage = deferred<HostTranscriptPage>();
  let starts = 0;
  callsWith(async (command, args) => {
    if (command !== "chat_start") return;
    const snapshot = ++starts === 1 ? page : (secondRequested.resolve(), await secondPage.promise);
    assert.deepEqual(args.knownCut, starts === 1 || changedBinding ? undefined : { epoch: page.epoch, revision: page.revision },
      "only an exact-scope validated picture may advertise a replay cut");
    return { transcript: { kind: "page", page: snapshot }, subscription_id: args.subscriptionId,
      source_session_id: "newly-created-session", session_binding_nonce: "current-native-binding" };
  });
  const scope = hostChatScope("remount", "session", null), port = createHostChatPort("remount");
  const first = new HostChatSessionReader(scope, "remount", port), firstAttached = deferred<void>();
  first.subscribe(() => { if (first.snapshot().phase === "attached") firstAttached.resolve(); });
  first.open(); await firstAttached.promise; first.close();
  const nextScope = changedBinding ? hostChatScope("remount", null, "changed-binding") : scope;
  const next = new HostChatSessionReader(nextScope, "remount", port, undefined, changedBinding), attached = deferred<void>();
  if (changedBinding) assert.deepEqual(new HostChatSessionReader(nextScope, "remount", port).snapshot().rows, [],
    "a cold unrelated binding cannot borrow an older binding's cached rows");
  assert.deepEqual(new HostChatSessionReader(hostChatScope("unrelated", null, null), "unrelated", port).snapshot().rows, [],
    "a kept picture never crosses tab ownership");
  const projection = new HostDeliveryProjection(next.snapshot().rows);
  const receipt = { id: "local", correlationId: "local", content: "opaque", sentAtMs: 1 };
  const restored: DeliverySend[] = Array.from({ length: 38 }, (_, index) => ({
    id: `old-${index}`, correlationId: `old-${index}`, content: "opaque old outcome", sentAtMs: index, restored: true,
    status: { tab_id: "remount", send_id: `native-old-${index}`, state: "submit_unconfirmed", error: null,
      ledger_id: "ledger", sequence: index + 1, retained_from: 1 },
  }));
  const owned = (["failed", "submit_unconfirmed"] as const).map(state => {
    const own: DeliverySend = { id: `own-${state}`, correlationId: `own-${state}`, content: "opaque own outcome",
      sentAtMs: 40, ownedLocally: true, restored: false,
      status: { tab_id: "remount", send_id: `native-own-${state}`, state, error: null,
        ledger_id: "ledger", sequence: 40, retained_from: 1 } };
    const receipts = [...restored, own];
    return { own, receipts, projection: new HostDeliveryProjection(next.snapshot().rows, receipts) };
  });
  next.subscribe(() => { if (next.snapshot().phase === "attached") attached.resolve(); });
  try {
    assert.deepEqual(next.snapshot().rows.map(row => row.id), ["row"]);
    next.open(); await secondRequested.promise;
    const beforePage = projection.project(next.snapshot(), [receipt]);
    assert.deepEqual(beforePage.rows.map(value => value.row.id), ["row"]);
    assert.deepEqual(beforePage.tail, []);
    for (const own of owned) {
      const before = own.projection.project(next.snapshot(), own.receipts);
      assert.deepEqual(before.rows.map(value => value.row.id), ["row"]);
      assert.deepEqual(before.tail, [], "an existing local outcome waits for the current host answer on remount");
      assert.equal(before.history, undefined);
    }
    secondPage.resolve({ ...page, revision: 2, rows: [{ id: "current", seq: 2, type: "assistant", content: "opaque" }] });
    await attached.promise;
    const afterPage = projection.project(next.snapshot(), [receipt]);
    assert.deepEqual(afterPage.rows.map(value => value.row.id), ["current"]);
    assert.deepEqual(afterPage.tail.map(value => value.id), ["local"]);
    for (const own of owned) {
      const after = own.projection.project(next.snapshot(), own.receipts);
      assert.deepEqual(after.rows.map(value => value.row.id), ["current"]);
      assert.deepEqual(after.tail, [own.own], "this window's own outcome stays outside the restored-outcome disclosure");
      assert.deepEqual(after.history, restored);
      assert.equal(own.projection.project({ ...next.snapshot(), phase: "attaching" }, own.receipts), after,
        "once painted, the own outcome stays in place during the next revalidation too");
    }
    const releaseEarlier = retainHostChatPicture(scope, "remount"); releaseEarlier();
    assert.deepEqual(new HostChatSessionReader(hostChatScope("remount", null, "third-binding"), "remount", port, undefined, true).snapshot().rows.map(row => row.id), ["current"],
      "releasing an earlier reader cannot revive its older picture");
    assert.deepEqual(new HostChatSessionReader(scope, "remount", port, next.snapshot()).snapshot().rows.map(row => row.id), ["current"],
      "returning to an old UI scope keeps the currently painted cut instead of reviving its stale cached visit");
    assert.deepEqual(readHostChatPicture(hostChatScope("remount", "session", "other-binding")).rows, []);
  } finally { first.close(); next.close(); }
});

test("a cancelled Around read never retires a named handoff; only a later attach answer moves it into outcome history", async () => {
  __setListenForTest(async () => () => {});
  const requested = deferred<void>(), reply = deferred<unknown>();
  callsWith(async (command, args) => {
    if (command === "chat_start") return { subscription_id: args.subscriptionId, transcript: { kind: "page", page } };
    if (command === "chat_page") { requested.resolve(); return await reply.promise; }
  });
  const reader = new HostTranscriptReader(createHostChatPort("named-around"));
  const projection = new HostDeliveryProjection();
  const written: DeliverySend = { id: "local", correlationId: "local", content: "opaque", sentAtMs: 1,
    status: { tab_id: "named-around", send_id: "native", state: "written", error: null, ledger_id: "ledger", sequence: 1, retained_from: 1 } };
  const delivered: DeliverySend = { ...written, status: { ...written.status!, state: "delivered", sequence: 2,
    matched_row: { source: { source_session_id: "own", record: { kind: "structured", thread_id: "own", item_id: "provider" } }, ordinal: 1 } } };
  try {
    await reader.attach();
    projection.project(reader.snapshot(), [written], undefined, true);
    assert.deepEqual(projection.project(reader.snapshot(), [delivered], undefined, true).tail, [delivered]);
    const controller = new AbortController();
    const locating = reader.locate({ epoch: page.epoch, id: "older" }, controller.signal);
    const cancelled = assert.rejects(locating, error => error === controller.signal.reason);
    await requested.promise;
    assert.deepEqual(projection.project(reader.snapshot(), [delivered], undefined, true).tail, [delivered]);
    controller.abort(); reply.resolve({ transcript: { kind: "unavailable", reason: "history_unavailable" } }); await cancelled;
    assert.deepEqual(projection.project(reader.snapshot(), [delivered], undefined, true).tail, [delivered]);
    await reader.attach();
    const after = projection.project(reader.snapshot(), [delivered], undefined, true);
    assert.deepEqual(after.tail, []); assert.deepEqual(after.history, [delivered]);
  } finally { reader.close(); }
});

test("effect close and reopen owns a fresh reader, and a late page from the previous mount cannot replace it", async () => {
  __setListenForTest(async () => () => {});
  const requested = deferred<void>(), oldReply = deferred<HostTranscriptPage>(), attached = deferred<void>();
  let starts = 0;
  callsWith(async (command, args) => {
    if (command !== "chat_start") return;
    const snapshot = ++starts === 1 ? (requested.resolve(), await oldReply.promise)
      : { ...page, revision: 2, rows: [{ id: "current", seq: 2, type: "assistant" as const, content: "opaque" }] };
    return { transcript: { kind: "page", page: snapshot }, subscription_id: args.subscriptionId, source_session_id: "session", session_binding_nonce: null };
  });
  const scope = hostChatScope("effect", "session", null), session = new HostChatSessionReader(scope, "effect", createHostChatPort("effect"));
  session.subscribe(() => { if (session.snapshot().phase === "attached") attached.resolve(); });
  try {
    session.open(); await requested.promise; session.close(); session.open(); await attached.promise;
    oldReply.resolve(page); await oldReply.promise;
    assert.deepEqual(session.snapshot().rows.map(row => row.id), ["current"]);
    assert.equal(starts, 2);
  } finally { session.close(); }
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(next => { resolve = next; });
  return { promise, resolve };
}

function remoteCarrier(automaticallyReady = true) {
  const streams: { receive: Parameters<TransportClient["subscribe"]>[1]; options: NonNullable<Parameters<TransportClient["subscribe"]>[2]> }[] = [];
  const transport = createTransportClient({ origin: "http://fixture.invalid", token: "fixture" });
  bindRemoteTabEventsTransport({ ...transport, subscribe(_path, receive, options = {}) {
    streams.push({ receive, options });
    let ended = false;
    const stop = () => { if (!ended) { ended = true; options.onEnd?.({ reason: "abort" }); } };
    options.signal?.addEventListener("abort", stop, { once: true });
    if (automaticallyReady) void Promise.resolve().then(() => { if (!options.signal?.aborted) options.onReady?.(); });
    return stop;
  } });
  return streams;
}

for (const carrier of ["local", "mesh"] as const) test(`${carrier} waits for carrier acknowledgement before taking the page and retains the change after its cut`, async () => {
  const registered = deferred<void>(), requested = deferred<void>(), response = deferred<HostTranscriptPage>();
  const streams = carrier === "mesh" ? remoteCarrier(false) : null;
  const tabId = streams ? "mesh:peer/tab" : "tab";
  let localChange: (event: HostTranscriptChange) => void = () => {};
  __setListenForTest((async (_event: string, handler: (event: { payload: { tab_id: string; transcript_change: HostTranscriptChange } }) => void) => {
    localChange = change => handler({ payload: { tab_id: "tab", transcript_change: change } });
    registered.resolve(); return () => {};
  }) as Parameters<typeof __setListenForTest>[0]);
  if (!streams) setEventStreamId(null);
  const calls = callsWith(async (command, args) => {
    if (command !== "chat_start") return;
    requested.resolve();
    return { transcript: { kind: "page", page: await response.promise }, subscription_id: args.subscriptionId };
  });
  const reader = new HostTranscriptReader(createHostChatPort(tabId)), painted: string[][] = [];
  reader.subscribe(() => { if (reader.snapshot().phase === "attached") painted.push(reader.snapshot().rows.map(row => row.id)); });
  try {
    const attaching = reader.attach();
    if (streams) assert.equal(streams.length, 1);
    else await registered.promise;
    assert.equal(calls.filter(value => value.command === "chat_start").length, 0);
    if (streams) streams[0].options.onReady?.();
    else setEventStreamId("acknowledged-local-stream");
    await requested.promise;
    if (streams) await streams[0].receive("message", { boot: "boot", seq: 1, event_type: "tab-chat-msg-tab", data: { tab_id: "tab", transcript_change: change } });
    else localChange(change);
    response.resolve(page); await attaching;
    assert.deepEqual(painted, [["row", "next"]]);
    assert.equal(calls.filter(value => value.command === "chat_start").length, 1);
  } finally { response.resolve(page); reader.close(); }
});

for (const closed of [0, 1]) test(`two composite-tab readers keep the survivor's real bridge stream when reader ${closed} closes`, async () => {
  const streams = remoteCarrier(), tabId = "mesh:peer/tab";
  const calls = callsWith((command, args) => command === "chat_start" ? {
    transcript: { kind: "page", page }, subscription_id: args.subscriptionId, source_session_id: "session", session_binding_nonce: null,
  } : undefined);
  const port = createHostChatPort(tabId), readers = [new HostTranscriptReader(port), new HostTranscriptReader(port)];
  try {
    await readers[0].attach(); await readers[1].attach();
    assert.equal(streams.length, 1, "the production mesh bridge has one shared subscription");
    readers[closed].close();
    assert.equal(streams[0].options.signal?.aborted, false);
    await streams[0].receive("message", { boot: "boot", seq: 1, event_type: "tab-chat-msg-tab", data: { tab_id: "tab", transcript_change: change } });
    assert.deepEqual(readers[1 - closed].snapshot().rows.map(row => row.id), ["row", "next"]);
    assert.equal(calls.filter(value => value.command === "chat_stop").length, 1);
  } finally { readers.forEach(reader => reader.close()); }
  assert.equal(streams[0].options.signal?.aborted, true);
  assert.equal(remoteTabEventSubscriptionSnapshot(`tab-chat-msg-${tabId}`), null);
});

test("a quiet mesh reconnect reattaches the authoritative page without waiting for another row event", async () => {
  const streams = remoteCarrier(), attached = deferred<void>();
  let starts = 0;
  const calls = callsWith((command, args) => command === "chat_start" ? {
    transcript: { kind: "page", page: ++starts === 1 ? page : { ...page, epoch: "new-source", rows: [] } },
    subscription_id: args.subscriptionId, source_session_id: "session", session_binding_nonce: null,
  } : undefined);
  const reader = new HostTranscriptReader(createHostChatPort("mesh:peer/tab"));
  reader.subscribe(() => { if (reader.snapshot().epoch === "new-source" && reader.snapshot().phase === "attached") attached.resolve(); });
  try {
    await reader.attach();
    await streams[0].receive("message", { boot: "boot", seq: 1, event_type: "heartbeat", data: {} });
    streams[0].options.onEnd?.({ reason: "eof" });
    await attached.promise;
    assert.equal(starts, 2);
    assert.deepEqual(reader.snapshot().rows, []);
    assert.ok(calls.filter(value => value.command === "chat_start").every(value => value.args.knownCut == null));
  } finally { reader.close(); }
});

for (const carrier of ["mesh-overflow", "local-resync", "local-reconnect", "local-stream-ready"] as const) test(`${carrier} during an attach is coalesced and cannot paint a cut captured before recovery`, async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: new EventTarget() });
  const streams = carrier === "mesh-overflow" ? remoteCarrier() : null;
  __setListenForTest(async () => () => {});
  const captured = deferred<void>(), first = deferred<unknown>();
  let starts = 0;
  const calls = callsWith(async (command, args) => {
    if (command !== "chat_start") return;
    starts++;
    const transcript = starts === 1 ? (captured.resolve(), await first.promise) : { kind: "page", page: { ...page, epoch: "after-recovery", rows: [] } };
    return { transcript, subscription_id: args.subscriptionId, source_session_id: "session", session_binding_nonce: null };
  });
  const reader = new HostTranscriptReader(createHostChatPort(streams ? "mesh:peer/tab" : "tab"));
  const epochs: (string | null)[] = [];
  reader.subscribe(() => { if (reader.snapshot().phase === "attached") epochs.push(reader.snapshot().epoch); });
  try {
    const attaching = reader.attach(); await captured.promise;
    for (let index = 0; index < 3; index++) {
      if (streams) await streams[0].receive("message", { event_type: "overflow", data: {} });
      else if (carrier === "local-resync") fireResync("overflow");
      else window.dispatchEvent(new Event(carrier === "local-reconnect" ? TERMINAL_VIEWER_RECONNECTED_EVENT : EVENT_STREAM_READY));
    }
    assert.equal(starts, 1, "pending recovery signals do not start parallel attaches");
    first.resolve({ kind: "page", page }); await attaching;
    assert.equal(starts, 2); assert.deepEqual(epochs, ["after-recovery"]);
    reader.close();
    if (streams) await streams[0].receive("message", { event_type: "overflow", data: {} });
    else fireResync("overflow");
    assert.equal(calls.filter(value => value.command === "chat_start").length, 2);
  } finally {
    reader.close();
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("mesh recovery bursts do not cancel a deferred replacement on separate event turns", async () => {
  const streams = remoteCarrier(), captured = deferred<void>(), replacement = deferred<HostTranscriptPage>();
  const attached = deferred<void>();
  let starts = 0;
  callsWith(async (command, args) => {
    if (command !== "chat_start") return;
    starts++;
    const next = starts === 1 ? page : (captured.resolve(), await replacement.promise);
    return { transcript: { kind: "page", page: next }, subscription_id: args.subscriptionId };
  });
  const reader = new HostTranscriptReader(createHostChatPort("mesh:peer/tab"));
  reader.subscribe(() => {
    if (reader.snapshot().phase === "attached" && reader.snapshot().epoch === "replacement") attached.resolve();
  });
  try {
    await reader.attach();
    await streams[streams.length - 1].receive("message", { event_type: "overflow", data: {} });
    await captured.promise;
    for (let turn = 0; turn < 3; turn++) {
      await streams[streams.length - 1].receive("message", { event_type: "overflow", data: {} });
      await Promise.resolve();
      assert.equal(starts, 2);
    }
    replacement.resolve({ ...page, epoch: "replacement" });
    await attached.promise;
    assert.equal(starts, 2);
    assert.equal(reader.snapshot().phase, "attached");
  } finally { replacement.resolve(page); reader.close(); }
});

for (const supersession of ["interrupted", "manual"] as const) test(`a ${supersession} replacement releases recovery ownership for the next loss`, async () => {
  __setListenForTest(async () => () => {});
  const secondRequested = deferred<void>(), held = deferred<HostTranscriptPage>();
  const recovered = deferred<void>(), nextLoss = deferred<void>();
  let starts = 0;
  callsWith(async (command, args) => {
    if (command !== "chat_start") return;
    starts++;
    if (starts === 2) {
      secondRequested.resolve();
      if (supersession === "interrupted") throw new DOMException("Interrupted read", "AbortError");
      await held.promise;
    }
    return { transcript: { kind: "page", page }, subscription_id: args.subscriptionId };
  });
  const reader = new HostTranscriptReader(createHostChatPort("tab"));
  reader.subscribe(() => {
    if (reader.snapshot().phase !== "attached") return;
    if (starts === 3) recovered.resolve();
    if (starts === 4) nextLoss.resolve();
  });
  try {
    await reader.attach();
    fireResync("overflow"); await secondRequested.promise;
    if (supersession === "manual") await reader.attach();
    await recovered.promise;
    fireResync("overflow"); await nextLoss.promise;
    assert.equal(starts, 4);
    assert.equal(reader.snapshot().phase, "attached");
  } finally { held.resolve(page); reader.close(); }
});

test("mount on ready carrier A catches up exactly once on the first acknowledged carrier B", async () => {
  __setListenForTest(async () => () => {});
  setEventStreamId("carrier-A");
  const caughtUp = deferred<void>();
  const calls = callsWith((command, args) => command === "chat_start"
    ? { transcript: { kind: "page", page }, subscription_id: args.subscriptionId } : undefined);
  const reader = new HostTranscriptReader(createHostChatPort("tab"));
  reader.subscribe(() => {
    if (reader.snapshot().phase === "attached" && calls.filter(call => call.command === "chat_start").length === 2) caughtUp.resolve();
  });
  try {
    await reader.attach();
    setEventStreamId("carrier-B"); await caughtUp.promise;
    const starts = calls.filter(call => call.command === "chat_start");
    assert.equal(starts.length, 2);
    assert.deepEqual(starts[1].args.knownCut, { epoch: page.epoch, revision: page.revision });
  } finally { reader.close(); }
});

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
  const port = createHostChatPort("tab");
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
  const port = createHostChatPort("tab"), controller = new AbortController();
  const release = await port.subscribe(() => {}, controller.signal, () => {});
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

test("successive older reads use the first loaded host ID from the first request onward", async () => {
  __setListenForTest(async () => () => {});
  const rows = Array.from({ length: 6 }, (_, index) => ({ id: `own-${index}`, seq: index, type: "assistant", content: "opaque" }));
  const tail = { ...page, rows: rows.slice(4), start: 900, end: 1000, older: "available" as const };
  const calls = callsWith((command, args) => {
    if (command === "chat_start") return { subscription_id: args.subscriptionId, transcript: { kind: "page", page: tail } };
    assert.equal(command, "chat_page", "older reads must never fall back to offset backfill");
    assert.equal(args.epoch, page.epoch);
    const target = args.target as { kind: string; id: string };
    assert.equal(target.kind, "before");
    const end = rows.findIndex(row => row.id === target.id), start = Math.max(0, end - 2);
    return { transcript: { kind: "page", page: { ...page, rows: rows.slice(start, end), start: start * 100,
      end: end * 100, older: start === 0 ? "complete" : "available" } } };
  });
  const reader = new HostTranscriptReader(createHostChatPort("older-rounds"));
  try {
    await reader.attach(); await reader.older(); await reader.older();
    assert.deepEqual(calls.filter(call => call.command === "chat_page").map(call => call.args.target), [
      { kind: "before", id: "own-4" }, { kind: "before", id: "own-2" },
    ]);
    assert.deepEqual(reader.snapshot().rows.map(row => row.id), rows.map(row => row.id));
    assert.equal(reader.snapshot().older, "complete");
  } finally { reader.close(); }
});

test("a failed or cancelled attachment releases only its own minted subscription, including a late native reply", async () => {
  __setListenForTest(async () => () => {});
  let resolve!: (value: unknown) => void, captured!: () => void;
  const started = new Promise<void>(next => { captured = next; });
  const late = new Promise<unknown>(next => { resolve = next; });
  let delayed = false;
  const calls = callsWith(command => {
    if (command !== "chat_start") return;
    if (delayed) { captured(); return late; }
    return { transcript: { kind: "page", page }, subscription_id: "foreign-reader", source_session_id: "session", session_binding_nonce: null };
  });
  const port = createHostChatPort("tab"), controller = new AbortController();
  await port.subscribe(() => {}, controller.signal, () => {});
  await assert.rejects(port.page(controller.signal, null), /does not belong/);
  const own = calls.find(value => value.command === "chat_start")!.args.subscriptionId;
  assert.deepEqual(calls.filter(value => value.command === "chat_stop").map(value => value.args.subscriptionId), [own]);
  controller.abort();
  delayed = true;
  const second = new AbortController(), release = await port.subscribe(() => {}, second.signal, () => {});
  const reading = port.page(second.signal, null);
  await started; second.abort();
  await assert.rejects(reading, error => error instanceof Error && error.name === "AbortError");
  const starts = calls.filter(value => value.command === "chat_start");
  const latest = starts[starts.length - 1].args.subscriptionId;
  resolve({ transcript: { kind: "page", page }, subscription_id: latest, source_session_id: "session", session_binding_nonce: null });
  await late;
  release();
  assert.ok(calls.filter(value => value.command === "chat_stop").every(value => value.args.subscriptionId === own || value.args.subscriptionId === latest));
});

test("first visible stored anchors and refused-prefix resident anchors both admit public older reads", async () => {
  __setListenForTest(async () => () => {});
  for (const unreadable of [false, true]) {
    const tail = { id: unreadable ? "live" : "stored-tail", seq: 10, type: "assistant", content: "opaque tail" };
    const initial: HostTranscriptPage = { ...page, rows: [tail], start: 10, end: 11, older: "available" };
    const earlier: HostTranscriptPage = { ...page, rows: [{ id: "stored-first", seq: 1, type: "user", content: "opaque older" }], start: 1, end: 2 };
    let refused = unreadable;
    const calls = callsWith((command, args) => {
      if (command === "chat_start") return { subscription_id: args.subscriptionId, pending: false, transcript: { kind: "page", page: initial } };
      if (command === "chat_page") {
        assert.deepEqual(args.target, { kind: "before", id: tail.id });
        assert.equal(args.epoch, initial.epoch);
        if (refused) throw new Error("Provider prefix source is temporarily unreadable");
        return { transcript: { kind: "page", page: earlier } };
      }
    });
    const reader = new HostTranscriptReader(createHostChatPort("prefix-recovery"));
    try {
      await reader.attach();
      assert.equal(reader.snapshot().phase, "attached");
      assert.equal(reader.snapshot().older, "available");
      assert.deepEqual(reader.snapshot().rows.map(row => row.id), [tail.id]);
      if (unreadable) {
        await assert.rejects(reader.older(), /temporarily unreadable/);
        assert.equal(reader.snapshot().phase, "attached");
        assert.equal(reader.snapshot().older, "available");
        assert.deepEqual(reader.snapshot().rows.map(row => row.id), [tail.id]);
        refused = false;
      }
      await reader.older();
      assert.deepEqual(reader.snapshot().rows.map(row => row.id), ["stored-first", tail.id]);
      assert.equal(reader.snapshot().older, "complete");
      assert.equal(calls.filter(call => call.command === "chat_start").length, 1);
      assert.equal(calls.filter(call => call.command === "chat_page").length, unreadable ? 2 : 1);
    } finally { reader.close(); }
  }
});
