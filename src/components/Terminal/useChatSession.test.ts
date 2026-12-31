import {
  TEST_CHAT_REPLY_EVENT,
  installCodeTermTestChatHandle,
  isCodeTermFrontendTestMode,
  listenForTestChatReplies,
  resetTestChatClockForCodeTerm,
  testChatReplyPayload,
  type ChatSessionDiagnosticEvent,
  type ChatSessionDiagnosticSink,
  useChatSession,
} from "./useChatSession";
import { clearHostChatPictures } from "./hostChatPictures";
import { setEventStreamId } from "../../lib/eventStreamReady";
import {
  DEFAULT_HOST_EPOCH,
  hostChange,
  hostChatEvent,
  hostPage,
  hostRow,
  hostStartPage,
  hostStartPending,
} from "./hostTranscript.testSupport";
import type { HostTranscriptRow, NormalizedChatMessage } from "@codeterm/chat-core";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";

function assert(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}

const testWindow = Object.assign(new EventTarget(), {
  location: {
    protocol: "app:",
    hostname: "",
    port: "",
    search: "?e2e=1",
  },
});

Object.defineProperty(globalThis, "window", {
  configurable: true,
  value: testWindow,
});

class TestCustomEvent<T> extends Event {
  detail: T;

  constructor(type: string, init: CustomEventInit<T>) {
    super(type);
    this.detail = init.detail as T;
  }
}

Object.defineProperty(globalThis, "CustomEvent", {
  configurable: true,
  value: TestCustomEvent,
});

assert(!isCodeTermFrontendTestMode({ DEV: false, VITE_CODETERM_TEST: "1" }), "release ignores leaked chat test flag");
assert(!isCodeTermFrontendTestMode({ DEV: false }), "release ignores runtime e2e query");
assert(isCodeTermFrontendTestMode({ DEV: true, VITE_CODETERM_TEST: "1" }), "dev chat test flag enables test mode");
assert(isCodeTermFrontendTestMode({ DEV: true }), "dev runtime e2e query enables test mode");
testWindow.location = { protocol: "http:", hostname: "127.0.0.1", port: "1420", search: "?e2e=1" };
assert(isCodeTermFrontendTestMode({ DEV: false }), "local dev runtime e2e query enables test mode");
testWindow.location = { protocol: "http:", hostname: "127.0.0.1", port: "7685", search: "?e2e=1" };
assert(!isCodeTermFrontendTestMode({ DEV: false }), "prod port ignores runtime e2e query");
testWindow.location = { protocol: "http:", hostname: "127.0.0.1", port: "1420", search: "?e2e=1" };

installCodeTermTestChatHandle(false);
assert(!getTestChatHandle(), "disabled test mode does not install chat handle");

resetTestChatClockForCodeTerm();
const first = testChatReplyPayload({ tabId: "tab-a", content: "deterministic reply" });
const second = testChatReplyPayload({ tabId: "tab-a", content: "next reply" });

assert(first.tab_id === "tab-a", "payload targets Tab");
assert(first.messages[0]?.type === "assistant", "default reply is assistant");
assert(first.messages[0]?.content === "deterministic reply", "reply content preserved");
assert(first.messages[0]?.timestamp === "1700000000000", "first timestamp is deterministic");
assert(second.messages[0]?.timestamp === "1700000000001", "clock increments deterministically");

let seen = "";
window.addEventListener(TEST_CHAT_REPLY_EVENT, (event) => {
  seen = (event as CustomEvent<{ content: string }>).detail.content;
});
installCodeTermTestChatHandle(true);
getTestChatHandle()?.reply("tab-a", "from handle");

assert(seen === "from handle", "test chat handle dispatches reply event");

let structured: NormalizedChatMessage[] = [];
getTestChatHandle()?.pushMessages("tab-late", [{
  id: "queued-after-reload",
  type: "assistant",
  content: "queued missing ref pl_missingplan",
  timestamp: "1700000000100",
  provider: "test",
} as any]);
const unlistenLate = listenForTestChatReplies(
  "tab-late",
  (payload) => {
    structured = [...structured, ...payload.messages];
  },
);

assert(
  structured.some((message) => message.id === "queued-after-reload"),
  "queued test chat message drains when Tab listener mounts after reload",
);
unlistenLate?.();

function getTestChatHandle() {
  return window.__codetermTestChat;
}

