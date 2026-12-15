// Run: npx tsx src/components/Terminal/useChatSession.attachHydration.test.tsx
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import { clearTranscriptWindows, commitTranscriptBatch, readTranscriptWindow, reconcileTranscriptWindow, useTranscriptWindowSelector } from "./transcriptStore";
import { transcriptRows } from "@codeterm/chat-core";

function assert(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}

function setupHookDom(): void {
  const hookWindow = new Window({ url: "http://localhost/" });
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
    configurable: true,
    value: true,
  });
  Object.defineProperty(globalThis, "window", { configurable: true, value: hookWindow });
  Object.defineProperty(globalThis, "document", { configurable: true, value: hookWindow.document });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: hookWindow.navigator });
  Object.defineProperty(globalThis, "HTMLElement", {
    configurable: true,
    value: hookWindow.HTMLElement,
  });
  Object.defineProperty(globalThis, "Event", { configurable: true, value: hookWindow.Event });
  Object.defineProperty(globalThis, "CustomEvent", {
    configurable: true,
    value: hookWindow.CustomEvent,
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function message(id: string, content = id): NormalizedChatMessage {
  return { id, type: "assistant", content, timestamp: id };
}

interface StartResult {
  kind?: "snapshot" | "unchanged" | "delta";
  cursor?: string;
  file_length?: number;
  text: string;
  start_offset: number;
  offset: number;
  pending: boolean;
  messages?: NormalizedChatMessage[];
  source_session_id: string | null;
  session_binding_nonce: string | null;
  subscription_id?: string | null;
}

type StartFactory = (subscriptionId: string) => Promise<StartResult> | StartResult;
type ChatHandler = (event: {
  payload: {
    tab_id: string;
    messages: NormalizedChatMessage[];
    start_offset?: number;
    offset?: number;
    cursor?: string;
    source_session_id: string | null;
    session_binding_nonce: string | null;
  };
}) => void;

function currentHandler(server: FakeChatServer): ChatHandler | null {
  return server.handler;
}

class FakeChatServer {
  readonly knownWindows: unknown[] = [];
  readonly starts: string[] = [];
  readonly stops: string[] = [];
  readonly subscribers = new Set<string>();
  readonly retiredHandlers: ChatHandler[] = [];
  private readonly startFactories: StartFactory[] = [];
  handler: ChatHandler | null = null;
  listens = 0;
  unlistens = 0;
  statusListeners = 0;
  onListen: ((handler: ChatHandler) => void) | null = null;

  queueStart(factory: StartFactory): void {
    this.startFactories.push(factory);
  }

  install(bridge: {
    __setInvokeForTest: (fn: unknown) => void;
    __setListenForTest: (fn: unknown) => void;
  }): void {
    bridge.__setListenForTest(async (event: string, handler: ChatHandler) => {
      if (event === "chat-send-status") {
        this.statusListeners += 1;
        return () => { this.statusListeners -= 1; };
      }
      assert(event === "tab-chat-msg-tab", `unexpected event ${event}`);
      this.listens += 1;
      this.handler = handler;
      this.onListen?.(handler);
      return () => {
        this.unlistens += 1;
        this.retiredHandlers.push(handler);
        if (this.handler === handler) this.handler = null;
      };
    });
    bridge.__setInvokeForTest(async (command: string, args: Record<string, unknown>) => {
      if (command === "chat_send_status") return [];
      if (command === "chat_start") {
        this.knownWindows.push(args.knownWindow);
        const subscriptionId = String(args.subscriptionId ?? "");
        this.starts.push(subscriptionId);
        const factory = this.startFactories.shift();
        assert(factory, `unexpected chat_start ${this.starts.length}`);
        const result = await factory(subscriptionId);
        if (result.subscription_id) this.subscribers.add(result.subscription_id);
        return result;
      }
      if (command === "chat_stop") {
        const subscriptionId = String(args.subscriptionId ?? "");
        this.stops.push(subscriptionId);
        this.subscribers.delete(subscriptionId);
      }
      return {};
    });
  }

  offset = 1;
  foreignOffset = 0;

  /** Live deltas carry the byte range the tailer consumed, like the production
   *  sink; a foreign stream never advances the own-session cursor. */
  emit(
    messages: NormalizedChatMessage[],
    sourceSessionId: string | null,
    sessionBindingNonce: string | null,
    tabId = "tab",
  ): void {
    const own = tabId === "tab"
      && sourceSessionId === "sid-live"
      && sessionBindingNonce === "nonce-live";
    const start = own ? this.offset : this.foreignOffset;
    const end = start + messages.length;
    if (own) this.offset = end;
    else this.foreignOffset = end;
    this.handler?.({
      payload: {
        tab_id: tabId,
        messages,
        start_offset: start,
        offset: end,
        source_session_id: sourceSessionId,
        session_binding_nonce: sessionBindingNonce,
      },
    });
  }
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

interface Mounted {
  root: Root;
  host: HTMLElement;
  render: (sessionId: string | null, nonce: string | null, active: boolean) => Promise<void>;
  attachmentState: () => string;
  snapshotReady: () => boolean;
  retry: () => void;
  messageIds: () => string[];
}

async function mount(server: FakeChatServer): Promise<Mounted> {
  const bridge = await import("../../lib/bridge");
  const { useChatSession } = await import("./useChatSession");
  server.install(bridge as never);

  let retryFn: () => void = () => {};
  function Harness({
    sessionId,
    nonce,
    active,
  }: {
    sessionId: string | null;
    nonce: string | null;
    active: boolean;
  }) {
    const chat = useChatSession({
      tabId: "tab",
      agentSessionId: sessionId,
      sessionBindingNonce: nonce,
      active,
    });
    retryFn = chat.retry;
    return createElement(
      "section",
      null,
      createElement("output", { "data-testid": "attachment-state" }, chat.attachmentState),
      createElement("output", { "data-testid": "snapshot-ready" }, String(chat.snapshotReady)),
      ...chat.allMessages.map((row) =>
        createElement(
          "div",
          { key: row.id, "data-testid": "chat-message", "data-message-id": row.id },
          row.content,
        ),
      ),
    );
  }

  const host = document.createElement("main");
  document.body.appendChild(host);
  const root = createRoot(host);
  const render = async (sessionId: string | null, nonce: string | null, active: boolean) => {
    await act(async () => {
      root.render(createElement(Harness, { sessionId, nonce, active }));
    });
    await flush();
  };
  await render(null, null, false);
  return {
    root,
    host,
    render,
    attachmentState: () =>
      host.querySelector('[data-testid="attachment-state"]')?.textContent ?? "",
    snapshotReady: () =>
      host.querySelector('[data-testid="snapshot-ready"]')?.textContent === "true",
    retry: () => retryFn(),
    // Row ids are byte-range derived, so the rendered row content (which the
    // fixture sets equal to its logical name) is the stable assertion surface.
    messageIds: () =>
      [...host.querySelectorAll('[data-testid="chat-message"]')].map(
        (node) => node.textContent ?? "",
      ),
  };
}

async function main(): Promise<void> {
  setupHookDom();
  await preAttachLiveNoticesDoNotPaintBeforeSnapshot();
  await cachedWindowAttach();
  await mountThenBind();
  clearTranscriptWindows();
  const server = new FakeChatServer();
  const app = await mount(server);
  const { fireResync } = await import("../../lib/resync");

  assert(server.starts.length === 0, "hidden Chat must not request a snapshot");
  assert(server.listens === 0, "hidden Chat must not own a listener");
  assert(server.statusListeners === 1, "hidden Chat retains delivery-status observation");

  server.queueStart(() => ({
    text: "",
    start_offset: 0,
    offset: 0,
    pending: true,
    source_session_id: null,
    session_binding_nonce: null,
    subscription_id: null,
  }));
  await app.render(null, null, true);
  assert(
    app.attachmentState() === "awaiting_session",
    `null Tab authority must await a session (state=${app.attachmentState()})`,
  );
  assert(app.messageIds().length === 0, "awaiting-session rendered false-success rows");
  await act(async () => {
    server.emit([message("global-candidate")], "newest-global-session", "global-nonce");
  });
  assert(
    app.messageIds().length === 0 && app.attachmentState() === "awaiting_session",
    "unbound Tab adopted a global transcript candidate",
  );

  await app.render(null, null, false);
  assert(server.handler === null, "hidden Chat retained its event listener");
  assert(server.subscribers.size === 0, "hidden Chat retained a subscription");

  await app.render("sid-live", "nonce-live", false);
  assert(Number(server.starts.length) === 1, "hidden authority commit requested a snapshot");
  server.queueStart((subscriptionId) => ({
    text: "",
    start_offset: 0,
    offset: 1,
    pending: false,
    messages: [message("history")],
    source_session_id: "sid-live",
    session_binding_nonce: "nonce-live",
    subscription_id: subscriptionId,
  }));
  await app.render("sid-live", "nonce-live", true);
  assert(app.attachmentState() === "attached", "bounded snapshot did not attach Chat");
  assert(app.messageIds().join(",") === "history", `pre-existing transcript did not render once (${app.messageIds()})`);
  assert(Number(server.subscribers.size) === 1, "visible Chat did not own exactly one subscription");

  const startsBeforeDeltas = server.starts.length;
  await act(async () => {
    server.emit([message("wrong-tab")], "sid-live", "nonce-live", "foreign-tab");
    server.emit([message("wrong-session")], "sid-foreign", "nonce-live");
    server.emit([message("wrong-nonce")], "sid-live", "nonce-stale");
    server.emit([message("current-delta")], "sid-live", "nonce-live");
  });
  assert(
    app.messageIds().join(",") === "history,current-delta",
    `authority filter adopted a foreign or stale delta (${app.messageIds()})`,
  );
  assert(
    server.starts.length === startsBeforeDeltas,
    `a dropped delta forced a re-attach (starts=${server.starts.length})`,
  );

  const startsBeforeResync = server.starts.length;
  // Superseded starts never become subscribers, so the requested-start order is
  // not an index into adoption; the live subscriber is the id resync must stop.
  assert(Number(server.subscribers.size) === 1, "pre-resync attach did not own one subscription");
  const adoptedBeforeResync = [...server.subscribers][0] ?? "";
  const resyncSnapshot = deferred<StartResult>();
  server.queueStart(async (subscriptionId) => ({
    ...await resyncSnapshot.promise,
    subscription_id: subscriptionId,
  }));
  await act(async () => fireResync());
  await flush();
  assert(
    app.messageIds().join(",") === "history,current-delta",
    "in-flight resync cleared the visible transcript",
  );
  resyncSnapshot.resolve({
    text: "",
    start_offset: 0,
    offset: 2,
    pending: false,
    messages: [message("fresh-history")],
    source_session_id: "sid-live",
    session_binding_nonce: "nonce-live",
  });
  await flush();
  assert(server.starts.length === startsBeforeResync + 1, "resync did not request one snapshot");
  assert(app.messageIds().join(",") === "fresh-history", "resync did not atomically replace stale rows");
  assert(Number(server.subscribers.size) === 1, "resync left overlapping subscriptions");
  assert(server.stops.includes(adoptedBeforeResync), "resync did not stop prior subscription");
  assert(!server.subscribers.has(adoptedBeforeResync), "stopped subscription stayed registered");

  const late = deferred<StartResult>();
  await app.render("sid-live", "nonce-live", false);
  server.queueStart(async (subscriptionId) => {
    const result = await late.promise;
    return { ...result, subscription_id: subscriptionId };
  });
  await app.render("sid-live", "nonce-live", true);
  const lateHandler = currentHandler(server);
  const lateSubscription = server.starts[server.starts.length - 1] ?? "";
  await app.render("sid-live", "nonce-live", false);
  late.resolve({
    text: "",
    start_offset: 0,
    offset: 3,
    pending: false,
    messages: [message("late-snapshot")],
    source_session_id: "sid-live",
    session_binding_nonce: "nonce-live",
  });
  await flush();
  assert(!app.messageIds().includes("late-snapshot"), "late cancelled snapshot was adopted");
  assert(server.stops.includes(lateSubscription), "late cancelled subscription was not stopped");

  server.queueStart((subscriptionId) => ({
    text: "",
    start_offset: 0,
    offset: 2,
    pending: false,
    messages: [message("history"), message("current-delta")],
    source_session_id: "sid-live",
    session_binding_nonce: "nonce-live",
    subscription_id: subscriptionId,
  }));
  await app.render("sid-live", "nonce-live", true);
  await act(async () => {
    lateHandler?.({
      payload: {
        tab_id: "tab",
        messages: [message("late-event")],
        source_session_id: "sid-live",
        session_binding_nonce: "nonce-live",
      },
    });
  });
  assert(!app.messageIds().includes("late-event"), "late prior-lifecycle event was adopted");
  assert(app.messageIds().join(",") === "history,current-delta", "reactivation did not converge");

  await act(async () => app.root.unmount());
  await flush();
  assert(server.handler === null, "unmount retained the listener");
  assert(server.subscribers.size === 0, "unmount retained a subscription");
  console.log(
    `PASS attach hydration: snapshots=${server.starts.length} stops=${server.stops.length} listeners=${server.listens}/${server.unlistens}`,
  );
}

async function cachedWindowAttach(): Promise<void> {
  clearTranscriptWindows();
  const server = new FakeChatServer();
  const authority = { source_session_id: "sid-live", session_binding_nonce: "nonce-live" };
  const cursor = (offset: number) => JSON.stringify({ kind: "bytes", epoch: authority, incarnation: "file", offset });
  server.queueStart(subscriptionId => ({
    ...authority, text: "", kind: "snapshot", start_offset: 0, offset: 1,
    file_length: 1, cursor: cursor(1), pending: false, messages: [message("cached")], subscription_id: subscriptionId,
  }));
  let app = await mount(server);
  await app.render("sid-live", "nonce-live", true);
  await act(async () => app.root.unmount());
  server.queueStart(subscriptionId => ({
    ...authority, text: "", kind: "unchanged", start_offset: 1, offset: 1,
    file_length: 1, cursor: cursor(1), pending: false, messages: [], subscription_id: subscriptionId,
  }));
  app = await mount(server);
  await app.render("sid-live", "nonce-live", true);
  assert(app.messageIds().join(",") === "cached", "unchanged attach preserves the cached DOM rows");
  assert(JSON.stringify(server.knownWindows[1]) === JSON.stringify({
    ...authority, end_offset: 1, file_length: 1, cursor: cursor(1),
  }), "remount sends its cached authority, byte end, file length and incarnation cursor");
  await act(async () => {
    currentHandler(server)?.({ payload: { ...authority, tab_id: "tab", start_offset: 1, offset: 2,
      cursor: cursor(2), messages: [message("live-after-unchanged")] } });
  });
  await flush();
  assert(app.messageIds().join(",") === "cached,live-after-unchanged", "unchanged remount re-arms live delta delivery");
  assert(server.subscribers.size === 1, "unchanged remount owns exactly one subscription");
  await act(async () => app.root.unmount());
  server.queueStart(subscriptionId => ({
    ...authority, text: "", kind: "delta", start_offset: 2, offset: 3,
    file_length: 3, cursor: cursor(3), pending: false, messages: [message("appended")], subscription_id: subscriptionId,
  }));
  app = await mount(server);
  await app.render("sid-live", "nonce-live", true);
  assert(app.messageIds().join(",") === "cached,live-after-unchanged,appended", "delta attach appends without replacing the cached window");
  await act(async () => app.root.unmount());
  clearTranscriptWindows();
}

async function mountThenBind(): Promise<void> {
  const server = new FakeChatServer();
  const app = await mount(server);
  try {
    server.queueStart(() => ({
      text: "",
      start_offset: 0,
      offset: 0,
      pending: true,
      source_session_id: null,
      session_binding_nonce: "nonce-live",
      subscription_id: null,
    }));
    await app.render(null, "nonce-live", true);
    assert(app.attachmentState() === "awaiting_session", "fresh Chat must await binding");
    const listensBeforeBinding = server.listens;
    const snapshot = deferred<StartResult>();
    server.queueStart(async (subscriptionId) => ({
      ...await snapshot.promise,
      subscription_id: subscriptionId,
    }));
    await app.render("sid-live", "nonce-live", true);
    assert(server.starts.length === 2, "binding must re-subscribe mounted Chat");
    server.offset = 0;
    await act(async () => {
      server.emit([message("first-answer")], "sid-live", "nonce-live");
      snapshot.resolve({
        text: "",
        start_offset: 0,
        offset: 1,
        pending: false,
        messages: [message("first-answer")],
        source_session_id: "sid-live",
        session_binding_nonce: "nonce-live",
      });
    });
    await flush();
    assert(app.messageIds().join(",") === "first-answer", "first answer must render exactly once");
    await act(async () => server.emit([message("later-answer")], "sid-live", "nonce-live"));
    assert(
      app.messageIds().join(",") === "first-answer,later-answer",
      "mounted Chat must stream later answers after binding",
    );
    assert(server.listens === listensBeforeBinding, "binding must retain the mounted listener");
    assert(server.subscribers.size === 1, "binding must own one live subscription");
  } finally {
    await act(async () => app.root.unmount());
    await flush();
    app.host.remove();
  }
  const remaining: number = server.subscribers.size;
  assert(remaining === 0 && server.handler === null, "fresh Chat leaked its subscription");
  assert(server.statusListeners === 0, "fresh Chat leaked its delivery-status listener");
}

async function preAttachLiveNoticesDoNotPaintBeforeSnapshot(): Promise<void> {
  clearTranscriptWindows();
  const server = new FakeChatServer();
  const snapshot = deferred<StartResult>();
  const notices: NormalizedChatMessage[] = [1, 2, 3, 4, 5].map((index) => ({
    id: `notice:1:${index}`,
    type: "system",
    systemSubtype: "runtime_warning",
    content: `notice-${index}`,
  }));
  // Reproduces a live runtime notice burst arriving on tab-chat-msg-* as soon as
  // the listener registers, before chat_start has returned the stored page.
  server.onListen = (handler) => {
    handler({
      payload: {
        tab_id: "tab",
        messages: notices,
        source_session_id: "sid-live",
        session_binding_nonce: "nonce-live",
      },
    });
  };
  server.queueStart(async (subscriptionId) => ({
    ...await snapshot.promise,
    subscription_id: subscriptionId,
  }));
  const app = await mount(server);
  try {
    await app.render("sid-live", "nonce-live", true);
    assert(
      !app.snapshotReady(),
      `pre-attach live notices must not mark snapshotReady before chat_start resolves (rows=${app.messageIds().join(",")})`,
    );
    assert(
      app.messageIds().length === 0,
      `Frame 1 must not paint notices ahead of stored texts (got ${app.messageIds().join(",")})`,
    );
    await act(async () => {
      snapshot.resolve({
        text: "",
        start_offset: 0,
        offset: 2,
        pending: false,
        messages: [message("user-1"), message("assistant-1")],
        source_session_id: "sid-live",
        session_binding_nonce: "nonce-live",
      });
    });
    await flush();
    assert(app.snapshotReady(), "chat_start snapshot must mark snapshotReady");
    assert(
      app.messageIds().join(",") === "user-1,assistant-1,notice-1,notice-2,notice-3,notice-4,notice-5",
      `Frame 2 must paint stored texts followed once and in order by buffered notices (got ${app.messageIds().join(",")})`,
    );
  } finally {
    await act(async () => app.root.unmount());
    await flush();
    app.host.remove();
    clearTranscriptWindows();
  }

  // Failed attach + retry preserves same-session buffered notices and replays them once after texts.
  const retryServer = new FakeChatServer();
  const retrySnapshot = deferred<StartResult>();
  retryServer.onListen = (handler) => {
    handler({
      payload: {
        tab_id: "tab",
        messages: notices.slice(0, 2),
        source_session_id: "sid-retry",
        session_binding_nonce: "nonce-retry",
      },
    });
  };
  retryServer.queueStart(async () => { throw new Error("transient attach failure"); });
  retryServer.queueStart(async (subscriptionId) => ({
    ...await retrySnapshot.promise,
    subscription_id: subscriptionId,
  }));
  const retryApp = await mount(retryServer);
  try {
    await retryApp.render("sid-retry", "nonce-retry", true);
    assert(retryApp.attachmentState() === "failed", `expected failed state, got ${retryApp.attachmentState()}`);
    assert(retryApp.messageIds().length === 0, "failed attach must not prematurely paint buffered notices");
    await act(async () => { retryApp.retry(); });
    await flush();
    await act(async () => {
      retrySnapshot.resolve({
        text: "",
        start_offset: 0,
        offset: 2,
        pending: false,
        messages: [message("user-1"), message("assistant-1")],
        source_session_id: "sid-retry",
        session_binding_nonce: "nonce-retry",
      });
    });
    await flush();
    assert(
      retryApp.messageIds().join(",") === "user-1,assistant-1,notice-1,notice-2",
      `retry must replay buffered notices once in order after texts (got ${retryApp.messageIds().join(",")})`,
    );
  } finally {
    await act(async () => retryApp.root.unmount());
    await flush();
    retryApp.host.remove();
    clearTranscriptWindows();
  }

  // Authority change drops buffered pre-attach events from the prior session, and the idle buffer is bounded.
  const switchServer = new FakeChatServer();
  const oldSnap = deferred<StartResult>();
  const newSnap = deferred<StartResult>();
  switchServer.onListen = (handler) => {
    for (let index = 1; index <= 70; index += 1) {
      handler({
        payload: {
          tab_id: "tab",
          messages: [{ id: `old-notice-${index}`, type: "system", systemSubtype: "runtime_warning", content: `old-${index}` }],
          source_session_id: "sid-old",
          session_binding_nonce: "nonce-old",
        },
      });
    }
  };
  switchServer.queueStart(async (subscriptionId) => ({ ...await oldSnap.promise, subscription_id: subscriptionId }));
  switchServer.queueStart(async (subscriptionId) => ({ ...await newSnap.promise, subscription_id: subscriptionId }));
  const switchApp = await mount(switchServer);
  try {
    await switchApp.render("sid-old", "nonce-old", true);
    await switchApp.render("sid-new", "nonce-new", true);
    await act(async () => {
      oldSnap.resolve({
        text: "",
        start_offset: 0,
        offset: 1,
        pending: false,
        messages: [message("old-stale")],
        source_session_id: "sid-old",
        session_binding_nonce: "nonce-old",
      });
    });
    await flush();
    await act(async () => {
      newSnap.resolve({
        text: "",
        start_offset: 0,
        offset: 2,
        pending: false,
        messages: [message("new-user"), message("new-reply")],
        source_session_id: "sid-new",
        session_binding_nonce: "nonce-new",
      });
    });
    await flush();
    assert(
      switchApp.messageIds().join(",") === "new-user,new-reply",
      `session switch must drop prior buffered notices (got ${switchApp.messageIds().join(",")})`,
    );
  } finally {
    await act(async () => switchApp.root.unmount());
    await flush();
    switchApp.host.remove();
    clearTranscriptWindows();
  }

  // Idle buffer caps at 512 events, never evicting open interactive/approval rows, and triggers cold recovery on overflow.
  const capServer = new FakeChatServer();
  const capSnap = deferred<StartResult>();
  const recoverySnap = deferred<StartResult>();
  capServer.onListen = (handler) => {
    handler({
      payload: {
        tab_id: "tab",
        messages: [{ id: "approval-1", type: "system", systemSubtype: "approval", content: "Allow command?" }],
        source_session_id: "sid-cap",
        session_binding_nonce: "nonce-cap",
      },
    });
    for (let index = 2; index <= 10; index += 1) {
      handler({
        payload: {
          tab_id: "tab",
          messages: [{ id: `cap-${index}`, type: "system", systemSubtype: "runtime_warning", content: `cap-${index}` }],
          source_session_id: "sid-cap",
          session_binding_nonce: "nonce-cap",
        },
      });
    }
    for (let chunk = 1; chunk <= 510; chunk += 1) {
      handler({
        payload: {
          tab_id: "tab",
          messages: [{ id: "idle-stream", type: "assistant", content: `chunk-${chunk}` }],
          source_session_id: "sid-cap",
          session_binding_nonce: "nonce-cap",
        },
      });
    }
  };
  capServer.queueStart(async (subscriptionId) => ({ ...await capSnap.promise, subscription_id: subscriptionId }));
  capServer.queueStart(async (subscriptionId) => ({ ...await recoverySnap.promise, subscription_id: subscriptionId }));
  const capApp = await mount(capServer);
  try {
    await capApp.render("sid-cap", "nonce-cap", true);
    await act(async () => {
      capSnap.resolve({
        text: "",
        start_offset: 0,
        offset: 1,
        pending: false,
        messages: [message("base-text")],
        source_session_id: "sid-cap",
        session_binding_nonce: "nonce-cap",
      });
    });
    await flush();
    const ids = capApp.messageIds();
    assert(
      ids.join(",") === "base-text,Allow command?,cap-10,chunk-510",
      `idle 512 cap must preserve approval-1, evict cap-2..cap-9, and keep newest events (got ${ids.join(",")})`,
    );
    assert(capServer.starts.length === 2, `idle buffer overflow must trigger recovery chat_start (got ${capServer.starts.length} starts)`);
    await act(async () => {
      recoverySnap.resolve({
        text: "",
        start_offset: 0,
        offset: 2,
        pending: false,
        messages: [message("base-text"), message("recovered-text")],
        source_session_id: "sid-cap",
        session_binding_nonce: "nonce-cap",
      });
    });
    await flush();
    assert(capApp.messageIds().includes("recovered-text"), "overflow recovery chat_start must hydrate missed rows");
  } finally {
    await act(async () => capApp.root.unmount());
    await flush();
    capApp.host.remove();
    clearTranscriptWindows();
  }

  // Buffering while actively attaching is uncapped so streaming bursts never drop events or trigger spurious eviction.
  const streamServer = new FakeChatServer();
  const streamSnap = deferred<StartResult>();
  streamServer.queueStart(async (subscriptionId) => ({ ...await streamSnap.promise, subscription_id: subscriptionId }));
  const streamApp = await mount(streamServer);
  try {
    await streamApp.render("sid-stream", "nonce-stream", true);
    assert(streamApp.attachmentState() === "attaching", `expected attaching state, got ${streamApp.attachmentState()}`);
    assert(streamServer.handler != null, "listener must be attached");
    await act(async () => {
      streamServer.handler!({
        payload: {
          tab_id: "tab",
          messages: [{ id: "attach-first", type: "system", systemSubtype: "runtime_warning", content: "early notice" }],
          source_session_id: "sid-stream",
          session_binding_nonce: "nonce-stream",
        },
      });
      for (let chunk = 1; chunk <= 550; chunk += 1) {
        streamServer.handler!({
          payload: {
            tab_id: "tab",
            messages: [{ id: "attach-stream", type: "assistant", content: `part-${chunk}` }],
            source_session_id: "sid-stream",
            session_binding_nonce: "nonce-stream",
          },
        });
      }
    });
    await act(async () => {
      streamSnap.resolve({
        text: "",
        start_offset: 0,
        offset: 1,
        pending: false,
        messages: [message("stream-base")],
        source_session_id: "sid-stream",
        session_binding_nonce: "nonce-stream",
      });
    });
    await flush();
    const ids = streamApp.messageIds();
    assert(
      ids.join(",") === "stream-base,early notice,part-550",
      `attaching buffer must retain all 551 live events without evicting early non-ranged rows (got ${ids.join(",")})`,
    );
    assert(streamServer.starts.length === 1, `attaching burst without gaps must not trigger extra recovery (got ${streamServer.starts.length} starts)`);
  } finally {
    await act(async () => streamApp.root.unmount());
    await flush();
    streamApp.host.remove();
    clearTranscriptWindows();
  }

  // Replaying buffered live events uses one batched store publish while preserving exact order, dedupe, and gap recovery.
  const replayServer = new FakeChatServer();
  const replaySnap = deferred<StartResult>();
  const replayRecoverySnap = deferred<StartResult>();
  replayServer.queueStart(async (subscriptionId) => ({ ...await replaySnap.promise, subscription_id: subscriptionId }));
  replayServer.queueStart(async (subscriptionId) => ({ ...await replayRecoverySnap.promise, subscription_id: subscriptionId }));
  const replayApp = await mount(replayServer);
  const savedRaf = globalThis.requestAnimationFrame;
  (globalThis as { requestAnimationFrame?: typeof requestAnimationFrame }).requestAnimationFrame = undefined;
  let replayNotifies = 0;
  let countNotifies = false;
  const observerHost = document.createElement("div");
  document.body.appendChild(observerHost);
  const observerRoot = createRoot(observerHost);
  function ReplayCounter() {
    useTranscriptWindowSelector("tab:sid-replay", () => {
      if (countNotifies) replayNotifies += 1;
      return 0;
    });
    return null;
  }
  await act(async () => observerRoot.render(createElement(ReplayCounter)));
  try {
    await replayApp.render("sid-replay", "nonce-replay", true);
    assert(replayApp.attachmentState() === "attaching", `expected attaching, got ${replayApp.attachmentState()}`);
    const bufferedEvents = [
      { messages: [message("m-1")], start_offset: 10, offset: 20 },
      // Duplicate of m-1 with identical offset range.
      { messages: [message("m-1")], start_offset: 10, offset: 20 },
      { messages: [message("m-2")], start_offset: 20, offset: 30 },
      // Gap in the middle: skips bytes 30..50.
      { messages: [message("m-gap")], start_offset: 50, offset: 60 },
      ...Array.from({ length: 16 }, (_, idx) => ({
        messages: [message("m-tail", `tail-${idx + 1}`)],
        start_offset: 60 + idx * 10,
        offset: 70 + idx * 10,
      })),
    ];
    await act(async () => {
      for (const ev of bufferedEvents) {
        replayServer.handler!({
          payload: {
            tab_id: "tab",
            messages: ev.messages,
            start_offset: ev.start_offset,
            offset: ev.offset,
            source_session_id: "sid-replay",
            session_binding_nonce: "nonce-replay",
          },
        });
      }
    });
    countNotifies = true;
    replayNotifies = 0;
    await act(async () => {
      replaySnap.resolve({
        text: "",
        start_offset: 0,
        offset: 10,
        pending: false,
        messages: [message("base-0")],
        source_session_id: "sid-replay",
        session_binding_nonce: "nonce-replay",
      });
    });
    await flush();
    countNotifies = false;
    // Expect at most 3 store publishes total (1 snapshot + 1 batched replay of all 20 events + 1 snapshot-ready mark).
    assert(
      replayNotifies <= 3,
      `replaying 20 buffered events must publish in one batch (expected <= 3 publishes, got ${replayNotifies})`,
    );
    assert(
      replayServer.starts.length === 2,
      `gap in the middle of replayed events must still trigger recovery chat_start (got ${replayServer.starts.length} starts)`,
    );

    // Compare final rows against single-event commits on a reference window key.
    const refKey = "tab-ref:sid-replay";
    const refAuth = { sourceSessionId: "sid-replay", sessionBindingNonce: "nonce-replay" };
    reconcileTranscriptWindow(refKey, {
      kind: "snapshot",
      authority: refAuth,
      range: { start: 0, end: 10, kind: "bytes" },
      rows: [message("base-0")],
    });
    for (const ev of bufferedEvents) {
      commitTranscriptBatch(refKey, {
        kind: "delta",
        authority: refAuth,
        range: { start: ev.start_offset, end: ev.offset, kind: "bytes" },
        rows: ev.messages,
      });
    }
    const batchedRows = transcriptRows(readTranscriptWindow("tab:sid-replay").transcript).map((r) => `${r.id}:${r.content}`);
    const singleRows = transcriptRows(readTranscriptWindow(refKey).transcript).map((r) => `${r.id}:${r.content}`);
    assert(
      JSON.stringify(batchedRows) === JSON.stringify(singleRows),
      `batched replay rows must match single-event commits (batched=${JSON.stringify(batchedRows)}, single=${JSON.stringify(singleRows)})`,
    );
    assert(batchedRows.filter((entry) => entry.startsWith("m-1:")).length === 1, "duplicate m-1 must appear once");

    await act(async () => {
      replayRecoverySnap.resolve({
        text: "",
        start_offset: 0,
        offset: 220,
        pending: false,
        messages: [message("base-0"), message("m-1"), message("m-2"), message("m-missing"), message("m-gap"), message("m-tail", "tail-16")],
        source_session_id: "sid-replay",
        session_binding_nonce: "nonce-replay",
      });
    });
    await flush();
  } finally {
    globalThis.requestAnimationFrame = savedRaf;
    await act(async () => observerRoot.unmount());
    observerHost.remove();
    await act(async () => replayApp.root.unmount());
    await flush();
    replayApp.host.remove();
    clearTranscriptWindows();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
