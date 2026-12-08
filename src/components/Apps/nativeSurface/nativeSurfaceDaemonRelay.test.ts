import { beforeEach, describe, expect, it, vi } from "vitest";

const daemon = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  listen: vi.fn<(event: string, handler: (event: { payload: unknown }) => void) => Promise<() => void>>(),
  setState: vi.fn<(appId: string, state: unknown) => Promise<void>>(),
  clientPeers: [] as Array<string | null>,
  peerObservers: new Map<string, (event: { type: string; data?: unknown }) => void>(),
}));
vi.mock("../../../lib/bridge", () => ({ invoke: daemon.invoke, listen: daemon.listen }));
vi.mock("../../../lib/workspaceAppsClient", () => ({
  resolveWorkspaceAppsClient: (peerId: string | null) => {
    daemon.clientPeers.push(peerId);
    return { setState: daemon.setState };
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

import { createEmbeddedDaemonRelay } from "./embeddedDaemonRelay";
import { handleSurfaceDaemonMessage, resetSurfaceDaemonRelay, surfaceDaemonSubscriptionCount } from "./nativeSurfaceDaemonHost";
import {
  parseChildToHostMessage,
  parseHostToChildMessage,
  type HostToChildMessage,
} from "./nativeSurfaceProtocol";

const KEY = "self:app";

/** Child and host ends joined the way the shell joins them: JSON across, parsed on arrival. */
function connect() {
  let deliver: (message: HostToChildMessage) => void = () => undefined;
  const post = (_key: string, message: HostToChildMessage) => {
    const parsed = parseHostToChildMessage(JSON.parse(JSON.stringify(message)));
    if (parsed) deliver(parsed);
  };
  const relay = createEmbeddedDaemonRelay({
    send: async (message) => {
      const parsed = parseChildToHostMessage(JSON.parse(JSON.stringify(message)));
      if (!parsed || !handleSurfaceDaemonMessage(KEY, parsed, post)) throw new Error("refused by the host");
    },
    subscribe: async (handler) => {
      deliver = handler;
    },
  });
  return relay;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("app surface daemon relay", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    daemon.clientPeers.length = 0;
    daemon.peerObservers.clear();
    resetSurfaceDaemonRelay(KEY);
  });

  it("runs the bridge's daemon calls through the host and returns their results", async () => {
    daemon.invoke.mockResolvedValueOnce({ sent: true });
    daemon.setState.mockResolvedValueOnce(undefined);
    const relay = connect();

    await expect(relay.invoke("chat_send_text", { tabId: "t1", text: "hi" })).resolves.toEqual({ sent: true });
    expect(daemon.invoke).toHaveBeenCalledWith("chat_send_text", { tabId: "t1", text: "hi" });

    await relay.client("peer-a").setState?.("app_1", { n: 1 });
    expect(daemon.setState).toHaveBeenCalledWith("app_1", { n: 1 });
    expect(daemon.clientPeers).toEqual(["peer-a"]);
  });

  it("carries a daemon failure back as a rejection", async () => {
    daemon.invoke.mockRejectedValueOnce(new Error("tab is gone"));
    await expect(connect().invoke("chat_send_text", { tabId: "t1", text: "hi" })).rejects.toThrow("tab is gone");
  });

  it("refuses anything outside what the app bridge uses", async () => {
    const relay = connect();
    await expect(relay.invoke("close_tab", { tabId: "t1" })).rejects.toThrow();
    await expect(relay.listen("config-changed", () => undefined)).rejects.toThrow();
    expect(parseChildToHostMessage({ kind: "daemon-call", callId: 1, call: { op: "client", method: "close", peerId: null, args: [] } })).toBeNull();
    expect(parseChildToHostMessage({ kind: "daemon-listen", subId: 1, event: "config-changed", peerId: null })).toBeNull();
    expect(daemon.invoke).not.toHaveBeenCalled();
  });

  it("forwards subscribed events until unsubscribed, from this machine and from a peer", async () => {
    let emit: (payload: unknown) => void = () => undefined;
    daemon.listen.mockImplementation(async (_event, handler) => {
      emit = (payload) => handler({ payload });
      return () => {
        emit = () => undefined;
      };
    });
    const relay = connect();
    const received: unknown[] = [];
    const stop = await relay.listen("workspace-app-message", (event) => received.push(event.payload));
    await settle();
    emit({ app_id: "app_1" });
    await settle();
    expect(received).toEqual([{ app_id: "app_1" }]);

    const peerReceived: unknown[] = [];
    relay.observePeer("peer-a", (event) => peerReceived.push(event));
    await settle();
    daemon.peerObservers.get("peer-a")?.({ type: "workspace-app-message", data: { app_id: "app_2" } });
    daemon.peerObservers.get("peer-a")?.({ type: "plans-loaded" });
    await settle();
    expect(peerReceived).toEqual([{ type: "workspace-app-message", data: { app_id: "app_2" } }]);

    stop();
    await settle();
    emit({ app_id: "late" });
    await settle();
    expect(received).toHaveLength(1);
    expect(surfaceDaemonSubscriptionCount(KEY)).toBe(1);
  });

  it("ends a surface's subscriptions and drops late results when its page goes away", async () => {
    let finish: (value: unknown) => void = () => undefined;
    daemon.invoke.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const release = vi.fn();
    daemon.listen.mockResolvedValue(release);
    const relay = connect();
    const pending = relay.invoke("chat_send_text", { tabId: "t1", text: "hi" });
    void relay.listen("workspace-app-drop-progress", () => undefined);
    await settle();

    resetSurfaceDaemonRelay(KEY);
    expect(release).toHaveBeenCalled();
    expect(surfaceDaemonSubscriptionCount(KEY)).toBe(0);
    finish({ late: true });
    const outcome = await Promise.race([pending.then(() => "answered"), settle().then(() => "dropped")]);
    expect(outcome).toBe("dropped");
  });
});