type TimerJob = { due: number; callback: () => void };

class FakeTimers {
  private now = 0;
  private nextId = 1;
  private jobs = new Map<number, TimerJob>();

  install(): () => void {
    const setTimeoutOriginal = globalThis.setTimeout;
    const clearTimeoutOriginal = globalThis.clearTimeout;
    Object.defineProperty(globalThis, "setTimeout", {
      configurable: true,
      value: (callback: () => void, delay = 0) => {
        const id = this.nextId++;
        this.jobs.set(id, { due: this.now + Number(delay), callback });
        return id;
      },
    });
    Object.defineProperty(globalThis, "clearTimeout", {
      configurable: true,
      value: (id: number) => this.jobs.delete(id),
    });
    return () => {
      Object.defineProperty(globalThis, "setTimeout", { configurable: true, value: setTimeoutOriginal });
      Object.defineProperty(globalThis, "clearTimeout", { configurable: true, value: clearTimeoutOriginal });
    };
  }

  pending(): number {
    return this.jobs.size;
  }

  async advance(ms: number): Promise<void> {
    const deadline = this.now + ms;
    while (true) {
      const next = [...this.jobs.entries()]
        .filter(([, job]) => job.due <= deadline)
        .sort(([, a], [, b]) => a.due - b.due)[0];
      if (!next) break;
      const [id, job] = next;
      this.jobs.delete(id);
      this.now = job.due;
      await act(async () => {
        job.callback();
        await Promise.resolve();
        await Promise.resolve();
      });
    }
    this.now = deadline;
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }
}

type SessionView = {
  attachmentState: string;
  error: string | null;
  loading: boolean;
  recovering: boolean;
  messages: NormalizedChatMessage[];
};

function startPageReply(
  subscriptionId: unknown,
  rows: HostTranscriptRow[],
  options: { epoch?: string; revision?: number } = {},
) {
  return hostStartPage(subscriptionId, hostPage(rows, {
    epoch: options.epoch ?? DEFAULT_HOST_EPOCH,
    revision: options.revision ?? 1,
  }));
}

function setupHookDom(): void {
  const hookWindow = new Window({ url: "http://localhost/" });
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
  Object.defineProperty(globalThis, "window", { configurable: true, value: hookWindow });
  Object.defineProperty(globalThis, "document", { configurable: true, value: hookWindow.document });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: hookWindow.navigator });
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: hookWindow.HTMLElement });
  Object.defineProperty(globalThis, "Event", { configurable: true, value: hookWindow.Event });
  Object.defineProperty(globalThis, "CustomEvent", { configurable: true, value: hookWindow.CustomEvent });
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function mountSession(
  sessionId: string | null,
  active = true,
  sessionBindingNonce: string | null = null,
  diagnosticSink?: ChatSessionDiagnosticSink,
): Promise<{ root: Root; render: (nextSessionId: string | null, nextActive?: boolean, nextSessionBindingNonce?: string | null) => Promise<void>; latest: () => SessionView }> {
  let view: SessionView = {
    attachmentState: "idle",
    error: null,
    loading: true,
    recovering: false,
    messages: [],
  };
  function Harness({ currentSessionId, currentActive, currentSessionBindingNonce }: { currentSessionId: string | null; currentActive: boolean; currentSessionBindingNonce: string | null }) {
    const session = useChatSession({ tabId: "tab", agentSessionId: currentSessionId, sessionBindingNonce: currentSessionBindingNonce, active: currentActive, diagnosticSink });
    view = {
      attachmentState: session.attachmentState,
      error: session.error,
      loading: session.loading,
      recovering: session.recovering,
      messages: session.allMessages,
    };
    return null;
  }
  clearHostChatPictures();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const render = async (nextSessionId: string | null, nextActive = true, nextSessionBindingNonce: string | null = null) => {
    await act(async () => {
      root.render(createElement(Harness, { currentSessionId: nextSessionId, currentActive: nextActive, currentSessionBindingNonce: nextSessionBindingNonce }));
    });
    await flush();
  };
  await render(sessionId, active, sessionBindingNonce);
  return { root, render, latest: () => view };
}

