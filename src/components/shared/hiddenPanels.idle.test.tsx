import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiConfig, AppConfig } from "../../lib/types";
import { MultiplexerActionsContext, MuxStateStoreContext } from "../../store/multiplexer/context";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import type { ExtendedState } from "../../store/multiplexer/tree";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bridgeState = vi.hoisted(() => ({
  listeners: new Map<string, Set<(ev: { payload: unknown }) => void>>(),
  invokeCalls: [] as Array<{ cmd: string; args?: Record<string, unknown> }>,
  sigmaInstances: 0,
  sigmaKills: 0,
  sigmaCamera: { x: 0.5, y: 0.5, ratio: 1, angle: 0 },
  restoredCamera: null as { x: number; y: number; ratio: number; angle: number } | null,
}));

vi.mock("../../lib/bridge", () => ({
  IS_WEB: false,
  listen: vi.fn(async (event: string, handler: (ev: { payload: unknown }) => void) => {
    let set = bridgeState.listeners.get(event);
    if (!set) {
      set = new Set();
      bridgeState.listeners.set(event, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
      if (set?.size === 0) bridgeState.listeners.delete(event);
    };
  }),
  invoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    bridgeState.invokeCalls.push({ cmd, args });
    if (cmd === "mesh_inventory_list") return { resources: [] };
    if (cmd === "mesh_get_status") return { instance_name: "desk", local_ip: "127.0.0.1" };
    if (cmd === "mesh_list_peers") return { paired: [] };
    if (cmd === "activity_list") return [];
    if (cmd === "get_serve_status") return null;
    if (cmd === "get_network_info") return null;
    if (cmd === "get_config") return {};
    return null;
  }),
}));

vi.mock("sigma", () => {
  class MockSigma {
    private camera = {
      x: 0.5,
      y: 0.5,
      ratio: 1,
      angle: 0,
      getState: () => ({ ...bridgeState.sigmaCamera }),
      setState: (next: { x: number; y: number; ratio: number; angle: number }) => {
        bridgeState.restoredCamera = { ...next };
        bridgeState.sigmaCamera = { ...next };
      },
      on: vi.fn(),
      off: vi.fn(),
      animate: vi.fn(),
      zoomIn: vi.fn(),
      zoomOut: vi.fn(),
    };
    constructor() {
      bridgeState.sigmaInstances += 1;
    }
    getCamera() { return this.camera; }
    getDimensions() { return { width: 800, height: 600 }; }
    getStagePadding() { return 20; }
    getCustomBBox() { return null; }
    setCustomBBox() {}
    getBBox() { return { x: [0, 1], y: [0, 1] }; }
    viewportToGraph(p: { x: number; y: number }) { return p; }
    graphToViewport(p: { x: number; y: number }) { return p; }
    viewportToFramedGraph(p: { x: number; y: number }) { return p; }
    framedGraphToViewport(p: { x: number; y: number }) { return p; }
    getNodeDisplayData() { return null; }
    scaleSize(n: number) { return n; }
    refresh() {}
    on() {}
    off() {}
    kill() {
      bridgeState.sigmaKills += 1;
      bridgeState.sigmaInstances -= 1;
    }
  }
  return { default: MockSigma };
});

vi.mock("sigma/rendering", () => ({
  pathCurved: () => ({}),
}));

const api: ApiConfig = {
  enabled: true,
  host: "127.0.0.1",
  port: 7686,
  token: "tok",
  cors: false,
  mesh_tailnet_host: null,
  cors_allow_origins: [],
  preview_secret_paths: [],
};

function emitBridge(event: string, payload: unknown): void {
  for (const handler of bridgeState.listeners.get(event) ?? []) {
    handler({ payload });
  }
}

function listenerCount(event: string): number {
  return bridgeState.listeners.get(event)?.size ?? 0;
}

function mount(element: ReactElement): { host: HTMLDivElement; rerender: (next: ReactElement) => void; unmount: () => void } {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root: Root = createRoot(host);
  act(() => { root.render(element); });
  return {
    host,
    rerender: (next) => { act(() => { root.render(next); }); },
    unmount: () => {
      act(() => { root.unmount(); });
      host.remove();
    },
  };
}

