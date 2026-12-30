// Run: npx tsx src/components/Terminal/useChatSession.attachHydration.test.tsx
import type { HostTranscriptChange, HostTranscriptRow } from "@codeterm/chat-core";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import { setEventStreamId } from "../../lib/eventStreamReady";
import { clearHostChatPictures } from "./hostChatPictures";
import {
  hostChange,
  hostChatEvent,
  hostPage,
  hostRow,
  hostStartChanges,
  hostStartPage,
  hostStartPending,
} from "./hostTranscript.testSupport";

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

function message(id: string, seq: number, content = id): HostTranscriptRow {
  return hostRow(id, seq, content, { timestamp: id });
}

type StartFactory = (
  subscriptionId: string,
  knownCut: { epoch: string; revision: number } | undefined,
) => Promise<unknown> | unknown;
type ChatHandler = (event: {
  payload: {
    tab_id: string;
    transcript_change?: HostTranscriptChange;
  };
}) => void;

function currentHandler(server: FakeChatServer): ChatHandler | null {
  return server.handler;
}

class FakeChatServer {
  readonly knownCuts: Array<{ epoch: string; revision: number } | undefined> = [];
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
      if (event === "chat-send-queue-changed") return () => {};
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
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
      if (command === "chat_start") {
        const knownCut = args.knownCut as { epoch: string; revision: number } | undefined;
        this.knownCuts.push(knownCut);
        const subscriptionId = String(args.subscriptionId ?? "");
        this.starts.push(subscriptionId);
        const factory = this.startFactories.shift();
        assert(factory, `unexpected chat_start ${this.starts.length}`);
        const result = await factory(subscriptionId, knownCut) as { subscription_id?: unknown };
        if (result?.subscription_id) this.subscribers.add(String(result.subscription_id));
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

  emit(change: HostTranscriptChange, tabId = "tab"): void {
    this.handler?.({ payload: hostChatEvent(tabId, change) });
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
  render: (sessionId: string | null, nonce: string | null, active: boolean, retainAttachment?: boolean) => Promise<void>;
  attachmentState: () => string;
  snapshotReady: () => boolean;
  retry: () => void;
  messageIds: () => string[];
}

async function mount(server: FakeChatServer): Promise<Mounted> {
  const bridge = await import("../../lib/bridge");
  const { useChatSession } = await import("./useChatSession");
  setEventStreamId("fixture-stream");
  server.install(bridge as never);

  let retryFn: () => void = () => {};
  function Harness({
    sessionId,
    nonce,
    active,
    retainAttachment,
  }: {
    sessionId: string | null;
    nonce: string | null;
    active: boolean;
    retainAttachment: boolean;
  }) {
    const chat = useChatSession({
      tabId: "tab",
      agentSessionId: sessionId,
      sessionBindingNonce: nonce,
      active,
      retainAttachment,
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
  const render = async (
    sessionId: string | null,
    nonce: string | null,
    active: boolean,
    retainAttachment = false,
  ) => {
    await act(async () => {
      root.render(createElement(Harness, { sessionId, nonce, active, retainAttachment }));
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
  clearHostChatPictures();
  const server = new FakeChatServer();
  const app = await mount(server);
  const { fireResync } = await import("../../lib/resync");

  assert(server.starts.length === 0, "hidden Chat must not request a snapshot");
  assert(server.listens === 0, "hidden Chat must not own a listener");
  assert(server.statusListeners === 1, "hidden Chat retains delivery-status observation");

  server.queueStart((subscriptionId) => hostStartPending(subscriptionId, "unbound:tab:null", 0));
  await app.render(null, null, true);
  assert(
    app.attachmentState() === "awaiting_session",
    `null Tab authority must await a session (state=${app.attachmentState()})`,
  );
  assert(app.messageIds().length === 0, "awaiting-session rendered false-success rows");
  await act(async () => {
    server.emit(hostChange(1, { epoch: "global-epoch", upserts: [message("global-candidate", 1)] }), "foreign-tab");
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
  server.queueStart((subscriptionId) => hostStartPage(
    subscriptionId,
    hostPage([message("history", 1)], { epoch: "epoch-live", revision: 1 }),
  ));
  await app.render("sid-live", "nonce-live", true);
  assert(app.attachmentState() === "attached", "bounded snapshot did not attach Chat");
  assert(app.messageIds().join(",") === "history", `pre-existing transcript did not render once (${app.messageIds()})`);
  assert(Number(server.subscribers.size) === 1, "visible Chat did not own exactly one subscription");

  const startsBeforeDeltas = server.starts.length;
  await act(async () => {
    server.emit(hostChange(2, { epoch: "epoch-live", upserts: [message("wrong-tab", 2)] }), "foreign-tab");
    server.emit(hostChange(1, { epoch: "epoch-live", upserts: [message("stale-rev", 2)] }));
    server.emit(hostChange(2, { epoch: "epoch-live", upserts: [message("current-delta", 2)] }));
  });
  assert(
    app.messageIds().join(",") === "history,current-delta",
    `event filter adopted a foreign or stale delta (${app.messageIds()})`,
  );
  assert(
    server.starts.length === startsBeforeDeltas,
    `a dropped delta forced a re-attach (starts=${server.starts.length})`,
  );

  const startsBeforeResync = server.starts.length;
  assert(Number(server.subscribers.size) === 1, "pre-resync attach did not own one subscription");
  const adoptedBeforeResync = [...server.subscribers][0] ?? "";
  const resyncSnapshot = deferred<ReturnType<typeof hostPage>>();
  server.queueStart(async (subscriptionId) => hostStartPage(subscriptionId, await resyncSnapshot.promise));
  await act(async () => fireResync());
  await flush();
  assert(
    app.messageIds().join(",") === "history,current-delta",
    "in-flight resync cleared the visible transcript",
  );
  resyncSnapshot.resolve(hostPage([message("fresh-history", 1)], { epoch: "epoch-live", revision: 3 }));
  await flush();
  assert(server.starts.length === startsBeforeResync + 1, "resync did not request one snapshot");
  assert(app.messageIds().join(",") === "fresh-history", "resync did not atomically replace stale rows");
  assert(Number(server.subscribers.size) === 1, "resync left overlapping subscriptions");
  assert(server.stops.includes(adoptedBeforeResync), "resync did not stop prior subscription");
  assert(!server.subscribers.has(adoptedBeforeResync), "stopped subscription stayed registered");

  const late = deferred<ReturnType<typeof hostPage>>();
  await app.render("sid-live", "nonce-live", false);
  server.queueStart(async (subscriptionId) => hostStartPage(subscriptionId, await late.promise));
  await app.render("sid-live", "nonce-live", true);
  const lateHandler = currentHandler(server);
  const lateSubscription = server.starts[server.starts.length - 1] ?? "";
  await app.render("sid-live", "nonce-live", false);
  late.resolve(hostPage([message("late-snapshot", 1)], { epoch: "epoch-live", revision: 4 }));
  await flush();
  assert(!app.messageIds().includes("late-snapshot"), "late cancelled snapshot was adopted");
  assert(server.stops.includes(lateSubscription), "late cancelled subscription was not stopped");

  server.queueStart((subscriptionId) => hostStartPage(
    subscriptionId,
    hostPage([message("history", 1), message("current-delta", 2)], { epoch: "epoch-live", revision: 4 }),
  ));
  await app.render("sid-live", "nonce-live", true);
  await act(async () => {
    lateHandler?.({
      payload: hostChatEvent("tab", hostChange(5, { epoch: "epoch-live", upserts: [message("late-event", 3)] })),
    });
  });
  assert(!app.messageIds().includes("late-event"), "late prior-lifecycle event was adopted");
  assert(app.messageIds().join(",") === "history,current-delta", "reactivation did not converge");

  await act(async () => app.root.unmount());
  await flush();
  clearHostChatPictures();
  setEventStreamId(null);
  assert(server.handler === null, "unmount retained the listener");
  assert(server.subscribers.size === 0, "unmount retained a subscription");
  console.log(
    `PASS attach hydration: snapshots=${server.starts.length} stops=${server.stops.length} listeners=${server.listens}/${server.unlistens}`,
  );
}

async function cachedWindowAttach(): Promise<void> {
  clearHostChatPictures();
  const server = new FakeChatServer();
  server.queueStart((subscriptionId) => hostStartPage(
    subscriptionId,
    hostPage([message("cached", 1)], { epoch: "epoch-live", revision: 1 }),
  ));
  let app = await mount(server);
  await app.render("sid-live", "nonce-live", true);
  await act(async () => app.root.unmount());

  const secondPage = deferred<ReturnType<typeof hostPage>>();
  server.queueStart(async (subscriptionId) => hostStartPage(subscriptionId, await secondPage.promise));
  app = await mount(server);
  await app.render("sid-live", "nonce-live", true, true);
  assert(app.messageIds().join(",") === "cached", "remount preserves the kept picture while attaching");
  secondPage.resolve(hostPage([message("cached", 1)], { epoch: "epoch-live", revision: 1 }));
  await flush();
  assert(app.messageIds().join(",") === "cached", "attach preserves the kept DOM rows");

  await act(async () => {
    server.emit(hostChange(2, { epoch: "epoch-live", upserts: [message("live-after-unchanged", 2)] }));
  });
  await flush();
  assert(app.messageIds().join(",") === "cached,live-after-unchanged", "remount re-arms live delta delivery");
  assert(server.subscribers.size === 1, "remount owns exactly one subscription");

  server.queueStart((subscriptionId, knownCut) => {
    assert(
      JSON.stringify(knownCut) === JSON.stringify({ epoch: "epoch-live", revision: 2 }),
      `re-activation must advertise its known cut (got ${JSON.stringify(knownCut)})`,
    );
    return hostStartChanges(subscriptionId, "epoch-live", 3, [
      hostChange(3, { epoch: "epoch-live", upserts: [message("appended", 3)] }),
    ]);
  });
  await app.render("sid-live", "nonce-live", false, true);
  await app.render("sid-live", "nonce-live", true, true);
  assert(app.messageIds().join(",") === "cached,live-after-unchanged,appended", "changes catchup appends without replacing the loaded window");
  await act(async () => app.root.unmount());
  clearHostChatPictures();
}

async function mountThenBind(): Promise<void> {
  clearHostChatPictures();
  const server = new FakeChatServer();
  const app = await mount(server);
  try {
    server.queueStart((subscriptionId) => hostStartPending(subscriptionId, "unbound:tab:nonce-live", 0));
    await app.render(null, "nonce-live", true);
    assert(app.attachmentState() === "awaiting_session", "fresh Chat must await binding");
    const snapshot = deferred<ReturnType<typeof hostPage>>();
    server.queueStart(async (subscriptionId) => hostStartPage(subscriptionId, await snapshot.promise));
    await app.render("sid-live", "nonce-live", true);
    assert(server.starts.length === 2, "binding must re-subscribe mounted Chat");
    await act(async () => {
      server.emit(hostChange(2, { epoch: "epoch-live", upserts: [message("first-answer", 1)] }));
      snapshot.resolve(hostPage([message("first-answer", 1)], { epoch: "epoch-live", revision: 1 }));
    });
    await flush();
    assert(app.messageIds().join(",") === "first-answer", "first answer must render exactly once");
    await act(async () => server.emit(hostChange(3, { epoch: "epoch-live", upserts: [message("later-answer", 2)] })));
    assert(
      app.messageIds().join(",") === "first-answer,later-answer",
      "mounted Chat must stream later answers after binding",
    );
    assert(server.subscribers.size === 1, "binding must own one live subscription");
  } finally {
    await act(async () => app.root.unmount());
    await flush();
    app.host.remove();
    clearHostChatPictures();
  }
  const remaining: number = server.subscribers.size;
  assert(remaining === 0 && server.handler === null, "fresh Chat leaked its subscription");
  assert(server.statusListeners === 0, "fresh Chat leaked its delivery-status listener");
}

async function preAttachLiveNoticesDoNotPaintBeforeSnapshot(): Promise<void> {
  clearHostChatPictures();
  const server = new FakeChatServer();
  const snapshot = deferred<ReturnType<typeof hostPage>>();
  const notices: HostTranscriptRow[] = [1, 2, 3, 4, 5].map((index) =>
    hostRow(`notice:1:${index}`, 10 + index, `notice-${index}`, {
      type: "system",
      systemSubtype: "runtime_warning",
    }),
  );
  // Reproduces a live runtime notice burst arriving on tab-chat-msg-* as soon as
  // the listener registers, before chat_start has returned the stored page.
  server.onListen = (handler) => {
    notices.forEach((notice, idx) => {
      handler({
        payload: hostChatEvent("tab", hostChange(2 + idx, { epoch: "epoch-notices", upserts: [notice] })),
      });
    });
  };
  server.queueStart(async (subscriptionId) => hostStartPage(subscriptionId, await snapshot.promise));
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
      snapshot.resolve(hostPage([message("user-1", 1), message("assistant-1", 2)], {
        epoch: "epoch-notices",
        revision: 1,
      }));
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
    clearHostChatPictures();
  }

  // Failed attach + retry preserves buffered notices and replays them once after texts.
  const retryServer = new FakeChatServer();
  const retrySnapshot = deferred<ReturnType<typeof hostPage>>();
  retryServer.onListen = (handler) => {
    notices.slice(0, 2).forEach((notice, idx) => {
      handler({
        payload: hostChatEvent("tab", hostChange(2 + idx, { epoch: "epoch-retry", upserts: [notice] })),
      });
    });
  };
  retryServer.queueStart(async () => { throw new Error("transient attach failure"); });
  retryServer.queueStart(async (subscriptionId) => hostStartPage(subscriptionId, await retrySnapshot.promise));
  const retryApp = await mount(retryServer);
  try {
    await retryApp.render("sid-retry", "nonce-retry", true);
    assert(retryApp.attachmentState() === "failed", `expected failed state, got ${retryApp.attachmentState()}`);
    assert(retryApp.messageIds().length === 0, "failed attach must not prematurely paint buffered notices");
    await act(async () => { retryApp.retry(); });
    await flush();
    await act(async () => {
      retrySnapshot.resolve(hostPage([message("user-1", 1), message("assistant-1", 2), ...notices.slice(0, 2)], {
        epoch: "epoch-retry",
        revision: 3,
      }));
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
    clearHostChatPictures();
  }

  // Authority change drops buffered pre-attach events from the prior session.
  const switchServer = new FakeChatServer();
  const oldSnap = deferred<ReturnType<typeof hostPage>>();
  const newSnap = deferred<ReturnType<typeof hostPage>>();
  let switchListens = 0;
  switchServer.onListen = (handler) => {
    if (++switchListens > 1) return;
    for (let index = 1; index <= 70; index += 1) {
      handler({
        payload: hostChatEvent("tab", hostChange(1 + index, {
          epoch: "epoch-old",
          upserts: [hostRow(`old-notice-${index}`, 10 + index, `old-${index}`, {
            type: "system",
            systemSubtype: "runtime_warning",
          })],
        })),
      });
    }
  };
  switchServer.queueStart(async (subscriptionId) => hostStartPage(subscriptionId, await oldSnap.promise));
  switchServer.queueStart(async (subscriptionId) => hostStartPage(subscriptionId, await newSnap.promise));
  const switchApp = await mount(switchServer);
  try {
    await switchApp.render("sid-old", "nonce-old", true);
    await switchApp.render("sid-new", "nonce-new", true);
    await act(async () => {
      oldSnap.resolve(hostPage([message("old-stale", 1)], { epoch: "epoch-old", revision: 1 }));
    });
    await flush();
    await act(async () => {
      newSnap.resolve(hostPage([message("new-user", 1), message("new-reply", 2)], {
        epoch: "epoch-new",
        revision: 1,
      }));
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
    clearHostChatPictures();
  }

  // Bounded attach buffer overflow triggers one full-page recovery.
  const capServer = new FakeChatServer();
  const capSnap = deferred<ReturnType<typeof hostPage>>();
  const recoverySnap = deferred<ReturnType<typeof hostPage>>();
  let capListens = 0;
  capServer.onListen = (handler) => {
    if (++capListens > 1) return;
    for (let index = 1; index <= 260; index += 1) {
      handler({
        payload: hostChatEvent("tab", hostChange(1 + index, {
          epoch: "epoch-cap",
          upserts: [hostRow("idle-stream", 2, `chunk-${index}`)],
        })),
      });
    }
  };
  capServer.queueStart(async (subscriptionId) => hostStartPage(subscriptionId, await capSnap.promise));
  capServer.queueStart(async (subscriptionId) => hostStartPage(subscriptionId, await recoverySnap.promise));
  const capApp = await mount(capServer);
  try {
    await capApp.render("sid-cap", "nonce-cap", true);
    await act(async () => {
      capSnap.resolve(hostPage([message("base-text", 1)], { epoch: "epoch-cap", revision: 1 }));
    });
    await flush();
    assert(
      capServer.starts.length === 2,
      `attach buffer overflow must trigger recovery chat_start (got ${capServer.starts.length} starts)`,
    );
    await act(async () => {
      recoverySnap.resolve(hostPage([message("base-text", 1), message("recovered-text", 2)], {
        epoch: "epoch-cap",
        revision: 262,
      }));
    });
    await flush();
    assert(capApp.messageIds().includes("recovered-text"), "overflow recovery chat_start must hydrate missed rows");
  } finally {
    await act(async () => capApp.root.unmount());
    await flush();
    capApp.host.remove();
    clearHostChatPictures();
  }

  // Buffered replay with duplicates and a revision gap triggers one recovery page and converges without duplicates.
  const replayServer = new FakeChatServer();
  const replaySnap = deferred<ReturnType<typeof hostPage>>();
  const replayRecoverySnap = deferred<ReturnType<typeof hostPage>>();
  replayServer.queueStart(async (subscriptionId) => hostStartPage(subscriptionId, await replaySnap.promise));
  replayServer.queueStart(async (subscriptionId) => hostStartPage(subscriptionId, await replayRecoverySnap.promise));
  const replayApp = await mount(replayServer);
  try {
    await replayApp.render("sid-replay", "nonce-replay", true);
    assert(replayApp.attachmentState() === "attaching", `expected attaching, got ${replayApp.attachmentState()}`);
    const bufferedEvents: HostTranscriptChange[] = [
      hostChange(2, { epoch: "epoch-replay", upserts: [message("m-1", 2)] }),
      // Duplicate of m-1 at the same revision.
      hostChange(2, { epoch: "epoch-replay", upserts: [message("m-1", 2)] }),
      hostChange(3, { epoch: "epoch-replay", upserts: [message("m-2", 3)] }),
      // Gap in the middle: skips revision 4.
      hostChange(5, { epoch: "epoch-replay", upserts: [message("m-gap", 5)] }),
    ];
    await act(async () => {
      for (const change of bufferedEvents) replayServer.emit(change);
    });
    await act(async () => {
      replaySnap.resolve(hostPage([message("base-0", 1)], { epoch: "epoch-replay", revision: 1 }));
    });
    await flush();
    assert(
      replayServer.starts.length === 2,
      `gap in the middle of buffered events must trigger recovery chat_start (got ${replayServer.starts.length} starts)`,
    );

    await act(async () => {
      replayRecoverySnap.resolve(hostPage([
        message("base-0", 1),
        message("m-1", 2),
        message("m-2", 3),
        message("m-missing", 4),
        message("m-gap", 5),
        message("m-tail", 6, "tail-16"),
      ], { epoch: "epoch-replay", revision: 6 }));
    });
    await flush();
    const finalRows = replayApp.messageIds();
    assert(finalRows.filter((entry) => entry === "m-1").length === 1, "duplicate m-1 must appear once");
    assert(
      finalRows.join(",") === "base-0,m-1,m-2,m-missing,m-gap,tail-16",
      `recovery page must converge to exact ordered list (got ${finalRows.join(",")})`,
    );
  } finally {
    await act(async () => replayApp.root.unmount());
    await flush();
    replayApp.host.remove();
    clearHostChatPictures();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
