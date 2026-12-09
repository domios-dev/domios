import { beforeEach, describe, expect, it, vi } from "vitest";

const daemon = vi.hoisted(() => {
  const handlers = new Map<string, Set<(event: { payload: unknown }) => void>>();
  return {
    invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
    setState: vi.fn<(appId: string, state: unknown) => Promise<void>>(),
    updateInspectFrame: vi.fn<(appId: string, payload: unknown) => Promise<void>>(),
    clientPeers: [] as Array<string | null>,
    peerObservers: new Map<string, (event: { type: string; data?: unknown }) => void>(),
    handlers,
    /** Holds the host's listen() open until released, to stand for a slow daemon subscription. */
    holdListen: null as Promise<void> | null,
    emit(event: string, payload: unknown) {
      for (const handler of handlers.get(event) ?? []) handler({ payload });
    },
    listenerCount(event: string) {
      return handlers.get(event)?.size ?? 0;
    },
  };
});
vi.mock("../../../lib/bridge", () => ({
  invoke: daemon.invoke,
  listen: (event: string, handler: (event: { payload: unknown }) => void) => {
    const set = daemon.handlers.get(event) ?? new Set();
    set.add(handler);
    daemon.handlers.set(event, set);
    const unlisten = () => set.delete(handler);
    return daemon.holdListen ? daemon.holdListen.then(() => unlisten) : Promise.resolve(unlisten);
  },
}));
vi.mock("../../../lib/workspaceAppsClient", () => ({
  resolveWorkspaceAppsClient: (peerId: string | null) => {
    daemon.clientPeers.push(peerId);
    return { setState: daemon.setState, updateInspectFrame: daemon.updateInspectFrame };
  },
  setWorkspaceAppsClientOverride: () => undefined,
}));
vi.mock("../../../lib/peerEventRail", () => ({
  peerEventRail: {
    observe: (peerId: string, listener: (event: { type: string; data?: unknown }) => void) => {
      daemon.peerObservers.set(peerId, listener);
      return () => daemon.peerObservers.delete(peerId);
    },
  },
}));

import { __resetEarlyAppEventCaptureForTest } from "../appEarlyEventCapture";
import { createEmbeddedDaemonRelay } from "./embeddedDaemonRelay";
import {
  MAX_SURFACE_SUBSCRIPTIONS,
  bindSurfaceDaemonRelay,
  closeSurfaceDaemonRelay,
  handleSurfaceDaemonMessage,
  openSurfaceDaemonRelay,
  surfaceDaemonSubscriptionCount,
} from "./nativeSurfaceDaemonHost";
import { parseChildToHostMessage, parseHostToChildMessage, type HostToChildMessage } from "./nativeSurfaceProtocol";

const KEY = "peer-a:app_1";

/** The page loaded in the surface's webview right now: host posts reach only it. */
let livePage: (message: HostToChildMessage) => void = () => undefined;

function post(_key: string, message: HostToChildMessage): void {
  const parsed = parseHostToChildMessage(JSON.parse(JSON.stringify(message)));
  if (parsed) livePage(parsed);
}

/** A page load of the child, joined to the host the way the shell joins them: JSON across, parsed on arrival. */
function loadPage(page = `page-${Math.random()}`) {
  return createEmbeddedDaemonRelay(
    {
      send: async (message) => {
        const parsed = parseChildToHostMessage(JSON.parse(JSON.stringify(message)));
        if (!parsed || !handleSurfaceDaemonMessage(KEY, parsed, post)) throw new Error("refused by the host");
      },
      subscribe: async (handler) => {
        livePage = handler;
      },
    },
    page,
  );
}