describe("hidden panels stop subscriptions, timers, frames, and WebGL work", () => {
  const originalFetch = globalThis.fetch;
  const originalRaf = globalThis.requestAnimationFrame;
  const originalCancelRaf = globalThis.cancelAnimationFrame;
  const originalIO = globalThis.IntersectionObserver;

  beforeEach(() => {
    bridgeState.listeners.clear();
    bridgeState.invokeCalls.length = 0;
    bridgeState.sigmaInstances = 0;
    bridgeState.sigmaKills = 0;
    bridgeState.sigmaCamera = { x: 0.5, y: 0.5, ratio: 1, angle: 0 };
    bridgeState.restoredCamera = null;
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
    globalThis.requestAnimationFrame = originalRaf;
    globalThis.cancelAnimationFrame = originalCancelRaf;
    globalThis.IntersectionObserver = originalIO;
    document.body.innerHTML = "";
  });

  it("silences MemoryPanel pulses, graph/worker subscriptions, timers, and Sigma WebGL while hidden and restores camera state", async () => {
    vi.useFakeTimers();
    let fetchCalls = 0;
    globalThis.fetch = vi.fn(async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ nodes: [], edges: [], stats: { node_count: 0, edge_count: 0 }, events: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    let rafCalls = 0;
    globalThis.requestAnimationFrame = vi.fn(() => {
      rafCalls += 1;
      return rafCalls;
    });
    globalThis.cancelAnimationFrame = vi.fn();

    const { useActivityPulses } = await import("../MemoryPanel/useActivityPulses");
    const { useGraphWorkers } = await import("../MemoryPanel/useGraphWorkers");
    const { useGraphData } = await import("../MemoryPanel/useGraphData");
    const { useSnapshotGraph } = await import("../MemoryPanel/useSnapshotGraph");
    const { MemorySnapshotCanvas } = await import("../MemoryPanel/MemorySnapshotCanvas");

    function MemoryHooksProbe({ enabled }: { enabled: boolean }) {
      useActivityPulses(api, enabled);
      useGraphWorkers(api, enabled);
      useGraphData(api, enabled);
      useSnapshotGraph(api, enabled);
      return null;
    }

    const hooks = mount(<MemoryHooksProbe enabled={true} />);
    await act(async () => { await Promise.resolve(); });
    expect(listenerCount("mem-activity")).toBe(3);
    expect(listenerCount("graph-worker-spawned")).toBe(1);

    hooks.rerender(<MemoryHooksProbe enabled={false} />);
    await act(async () => { await Promise.resolve(); });

    expect(listenerCount("mem-activity")).toBe(0);
    expect(listenerCount("graph-worker-spawned")).toBe(0);

    const fetchesBeforeHidden = fetchCalls;
    const rafsBeforeHidden = rafCalls;
    await act(async () => {
      for (let i = 0; i < 15; i += 1) {
        emitBridge("mem-activity", { op: "write", mem_ids: [`m-${i}`], ts_ms: Date.now(), source: { kind: "agent" } });
      }
      vi.advanceTimersByTime(30_000);
      await Promise.resolve();
    });

    expect(fetchCalls - fetchesBeforeHidden).toBe(0);
    expect(rafCalls - rafsBeforeHidden).toBe(0);

    const index = {
      layoutVersion: 1,
      seq: 1,
      byId: new Map(),
      clusters: [],
      clusterEdges: [],
      computedAt: "",
    };
    const canvas = mount(
      <MemorySnapshotCanvas
        api={api}
        index={index}
        pulses={new Map()}
        registerFit={() => {}}
        registerRecenter={() => {}}
        visible={true}
      />,
    );
    expect(bridgeState.sigmaInstances).toBe(1);
    bridgeState.sigmaCamera = { x: 0.25, y: 0.75, ratio: 0.35, angle: 0.1 };

    canvas.rerender(
      <MemorySnapshotCanvas
        api={api}
        index={index}
        pulses={new Map()}
        registerFit={() => {}}
        registerRecenter={() => {}}
        visible={false}
      />,
    );
    expect(bridgeState.sigmaInstances).toBe(0);
    expect(bridgeState.sigmaKills).toBe(1);

    canvas.rerender(
      <MemorySnapshotCanvas
        api={api}
        index={index}
        pulses={new Map()}
        registerFit={() => {}}
        registerRecenter={() => {}}
        visible={true}
      />,
    );
    expect(bridgeState.sigmaInstances).toBe(1);
    expect(bridgeState.restoredCamera).toEqual({ x: 0.25, y: 0.75, ratio: 0.35, angle: 0.1 });

    canvas.unmount();
    hooks.unmount();
  });

  it("stops MeshPanel listeners, focus refreshes, and ActivityTab 5s polling while hidden", async () => {
    vi.useFakeTimers();
    let activityListCalls = 0;
    const countActivityInvokes = () => bridgeState.invokeCalls.filter((call) => call.cmd === "activity_list").length;
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ events: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;

    const { MeshPanel } = await import("../MeshPanel/MeshPanel");
    const onClose = vi.fn();
    const config = { api, mesh: { enabled: false } } as unknown as AppConfig;
    const tabRequest = { tab: "activity" as const, seq: 1 };

    const view = mount(
      <MultiplexerActionsContext.Provider value={{} as never}>
        <MeshPanel
          api={api}
          config={config}
          onConfigUpdate={async () => {}}
          onClose={onClose}
          tabRequest={tabRequest}
          visible={true}
        />
      </MultiplexerActionsContext.Provider>,
    );
    await act(async () => { await Promise.resolve(); });
    expect(listenerCount("mesh-state-changed")).toBeGreaterThan(0);

    view.rerender(
      <MultiplexerActionsContext.Provider value={{} as never}>
        <MeshPanel
          api={api}
          config={config}
          onConfigUpdate={async () => {}}
          onClose={onClose}
          tabRequest={tabRequest}
          visible={false}
        />
      </MultiplexerActionsContext.Provider>,
    );
    await act(async () => { await Promise.resolve(); });

    expect(listenerCount("mesh-state-changed")).toBe(0);
    expect(listenerCount("service-health-changed")).toBe(0);
    expect(listenerCount("service-pushed")).toBe(0);

    const invokesBefore = bridgeState.invokeCalls.length;
    activityListCalls = countActivityInvokes();
    expect(activityListCalls).toBeGreaterThan(0);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      vi.advanceTimersByTime(20_000);
      await Promise.resolve();
    });

    expect(bridgeState.invokeCalls.length - invokesBefore).toBe(0);
    expect(countActivityInvokes() - activityListCalls).toBe(0);
    expect(onClose).not.toHaveBeenCalled();

    view.rerender(
      <MultiplexerActionsContext.Provider value={{} as never}>
        <MeshPanel
          api={api}
          config={config}
          onConfigUpdate={async () => {}}
          onClose={onClose}
          tabRequest={tabRequest}
          visible={true}
        />
      </MultiplexerActionsContext.Provider>,
    );
    expect(view.host.querySelector('[data-testid="mesh-tab-activity"]')?.getAttribute("aria-selected")).toBe("true");
    view.unmount();
  });

  it("stops NeighborsView mux re-renders and reload/pause subscriptions while hidden", async () => {
    let state = {
      workspaces: [],
      tabs: { t1: { id: "t1", title: "One" } },
      teams: [],
      active_workspace_id: null,
      activeTabIds: {},
      focused_tab_id: null,
      notifications: [],
      notificationsLoaded: true,
      toasts: [],
      tabStatuses: {},
      generation: 1,
      pendingCloses: [],
      recently_closed: [],
      closed_structures: [],
      storageUnavailable: false,
      muxResyncRequired: false,
    } as unknown as ExtendedState;

    const store = createMuxStateStore(() => state);
    let pauseListeners = 0;
    const conciergeClient = {
      onPausedChanged: vi.fn(async () => {
        pauseListeners += 1;
        return () => { pauseListeners -= 1; };
      }),
      setPaused: vi.fn(async () => false),
    };
    let reloadListeners = 0;
    const client = {
      list: vi.fn(async () => ({ access: "paid", friends: [], incoming: [], outgoing: [], can_invite: true })),
      apply: vi.fn(async () => ({})),
      subscribeReloads: vi.fn(() => {
        reloadListeners += 1;
        return () => { reloadListeners -= 1; };
      }),
    };

    let renders = 0;
    const { NeighborsView } = await import("../Neighbors/NeighborsView");
    function Probe({ visible }: { visible: boolean }) {
      renders += 1;
      return (
        <NeighborsView
          config={{}}
          client={client as never}
          conciergeClient={conciergeClient as never}
          visible={visible}
        />
      );
    }

    const view = mount(
      <MuxStateStoreContext.Provider value={store}>
        <Probe visible={true} />
      </MuxStateStoreContext.Provider>,
    );
    await act(async () => { await Promise.resolve(); });
    expect(pauseListeners).toBe(1);

    view.rerender(
      <MuxStateStoreContext.Provider value={store}>
        <Probe visible={false} />
      </MuxStateStoreContext.Provider>,
    );
    await act(async () => { await Promise.resolve(); });
    expect(pauseListeners).toBe(0);
    expect(reloadListeners).toBe(0);

    const rendersBefore = renders;
    await act(async () => {
      for (let i = 0; i < 20; i += 1) {
        state = { ...state, tabs: { ...state.tabs, t1: { id: "t1", title: `One ${i}` } as never } };
        store.notify();
      }
    });
    expect(renders - rendersBefore).toBe(0);
    view.unmount();
  });

  it("disconnects ExtensionsView IntersectionObserver while hidden and keeps search filter on return", async () => {
    let activeObservers = 0;
    class CountingIO {
      observe() { activeObservers += 1; }
      disconnect() { activeObservers = Math.max(0, activeObservers - 1); }
      unobserve() {}
      takeRecords() { return []; }
      root = null;
      rootMargin = "";
      thresholds = [];
    }
    globalThis.IntersectionObserver = CountingIO as unknown as typeof IntersectionObserver;

    const { ExtensionsView } = await import("../Extensions/ExtensionsView");
    const view = mount(
      <ExtensionsView
        visible={true}
        pluginActivities={new Map()}
        pluginActivityDisplayMap={new Map()}
      />,
    );
    expect(activeObservers).toBe(1);

    const search = view.host.querySelector('input[type="search"]') as HTMLInputElement;
    expect(search).not.toBeNull();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(search, "codex");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(search.value).toBe("codex");

    view.rerender(
      <ExtensionsView
        visible={false}
        pluginActivities={new Map()}
        pluginActivityDisplayMap={new Map()}
      />,
    );
    expect(activeObservers).toBe(0);

    view.rerender(
      <ExtensionsView
        visible={true}
        pluginActivities={new Map()}
        pluginActivityDisplayMap={new Map()}
      />,
    );
    expect(activeObservers).toBe(1);
    expect((view.host.querySelector('input[type="search"]') as HTMLInputElement).value).toBe("codex");
    view.unmount();
  });
});