async function runChatSessionHookTests(): Promise<void> {
  setupHookDom();
  setEventStreamId("fixture-stream");
  const { __setInvokeForTest, __setListenForTest: setListenForTest } = await import("../../lib/bridge");
  let statusListeners = 0;
  const __setListenForTest: typeof setListenForTest = (listener) => {
    if (listener == null) { setListenForTest(null); return; }
    setListenForTest(async (event, handler) => {
      if (event === "chat-send-status") {
        statusListeners += 1;
        return () => { statusListeners -= 1; };
      }
      if (event === "chat-send-queue-changed") return () => {};
      assert(event.startsWith("tab-chat-msg-"), `unexpected event ${event}`);
      return listener(event, handler);
    });
  };
  const { fireResync } = await import("../../lib/resync");

  {
    let starts = 0;
    __setListenForTest(async () => () => {});
    __setInvokeForTest((async (command: string, args: Record<string, unknown> = {}) => {
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
      if (command !== "chat_start") return {};
      starts += 1;
      return startPageReply(args.subscriptionId, [hostRow(
        starts === 1 ? "before-resync" : "after-resync",
        starts,
        starts === 1 ? "before" : "fresh from snapshot",
        { timestamp: String(starts) },
      )], { revision: starts });
    }) as never);
    const session = await mountSession("sid-1");
    await act(async () => fireResync("reconnected"));
    await act(async () => fireResync("wake"));
    await flush();
    assert(starts === 1, "valid replay and idle wake preserve the existing chat lease");
    assert(session.latest().messages[0]?.content === "before", "idle wake preserves the visible projection");
    await act(async () => fireResync());
    await flush();
    assert(Number(starts) === 2, "web event loss requests one fresh chat snapshot");
    assert(
      session.latest().messages.some((message) => message.content === "fresh from snapshot"),
      "web event loss refreshes the visible transcript",
    );
    await act(async () => session.root.unmount());
    console.log("PASS web event loss refreshes the active chat snapshot");
  }

  {
    let starts = 0;
    __setListenForTest(async () => () => {});
    __setInvokeForTest((async (command: string, args: Record<string, unknown> = {}) => {
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
      if (command !== "chat_start") return {};
      starts += 1;
      if (starts === 1) throw new Error("opaque-initial-attach-failure");
      return startPageReply(args.subscriptionId, [hostRow("recovered", 1, "recovered", { timestamp: "1" })]);
    }) as never);
    const session = await mountSession("sid-1");
    await act(async () => fireResync("reconnected"));
    await flush();
    assert(starts === 2, "observed reconnect retries a failed first attachment once");
    assert(session.latest().messages[0]?.id === "recovered", "failed attach recovery displays its own snapshot");
    await act(async () => session.root.unmount());
    console.log("PASS observed reconnect recovers a failed first attachment");
  }

  {
    let starts = 0;
    let finish!: () => void;
    __setListenForTest(async () => () => {});
    __setInvokeForTest((async (command: string, args: Record<string, unknown> = {}) => {
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
      if (command !== "chat_start") return {};
      starts += 1;
      if (starts > 1) {
        return startPageReply(args.subscriptionId, [hostRow("shared-start", 1, "shared", { timestamp: "1" })], { revision: 2 });
      }
      return new Promise(resolve => {
        finish = () => resolve(startPageReply(args.subscriptionId, [hostRow("shared-start", 1, "shared", { timestamp: "1" })]));
      });
    }) as never);
    const session = await mountSession("sid-1");
    await act(async () => fireResync());
    await act(async () => fireResync());
    assert(starts === 1, "resync during initial attach does not launch duplicate snapshots");
    await act(async () => finish());
    await flush();
    assert(session.latest().messages[0]?.id === "shared-start", "single-flight attach adopts its own response");
    await act(async () => session.root.unmount());
    console.log("PASS initial attachment is single-flight across resync bursts");
  }

  {
    let handler: ((event: { payload: unknown }) => void) | null = null;
    __setListenForTest(async (_event, nextHandler) => {
      handler = nextHandler as typeof handler;
      return () => {};
    });
    __setInvokeForTest((async (command: string, args: Record<string, unknown> = {}) => {
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
      if (command !== "chat_start") return {};
      return startPageReply(args.subscriptionId, [hostRow("snapshot", 1, "resumed snapshot", { timestamp: "1" })], {
        epoch: "epoch-resumed",
        revision: 2,
      });
    }) as never);
    const session = await mountSession("resumed-rollout", true, "new-launch-nonce");
    await act(async () => {
      handler?.({
        payload: hostChatEvent("foreign-tab", hostChange(3, {
          epoch: "epoch-resumed",
          upserts: [hostRow("foreign-live", 2, "foreign reply", { timestamp: "2" })],
        })),
      });
      handler?.({
        payload: hostChatEvent("tab", hostChange(1, {
          epoch: "epoch-resumed",
          upserts: [hostRow("stale-live", 2, "stale reply", { timestamp: "2" })],
        })),
      });
    });
    assert(
      session.latest().messages.map((message) => message.content).join(",") === "resumed snapshot",
      "only current-tab, newer-revision changes can update the transcript",
    );
    await act(async () => session.root.unmount());
    console.log("PASS Tab and revision gates protect the attached transcript");
  }

  {
    const timers = new FakeTimers();
    const restoreTimers = timers.install();
    let starts = 0;
    let listens = 0;
    let stops = 0;
    let unlistens = 0;
    __setListenForTest(async () => {
      listens += 1;
      return () => { unlistens += 1; };
    });
    __setInvokeForTest((async (command: string, args: Record<string, unknown> = {}) => {
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
      if (command === "chat_start") {
        starts += 1;
        return hostStartPending(args.subscriptionId, "epoch-pending", 0);
      }
      if (command === "chat_stop") stops += 1;
      return {};
    }) as never);
    const session = await mountSession("sid-1");
    await timers.advance(30_000);
    assert(listens === 1, "T1 owns one persistent listener while pending");
    assert(unlistens === 0 && stops === 0, "T1 pending does not tear down the listener or chat");
    assert(starts === 1, "T1 pending never polls chat_start after the initial attach");
    assert(
      session.latest().attachmentState === "awaiting_store"
        && session.latest().recovering
        && !session.latest().loading
        && session.latest().error == null,
      "T1 pending waits on the store with no deadline and no error",
    );
    assert(timers.pending() === 0, "T1 pending schedules no timer at all");
    await act(async () => session.root.unmount());
    restoreTimers();
    console.log("PASS T1 pending holds one listener and waits on an event, not a deadline");
  }

  {
    const timers = new FakeTimers();
    const restoreTimers = timers.install();
    let starts = 0;
    let handler: ((event: { payload: unknown }) => void) | null = null;
    __setListenForTest(async (_event, nextHandler) => {
      handler = nextHandler as typeof handler;
      return () => {};
    });
    __setInvokeForTest((async (command: string, args: Record<string, unknown> = {}) => {
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
      if (command === "chat_start") {
        starts += 1;
        return hostStartPending(args.subscriptionId, "epoch-pending", 0);
      }
      return {};
    }) as never);
    const session = await mountSession("sid-1");
    await act(async () => handler?.({
      payload: hostChatEvent("tab", hostChange(1, {
        epoch: "epoch-pending",
        upserts: [hostRow("event", 1, "attached", { timestamp: "1" })],
      })),
    }));
    await timers.advance(30_000);
    assert(starts === 1, "T2 first tab-chat message attaches without polling");
    assert(session.latest().messages[0]?.content === "attached" && !session.latest().recovering, "T2 event attaches and renders messages");
    await act(async () => session.root.unmount());
    restoreTimers();
    console.log("PASS T2 Tab event completes an awaiting-store attach");
  }

  {
    let handler: ((event: { payload: unknown }) => void) | null = null;
    __setListenForTest(async (_event, nextHandler) => {
      handler = nextHandler as typeof handler;
      return () => {};
    });
    __setInvokeForTest((async (command: string, args: Record<string, unknown> = {}) => {
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
      if (command === "chat_start") return hostStartPending(args.subscriptionId, "unbound:tab:null", 0);
      return {};
    }) as never);
    const session = await mountSession(null);
    await act(async () => handler?.({
      payload: hostChatEvent("other-tab", hostChange(1, {
        epoch: "materialized-epoch",
        upserts: [hostRow("live-after-pending", 1, "materialized without remount", { timestamp: "1" })],
      })),
    }));
    assert(session.latest().messages.length === 0, "an unbound Tab rejects a foreign live delta");
    await act(async () => session.root.unmount());
    console.log("PASS unbound Tab rejects foreign live deltas");
  }

  {
    const startArgs: Array<Record<string, unknown> | undefined> = [];
    const stopArgs: Array<Record<string, unknown> | undefined> = [];
    __setListenForTest(async () => () => {});
    __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
      if (command === "chat_start") {
        startArgs.push(args);
        return startPageReply(args?.subscriptionId, []);
      }
      if (command === "chat_stop") stopArgs.push(args);
      return {};
    }) as never);
    const session = await mountSession("sid-1");
    await act(async () => session.root.unmount());
    assert(
      startArgs[0]?.subscriptionId === stopArgs[0]?.subscriptionId,
      "one mounted chat releases only the exact lease it acquired",
    );
    console.log("PASS mounted chat start and stop use one lease");
  }

  {
    const timers = new FakeTimers();
    const restoreTimers = timers.install();
    const startArgs: Array<Record<string, unknown> | undefined> = [];
    let stops = 0;
    let activeListens = 0;
    __setListenForTest(async () => {
      activeListens += 1;
      return () => { activeListens -= 1; };
    });
    __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
      if (command === "chat_start") {
        startArgs.push(args);
        return hostStartPending(args?.subscriptionId, `epoch-${startArgs.length}`, 0);
      }
      if (command === "chat_stop") stops += 1;
      return {};
    }) as never);
    const session = await mountSession("sid-1");
    await session.render("sid-2");
    await session.render("sid-3");
    assert(stops === 2 && activeListens === 1, "T3 rotations release only stale subscriptions");
    await timers.advance(0);
    assert(startArgs.length === 3, "T3 resyncs each explicit pending session rotation");
    assert(stops === 2 && activeListens === 1, "T3 rotation keeps listener ownership singular");
    await act(async () => session.root.unmount());
    assert(Number(activeListens) === 0, "T3 unmount releases listener");
    restoreTimers();
    console.log("PASS T3 pending rotations replace subscriptions with singular listener ownership");
  }

  {
    let starts = 0;
    let resolveResync!: () => void;
    const resynced = new Promise<void>((resolve) => {
      resolveResync = resolve;
    });
    let handler: ((event: { payload: unknown }) => void) | null = null;
    __setListenForTest(async (_event, nextHandler) => {
      handler = nextHandler as typeof handler;
      return () => {};
    });
    __setInvokeForTest((async (command: string, args: Record<string, unknown> = {}) => {
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
      if (command !== "chat_start") return {};
      starts += 1;
      return starts === 1
        ? startPageReply(args.subscriptionId, [hostRow("one", 1, "one", { timestamp: "1" })], { epoch: "epoch-1", revision: 1 })
        : startPageReply(args.subscriptionId, [
            hostRow("one", 1, "one updated", { timestamp: "1" }),
            hostRow("three", 3, "three", { timestamp: "3" }),
          ], { epoch: "epoch-2", revision: 1 });
    }) as never);
    const diagnosticSink = (event: ChatSessionDiagnosticEvent) => {
      if (event.edge === "state_commit" && event.sourceSessionId === "sid-2" && event.messageIds.length === 2) resolveResync();
    };
    const session = await mountSession("sid-1", true, null, diagnosticSink);
    await act(async () => handler?.({
      payload: hostChatEvent("tab", hostChange(2, {
        epoch: "epoch-1",
        upserts: [hostRow("two", 2, "two", { timestamp: "2" })],
      })),
    }));
    await session.render("sid-2");
    await resynced;
    const messages = session.latest().messages;
    assert(starts === 2, "T4 attached rotation performs one coalesced resync");
    assert(
      messages.map((message) => message.content).join(",") === "one updated,three",
      "T4 rotation projects exactly the rotated session window, in order",
    );
    await act(async () => session.root.unmount());
    console.log("PASS T4 attached rotation preserves transcript order");
  }

  {
    let starts = 0;
    let stops = 0;
    __setListenForTest(async () => () => {});
    __setInvokeForTest((async (command: string, args: Record<string, unknown> = {}) => {
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
      if (command === "chat_start") {
        starts += 1;
        return startPageReply(args.subscriptionId, [hostRow("history", 1, "kept", { timestamp: "1" })]);
      }
      if (command === "chat_stop") stops += 1;
      return {};
    }) as never);
    const session = await mountSession("sid-1");
    await session.render("sid-1", false);
    await session.render("sid-1", true);
    assert(stops === 1 && starts === 2, "T5 visibility transition performs one stop/start pair");
    assert(session.latest().messages[0]?.content === "kept", "T5 visibility transition restores the authoritative snapshot");
    await act(async () => session.root.unmount());
    console.log("PASS T5 visibility restart rebuilds the transcript");
  }

  {
    const timers = new FakeTimers();
    const restoreTimers = timers.install();
    const startArgs: Array<Record<string, unknown> | undefined> = [];
    const initialAttach = {
      resolve: null as ((result: unknown) => void) | null,
    };
    let stops = 0;
    let activeListens = 0;
    __setListenForTest(async () => {
      activeListens += 1;
      return () => { activeListens -= 1; };
    });
    __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
      if (command === "chat_start") {
        startArgs.push(args);
        if (startArgs.length === 1) {
          return new Promise((resolve) => { initialAttach.resolve = resolve; });
        }
        return hostStartPending(args?.subscriptionId, `epoch-${startArgs.length}`, 0);
      }
      if (command === "chat_stop") stops += 1;
      return {};
    }) as never);
    const session = await mountSession("sid-1", true, "nonce-1");
    await session.render("sid-2", true, "nonce-2");
    await session.render("sid-3", true, "nonce-2");
    await timers.advance(0);
    assert((startArgs[0]?.signal as AbortSignal | undefined)?.aborted === true, "T6 rotation aborts the superseded in-flight attachment");
    assert(startArgs.length === 3 && activeListens === 1, "T6 aborted initial attach does not block later authorities");
    const stopsBeforeStale = stops;
    initialAttach.resolve?.(hostStartPending(startArgs[0]?.subscriptionId, "epoch-1", 0));
    await flush();
    await timers.advance(30_000);
    assert(Number(startArgs.length) === 3, "T6 resolving a stale initial attach does not poll or reattach again");
    assert(Number(stops) === stopsBeforeStale + 1 && activeListens === 1, "T6 stale completion discards only its own foreign subscription");
    await act(async () => session.root.unmount());
    restoreTimers();
    console.log("PASS T6 superseded rotations abort stalled attach and preserve the active lease without polling");
  }

  {
    const timers = new FakeTimers();
    const restoreTimers = timers.install();
    const startArgs: Array<Record<string, unknown> | undefined> = [];
    const retryAttach = {
      resolve: null as ((result: unknown) => void) | null,
    };
    let stops = 0;
    let activeListens = 0;
    __setListenForTest(async () => {
      activeListens += 1;
      return () => { activeListens -= 1; };
    });
    __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
      if (command === "chat_start") {
        startArgs.push(args);
        if (startArgs.length === 2) {
          return new Promise((resolve) => { retryAttach.resolve = resolve; });
        }
        return startPageReply(args?.subscriptionId, [], { epoch: `epoch-${startArgs.length}` });
      }
      if (command === "chat_stop") stops += 1;
      return {};
    }) as never);
    const session = await mountSession("sid-1");
    await act(async () => window.dispatchEvent(new CustomEvent("codeterm:chat-reattached", { detail: { tabId: "tab" } })));
    await flush();
    await session.render("sid-2");
    await session.render("sid-3");
    await timers.advance(0);
    assert((startArgs[1]?.signal as AbortSignal | undefined)?.aborted === true, "T7 authority rotation aborts the superseded retry request");
    assert(startArgs.length === 4 && activeListens === 1, "T7 aborted retry does not block the latest authority");
    const stopsBeforeStale = stops;
    retryAttach.resolve?.(hostStartPending(startArgs[1]?.subscriptionId, "epoch-2", 0));
    await flush();
    await timers.advance(30_000);
    assert(Number(startArgs.length) === 4, "T7 stale retry completion does not poll or reattach again");
    assert(
      Number(stops) === stopsBeforeStale + 1 && activeListens === 1,
      `T7 stale completion releases its own superseded subscription (${stops}/${activeListens})`,
    );
    await act(async () => session.root.unmount());
    restoreTimers();
    console.log("PASS T7 attaching rotations preserve listener ownership");
  }

  {
    const timers = new FakeTimers();
    const restoreTimers = timers.install();
    const startArgs: Array<Record<string, unknown> | undefined> = [];
    let stops = 0;
    let activeListens = 0;
    __setListenForTest(async () => {
      activeListens += 1;
      return () => { activeListens -= 1; };
    });
    __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
      if (command === "chat_start") {
        startArgs.push(args);
        if (startArgs.length === 1) throw new Error("initial attach failed");
        return hostStartPending(args?.subscriptionId, `epoch-${startArgs.length}`, 0);
      }
      if (command === "chat_stop") stops += 1;
      return {};
    }) as never);
    const session = await mountSession("sid-1");
    await session.render("sid-2");
    await session.render("sid-3");
    await timers.advance(0);
    assert(startArgs.length === 3, "T8 failed rotation reaches the latest session");
    assert(
      stops >= 1 && activeListens === 1,
      `T8 failed rotation preserves singular listener ownership (${stops}/${activeListens})`,
    );
    await timers.advance(30_000);
    assert(startArgs.length === 3, "T8 failed rotation keeps no-polling behavior");
    await act(async () => session.root.unmount());
    restoreTimers();
    console.log("PASS T8 failed rotations preserve listener ownership without polling");
  }

  {
    const timers = new FakeTimers();
    const restoreTimers = timers.install();
    let handler: ((event: { payload: unknown }) => void) | null = null;
    __setListenForTest(async (_event, nextHandler) => {
      handler = nextHandler as typeof handler;
      return () => {};
    });
    const startupText = "You are Theo. You are a frontend worker fixing a transcript projection/dedup defect.";
    let starts = 0;
    __setInvokeForTest((async (command: string, args: Record<string, unknown> = {}) => {
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
      if (command === "chat_start") {
        starts += 1;
        return startPageReply(
          args.subscriptionId,
          [hostRow("user-1", 1, startupText, { type: "user" })],
          { epoch: starts === 1 ? "unbound:tab:null" : "epoch-c73becde", revision: 1 },
        );
      }
      return {};
    }) as never);
    const session = await mountSession(null);
    await session.render("c73becde");
    await timers.advance(0);
    await act(async () => {
      handler?.({
        payload: hostChatEvent("tab", hostChange(1, {
          epoch: "epoch-c73becde",
          upserts: [hostRow("user-1", 1, startupText, { type: "user" })],
        })),
      });
    });
    assert(
      starts === 2
        && session.latest().messages.length === 1
        && session.latest().messages[0]?.content === startupText,
      "P0 provisional-to-bound reattach keeps one visible attachment lineage",
    );
    await act(async () => session.root.unmount());
    restoreTimers();
    console.log("PASS P0 provisional-to-bound reattach keeps attachment lineage");
  }

  {
    let handler: ((event: { payload: unknown }) => void) | null = null;
    __setListenForTest(async (_event, nextHandler) => {
      handler = nextHandler as typeof handler;
      return () => {};
    });
    const startupText = "You are Theo. You are a frontend worker fixing a transcript projection/dedup defect.";
    __setInvokeForTest((async (command: string, args: Record<string, unknown> = {}) => {
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
      if (command === "chat_start") {
        return startPageReply(
          args.subscriptionId,
          [hostRow("user-1", 1, startupText, { type: "user" })],
          { epoch: "epoch-c73becde", revision: 1 },
        );
      }
      return {};
    }) as never);
    const session = await mountSession("c73becde");
    await act(async () => {
      handler?.({
        payload: hostChatEvent("tab", hostChange(1, {
          epoch: "epoch-c73becde",
          upserts: [hostRow("user-1", 1, startupText, { type: "user" })],
        })),
      });
    });
    assert(
      session.latest().messages.length === 1
        && session.latest().messages[0]?.content === startupText,
      "P0 launch snapshot/live pair projects one stable user bubble",
    );
    await act(async () => {
      handler?.({
        payload: hostChatEvent("tab", hostChange(2, {
          epoch: "epoch-c73becde",
          upserts: [
            hostRow("repeat-user-2", 2, "continue", { type: "user" }),
            hostRow("repeat-user-3", 3, "continue", { type: "user" }),
          ],
        })),
      });
    });
    assert(
      session.latest().messages.filter((message) => message.content === "continue").length === 2,
      "P0 distinct user sequences preserve true repeated text",
    );
    await act(async () => session.root.unmount());
    console.log("PASS P0 snapshot/live stable identity reconciliation");
  }
  clearHostChatPictures();
  setEventStreamId(null);
  __setInvokeForTest(null);
  __setListenForTest(null);
  assert(statusListeners === 0, "delivery-status listeners are released on unmount");
}

void runChatSessionHookTests()
  .then(() => console.log("chat test-mode seam checks passed"))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