/** A mounted surface showing app_1 of peer-a, controlled by tab t1. */
function mountBound() {
  openSurfaceDaemonRelay(KEY, "app_1");
  bindSurfaceDaemonRelay(KEY, { appId: "app_1", peerId: "peer-a", controllerTabId: "t1" });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

async function outcome(promise: Promise<unknown>): Promise<string> {
  void promise.catch(() => undefined);
  return Promise.race([promise.then(() => "answered", () => "refused"), settle().then(() => "pending")]);
}

describe("app surface daemon relay", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    daemon.clientPeers.length = 0;
    daemon.peerObservers.clear();
    daemon.handlers.clear();
    daemon.holdListen = null;
    livePage = () => undefined;
    closeSurfaceDaemonRelay(KEY);
    __resetEarlyAppEventCaptureForTest();
  });

  it("runs the surface's own calls through the host and returns their results", async () => {
    mountBound();
    daemon.invoke.mockResolvedValueOnce({ sent: true });
    daemon.setState.mockResolvedValueOnce(undefined);
    const relay = loadPage();

    await expect(
      relay.invoke("chat_send_text", { tabId: "mesh:peer-a/t1", text: "hi", callerTabId: "t9" }),
    ).resolves.toEqual({ sent: true });
    expect(daemon.invoke).toHaveBeenCalledWith("chat_send_text", { tabId: "mesh:peer-a/t1", text: "hi" });
    await relay.client("peer-a").setState?.("app_1", { n: 1 });
    expect(daemon.setState).toHaveBeenCalledWith("app_1", { n: 1 });
    expect(daemon.clientPeers).toEqual(["peer-a"]);
  });

  it("carries a daemon failure back as a rejection", async () => {
    mountBound();
    daemon.invoke.mockRejectedValueOnce(new Error("tab is gone"));
    await expect(loadPage().invoke("chat_send_text", { tabId: "mesh:peer-a/t1", text: "hi" })).rejects.toThrow("tab is gone");
  });

  it("refuses calls for another app, another peer, another tab, or before the surface is bound", async () => {
    openSurfaceDaemonRelay(KEY, "app_1");
    const relay = loadPage();
    await expect(relay.client("peer-a").setState?.("app_1", {})).rejects.toThrow("no app yet");
    bindSurfaceDaemonRelay(KEY, { appId: "app_1", peerId: "peer-a", controllerTabId: "t1" });

    await expect(relay.client("peer-a").setState?.("app_2", {})).rejects.toThrow("another app");
    await expect(relay.client(null).setState?.("app_1", {})).rejects.toThrow("another peer");
    await expect(relay.client("peer-a").openLink?.({ slug: "s", object: "o", caller_app_id: "app_2" })).rejects.toThrow(
      "another app",
    );
    await expect(relay.invoke("chat_send_text", { tabId: "t9", text: "hi" })).rejects.toThrow("controller");
    expect(daemon.invoke).not.toHaveBeenCalled();
    expect(daemon.setState).not.toHaveBeenCalled();
  });

  it("refuses anything outside what the app bridge uses, without reaching a daemon transport", async () => {
    mountBound();
    const relay = loadPage();
    await expect(relay.invoke("close_tab", { tabId: "t1" })).rejects.toThrow();
    await expect(relay.listen("config-changed", () => undefined)).rejects.toThrow();
    await expect(relay.client("peer-a").close?.("app_1")).rejects.toThrow("not available");
    expect(
      parseChildToHostMessage({ kind: "daemon-call", page: "p", callId: 1, call: { op: "client", method: "close", peerId: null, args: [] } }),
    ).toBeNull();
    expect(daemon.invoke).not.toHaveBeenCalled();
    expect(daemon.clientPeers).toEqual([]);
  });

  it("resolves a subscription only once the host listens, then forwards until unsubscribed", async () => {
    mountBound();
    let release: () => void = () => undefined;
    daemon.holdListen = new Promise((resolve) => (release = resolve));
    const relay = loadPage();
    const received: unknown[] = [];
    const subscribing = relay.listen("workspace-app-message", (event) => received.push(event.payload));
    expect(await outcome(subscribing)).toBe("pending");
    release();
    const stop = await subscribing;
    daemon.emit("workspace-app-message", { app_id: "app_1" });
    expect(received).toEqual([{ app_id: "app_1" }]);

    stop();
    await settle();
    daemon.emit("workspace-app-message", { app_id: "app_1", late: true });
    expect(received).toHaveLength(1);
    expect(daemon.listenerCount("workspace-app-message")).toBe(0);
  });

  it("keeps a page's subscriptions made before its ready, and moves them to a reloaded page", async () => {
    mountBound();
    const first = loadPage("first");
    const firstGot: string[] = [];
    await first.listen<{ id: string }>("workspace-app-message", (event) => firstGot.push(`msg ${event.payload.id}`));
    await first.listen<{ id: string }>("workspace-app-inspect-request", (event) =>
      firstGot.push(`inspect ${event.payload.id}`),
    );
    // The page's ready message, sent after it subscribed, leaves the relay alone.
    expect(handleSurfaceDaemonMessage(KEY, { kind: "ready" }, post)).toBe(false);
    daemon.emit("workspace-app-message", { app_id: "app_1", id: "a" });
    expect(firstGot).toEqual(["msg a"]);

    // Reload: the new page's ids start over and collide with the old page's.
    const second = loadPage("second");
    const secondGot: string[] = [];
    await second.listen<{ id: string }>("workspace-app-message", (event) => secondGot.push(`msg ${event.payload.id}`));
    await second.listen<{ id: string }>("workspace-app-inspect-request", (event) => secondGot.push(`inspect ${event.payload.id}`));
    expect(handleSurfaceDaemonMessage(KEY, { kind: "ready" }, post)).toBe(false);

    daemon.emit("workspace-app-inspect-request", { app_id: "app_1", id: "1" });
    daemon.emit("workspace-app-inspect-request", { app_id: "app_1", id: "2" });
    for (let index = 0; index < 8; index += 1) daemon.emit("workspace-app-message", { app_id: "app_1", id: String(index) });
    expect(secondGot).toEqual(["inspect 1", "inspect 2", ...Array.from({ length: 8 }, (_, index) => `msg ${index}`)]);
    expect(firstGot).toEqual(["msg a"]);
    expect(surfaceDaemonSubscriptionCount(KEY)).toBe(2);
    expect(daemon.listenerCount("workspace-app-message")).toBe(1);
  });

  it("sends a surface only its own app's events", async () => {
    mountBound();
    const relay = loadPage();
    const received: unknown[] = [];
    await relay.listen("workspace-app-message", (event) => received.push(event.payload));
    daemon.emit("workspace-app-message", { app_id: "app_2", n: 1 });
    daemon.emit("workspace-app-message", { n: 2 });
    daemon.emit("workspace-app-message", { app_id: "app_1", n: 3 });
    expect(received).toEqual([{ app_id: "app_1", n: 3 }]);
  });

  it("ignores a reply addressed to the page it replaced", async () => {
    mountBound();
    const sent: unknown[] = [];
    let deliver: (message: HostToChildMessage) => void = () => undefined;
    const relay = createEmbeddedDaemonRelay(
      {
        send: async (message) => {
          sent.push(message);
        },
        subscribe: async (handler) => {
          deliver = handler;
        },
      },
      "second",
    );
    const pending = relay.client("peer-a").setState?.("app_1", {}) ?? Promise.resolve();
    await settle();
    expect(sent).toHaveLength(1);
    deliver({ kind: "daemon-result", page: "first", callId: 1, ok: true, value: "stale" });
    expect(await outcome(pending)).toBe("pending");
    deliver({ kind: "daemon-result", page: "second", callId: 1, ok: true, value: "own" });
    await expect(pending).resolves.toBe("own");
  });

  it("runs a page's client calls in the order it sent them", async () => {
    mountBound();
    let finishFirst: () => void = () => undefined;
    daemon.setState
      .mockImplementationOnce(() => new Promise<void>((resolve) => (finishFirst = resolve)))
      .mockResolvedValueOnce(undefined);
    const relay = loadPage();
    const first = relay.client("peer-a").setState?.("app_1", { n: 1 });
    const second = relay.client("peer-a").setState?.("app_1", { n: 2 });
    await settle();
    expect(daemon.setState).toHaveBeenCalledTimes(1);
    finishFirst();
    await Promise.all([first, second]);
    expect(daemon.setState.mock.calls.map((call) => call[1])).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it("forwards a peer's events only to that peer's surface", async () => {
    mountBound();
    const relay = loadPage();
    const peerReceived: unknown[] = [];
    relay.observePeer("peer-a", (event) => peerReceived.push(event));
    await settle();
    daemon.peerObservers.get("peer-a")?.({ type: "workspace-app-message", data: { app_id: "app_1" } });
    daemon.peerObservers.get("peer-a")?.({ type: "workspace-app-message", data: { app_id: "app_9" } });
    daemon.peerObservers.get("peer-a")?.({ type: "plans-loaded" });
    expect(peerReceived).toEqual([{ type: "workspace-app-message", data: { app_id: "app_1" } }]);

    relay.observePeer("peer-b", () => undefined);
    await settle();
    expect(daemon.peerObservers.has("peer-b")).toBe(false);
  });

  it("caps a surface's subscriptions and forgets a refused one", async () => {
    mountBound();
    const relay = loadPage();
    for (let index = 0; index < MAX_SURFACE_SUBSCRIPTIONS; index += 1) {
      await relay.listen("workspace-app-drop-progress", () => undefined);
    }
    await expect(relay.listen("workspace-app-drop-progress", () => undefined)).rejects.toThrow("too many");
    expect(surfaceDaemonSubscriptionCount(KEY)).toBe(MAX_SURFACE_SUBSCRIPTIONS);
  });

  it("drops a reloaded page's late results, and everything once the surface unmounts", async () => {
    mountBound();
    let finish: (value: unknown) => void = () => undefined;
    daemon.invoke.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const first = loadPage("first");
    const pending = first.invoke("chat_send_text", { tabId: "mesh:peer-a/t1", text: "hi" });
    await first.listen("workspace-app-drop-progress", () => undefined);

    const second = loadPage("second");
    await second.listen("workspace-app-message", () => undefined);
    finish({ late: true });
    expect(await outcome(pending)).toBe("pending");
    expect(daemon.listenerCount("workspace-app-drop-progress")).toBe(0);

    closeSurfaceDaemonRelay(KEY);
    expect(daemon.listenerCount("workspace-app-message")).toBe(0);
    expect(await outcome(second.client("peer-a").setState?.("app_1", {}) ?? Promise.resolve())).toBe("pending");
    expect(daemon.setState).not.toHaveBeenCalled();
  });

  it("replays events arriving between relay open and daemon-listen in FIFO order with no duplicates", async () => {
    mountBound();
    await settle();
    // Events posted after placement/mount before the child webview finishes loading and subscribes.
    daemon.emit("workspace-app-message", { app_id: "app_2", seq: "other-app" });
    daemon.emit("workspace-app-message", { app_id: "app_1", seq: "early-1" });
    daemon.emit("workspace-app-message", { app_id: "app_1", seq: "early-2" });
    daemon.emit("workspace-app-inspect-request", { app_id: "app_1", request_id: "ins-early" });

    const relay = loadPage("first");
    const messages: unknown[] = [];
    const inspects: unknown[] = [];
    const stopMsg = await relay.listen("workspace-app-message", (event) => messages.push(event.payload));
    const stopInspect = await relay.listen("workspace-app-inspect-request", (event) => inspects.push(event.payload));

    expect(messages).toEqual([
      { app_id: "app_1", seq: "early-1" },
      { app_id: "app_1", seq: "early-2" },
    ]);
    expect(inspects).toEqual([{ app_id: "app_1", request_id: "ins-early" }]);
    // Capture listeners are released once the real subscriptions take over.
    expect(daemon.listenerCount("workspace-app-message")).toBe(1);
    expect(daemon.listenerCount("workspace-app-inspect-request")).toBe(1);

    // Live events arrive once after replay in order.
    daemon.emit("workspace-app-message", { app_id: "app_1", seq: "live-3" });
    expect(messages).toEqual([
      { app_id: "app_1", seq: "early-1" },
      { app_id: "app_1", seq: "early-2" },
      { app_id: "app_1", seq: "live-3" },
    ]);

    stopMsg();
    stopInspect();
    await settle();
    expect(daemon.listenerCount("workspace-app-message")).toBe(0);
    expect(daemon.listenerCount("workspace-app-inspect-request")).toBe(0);
  });

  it("delivers an event once when it arrives in the microtask window before listen settles", async () => {
    mountBound();
    await settle();
    daemon.emit("workspace-app-message", { app_id: "app_1", seq: "before-listen" });
    let release: () => void = () => undefined;
    daemon.holdListen = new Promise((resolve) => (release = resolve));

    const relay = loadPage("first");
    const messages: unknown[] = [];
    const subscribing = relay.listen("workspace-app-message", (event) => messages.push(event.payload));
    await settle();
    // Host listen() registered synchronously and claimed capture; an event before listen resolves arrives once.
    daemon.emit("workspace-app-message", { app_id: "app_1", seq: "during-subscribe" });
    release();
    await subscribing;
    expect(messages).toEqual([
      { app_id: "app_1", seq: "before-listen" },
      { app_id: "app_1", seq: "during-subscribe" },
    ]);
    expect(daemon.listenerCount("workspace-app-message")).toBe(1);
  });

  it("re-arms capture on native reload so events posted immediately reach the new page once", async () => {
    mountBound();
    const first = loadPage("first");
    const firstMessages: unknown[] = [];
    await first.listen("workspace-app-message", (event) => firstMessages.push(event.payload));
    await first.listen("workspace-app-inspect-request", () => undefined);

    // Reload: new page triggers adoptPage (e.g. via initial inspect frame upsert) before subscribing to messages.
    const second = loadPage("second");
    daemon.updateInspectFrame.mockResolvedValue(undefined);
    await second.client("peer-a").updateInspectFrame?.("app_1", {
      frame_id: "frame_reloaded",
      action: "upsert",
      client_kind: "desktop",
      focused: true,
      last_active_at: 2,
    });
    // Event posted right after reload, before the new page calls listen("workspace-app-message").
    daemon.emit("workspace-app-message", { app_id: "app_1", seq: "after-reload-1" });

    const secondMessages: unknown[] = [];
    await second.listen("workspace-app-message", (event) => secondMessages.push(event.payload));
    daemon.emit("workspace-app-message", { app_id: "app_1", seq: "after-reload-2" });

    expect(firstMessages).toEqual([]);
    expect(secondMessages).toEqual([
      { app_id: "app_1", seq: "after-reload-1" },
      { app_id: "app_1", seq: "after-reload-2" },
    ]);
    expect(daemon.listenerCount("workspace-app-message")).toBe(1);

    // Full webview recreate also preserves capture across unmount -> remount.
    closeSurfaceDaemonRelay(KEY, { preserveCapture: true });
    daemon.emit("workspace-app-message", { app_id: "app_1", seq: "during-recreate" });
    mountBound();
    const third = loadPage("third");
    const thirdMessages: unknown[] = [];
    await third.listen("workspace-app-message", (event) => thirdMessages.push(event.payload));
    expect(thirdMessages).toEqual([{ app_id: "app_1", seq: "during-recreate" }]);
  });

  it("serializes inspect-frame remove after any in-flight upsert on reload and close", async () => {
    mountBound();
    let resolveUpsert: () => void = () => undefined;
    const actions: Array<{ frame_id: string; action: string }> = [];
    daemon.updateInspectFrame.mockImplementation((_appId, payload) => {
      const entry = payload as { frame_id: string; action: string };
      actions.push({ frame_id: entry.frame_id, action: entry.action });
      if (entry.frame_id === "frame_1" && entry.action === "upsert") {
        return new Promise<void>((resolve) => {
          resolveUpsert = resolve;
        });
      }
      return Promise.resolve();
    });

    const first = loadPage("first");
    const heldUpsert = first.client("peer-a").updateInspectFrame?.("app_1", {
      frame_id: "frame_1",
      action: "upsert",
      client_kind: "desktop",
      focused: true,
      last_active_at: 1,
    });
    await settle();
    expect(actions).toEqual([{ frame_id: "frame_1", action: "upsert" }]);

    // Reload while frame_1's upsert is still in flight: remove must wait behind the held upsert.
    const second = loadPage("second");
    const secondUpsert = second.client("peer-a").updateInspectFrame?.("app_1", {
      frame_id: "frame_2",
      action: "upsert",
      client_kind: "desktop",
      focused: true,
      last_active_at: 2,
    });
    await settle();
    expect(actions).toEqual([{ frame_id: "frame_1", action: "upsert" }]);

    resolveUpsert();
    await secondUpsert;
    void heldUpsert?.catch(() => undefined);
    expect(actions).toEqual([
      { frame_id: "frame_1", action: "upsert" },
      { frame_id: "frame_1", action: "remove" },
      { frame_id: "frame_2", action: "upsert" },
    ]);

    // Closing the surface also chains frame_2's remove last on clientCalls.
    closeSurfaceDaemonRelay(KEY);
    await settle();
    expect(actions).toEqual([
      { frame_id: "frame_1", action: "upsert" },
      { frame_id: "frame_1", action: "remove" },
      { frame_id: "frame_2", action: "upsert" },
      { frame_id: "frame_2", action: "remove" },
    ]);
  });
});
