import { verifyRemoteChatOpenSelection } from "./remoteChatOpenSelection.testdata";
// Run: npx tsx src/store/multiplexer/index.test.tsx
// codeterm#336 part B: mux_get_state call counts against an injected fake, gated on observed signals only.

import type { RemotePeerTabs } from "../../lib/remoteTabPortal";
import type { PeerEvent } from "../../lib/peerEventRail";
import { RELAY_PROTOCOL_VERSION, type MeshPeersResponse, type MultiplexerState, type Tab } from "../../lib/types";

process.env.VITE_CODETERM_TEST = "1";

class FakeStorage {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  clear(): void {
    this.map.clear();
  }
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as { __BUILD_HASH__?: string }).__BUILD_HASH__ = "mux-renewal-test";
(globalThis as unknown as { localStorage: FakeStorage }).localStorage = new FakeStorage();
(globalThis as unknown as { sessionStorage: FakeStorage }).sessionStorage = new FakeStorage();

type TestFn = () => void | Promise<void>;
const tests: Array<[string, TestFn]> = [];
function test(name: string, fn: TestFn) {
  tests.push([name, fn]);
}
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function setupHappyDom() {
  const React = await import("react");
  const { act } = React;
  const { createRoot } = await import("react-dom/client");
  const { Window } = await import("happy-dom");

  const window = new Window({ url: "http://localhost:7686/" });
  for (const key of [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "HTMLButtonElement",
    "SVGElement",
    "Element",
    "Node",
    "Event",
    "CustomEvent",
  ] as const) {
    Object.defineProperty(globalThis, key, {
      value: (window as unknown as Record<string, unknown>)[key],
      configurable: true,
    });
  }

  Object.defineProperty(globalThis, "requestAnimationFrame", {
    configurable: true,
    value: (callback: FrameRequestCallback) => { callback(0); return 0; },
  });

  return { act, createRoot, React, window };
}

type ActFn = Awaited<ReturnType<typeof setupHappyDom>>["act"];

/** Repeatedly flushes the microtask queue until `condition()` holds, failing
 * deterministically past a bounded safety deadline instead of hanging. */
async function waitUntil(condition: () => boolean, act: ActFn, maxTurns = 500): Promise<void> {
  for (let i = 0; i < maxTurns; i++) {
    if (condition()) return;
    await act(async () => {
      await Promise.resolve();
    });
  }
  throw new Error(`waitUntil: condition not met within ${maxTurns} microtask turns`);
}

function sampleState(wsId: string) {
  return {
    workspaces: [{ id: wsId, name: "Renewal", tabs: [], active_tab_id: null, cwd: null }],
    tabs: {},
    teams: [],
    active_workspace_id: wsId,
    focused_tab_id: null,
    notifications: [],
    tabStatuses: {},
    toasts: [],
    activeTabIds: {},
    generation: 1,
    pendingCloses: [],
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

const onlinePeer: MeshPeersResponse["paired"][number] = {
  instance_id: "peer",
  instance_name: "Peer",
  addresses: [],
  api_port: 7685,
  public_key: "",
  paired_at: "2026-01-01T00:00:00Z",
  last_seen: null,
  online: true,
  is_primary: false,
  access_level: "full",
  web_ui: null,
  relay_protocol_version: 1,
  last_active_ms: null,
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((r, fail) => {
    resolve = r;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** `mux_get_state` responses stay pending until explicitly resolved; calls
 * are counted synchronously at invocation, before any settling. */
async function mountProvider(options: {
  refuseInitialMux?: boolean;
  refuseInitialOrdinary?: boolean;
  storageUnavailableInitialMux?: boolean;
  pairedPeerCount?: number;
  roster?: () => MeshPeersResponse["paired"] | Promise<MeshPeersResponse["paired"]>;
  installations?: () => MeshPeersResponse["installations"];
  pairedCacheAccount?: string | null;
  peerMux?: (peerId: string, signal?: AbortSignal) => Promise<MultiplexerState>;
  peerTabs?: (peerId: string) => RemotePeerTabs | Promise<RemotePeerTabs>;
  selectedLeaf?: boolean;
  ordinaryTabs?: () => Tab[];
} = {}) {
  (globalThis as unknown as { localStorage: FakeStorage }).localStorage.clear();
  (globalThis as unknown as { sessionStorage: FakeStorage }).sessionStorage.clear();

  const { act, createRoot, React, window } = await setupHappyDom();
  const { __setInvokeForTest, __setListenForTest } = await import("../../lib/bridge");
  const { peerEventRail } = await import("../../lib/peerEventRail");
  const { MultiplexerProvider, STORAGE_UNAVAILABLE_MESSAGE, useMuxState, useMultiplexer, usePairedWorkspaceInventory } = await import("./index");
  const originalSubscribe = peerEventRail.subscribe;
  const originalResume = peerEventRail.resume;
  const peerListeners = new Map<string, (event: PeerEvent) => void>();
  const resumedPeers: Array<{ peerId: string; wake?: boolean }> = [];
  peerEventRail.subscribe = (peerId, _link, receive) => {
    peerListeners.set(peerId, receive);
    return () => { peerListeners.delete(peerId); };
  };
  peerEventRail.resume = (peerId, resumeOptions) => {
    resumedPeers.push({ peerId, wake: resumeOptions?.wake });
    return Boolean(resumeOptions?.wake);
  };

  let actions!: ReturnType<typeof useMultiplexer>;
  const pairCalls: Record<string, unknown>[] = [];
  let latestState!: ReturnType<typeof useMuxState>;
  let inventory!: ReturnType<typeof usePairedWorkspaceInventory>;
  const focusCalls: string[] = [];
  function StorageStatusProbe() {
    actions = useMultiplexer();
    const state = useMuxState();
    latestState = state;
    inventory = usePairedWorkspaceInventory();
    return React.createElement(
      "div",
      { "data-testid": "storage-unavailable-probe" },
      state.storageUnavailable ? STORAGE_UNAVAILABLE_MESSAGE : "",
    );
  }

  let muxGetStateCalls = 0;
  let ordinaryTabsCalls = 0;
  let refusedInitialMux = false;
  let refusedInitialOrdinary = false;
  const pendingMuxGetState: Array<Deferred<unknown>> = [];
  const eventListeners = new Map<string, Set<(event: { payload: unknown }) => void>>();
  __setInvokeForTest(async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    if (cmd === "mux_create_orchestration_pair") {
      pairCalls.push(args ?? {});
      if (args?.callerTabId) throw new Error("leaf caller refused");
      return { orchestrator_tab_id: "new-lead", planner_tab_id: "new-planner" } as T;
    }
    if (cmd === "mesh_list_peers" && (options.roster || options.pairedPeerCount !== undefined)) {
      const paired = options.roster
        ? await options.roster()
        : Array.from({ length: options.pairedPeerCount ?? 0 }, () => onlinePeer);
      const response: MeshPeersResponse = {
        paired,
        installations: options.installations?.(),
        local_instance_name: "Local",
      };
      return response as T;
    }
    if (cmd === "mesh_peer_mux_state" && options.peerMux) return await options.peerMux(String(args?.peerId), args?.signal as AbortSignal | undefined) as T;
    if (cmd === "mux_set_focused_tab") focusCalls.push(String(args?.tabId));
    if (cmd === "mesh_peer_tabs_list") {
      const peerId = args?.peerId;
      if (typeof peerId !== "string" || (!options.roster && peerId !== onlinePeer.instance_id)) throw new Error(`Unexpected peer tab read: ${peerId}`);
      const response: RemotePeerTabs = options.peerTabs ? await options.peerTabs(peerId) : {
        peer_id: peerId, peer_name: onlinePeer.instance_name,
        tabs: options.roster ? [peerMain(peerId)] : [],
      };
      return response as T;
    }
    if (cmd === "mux_get_state") {
      muxGetStateCalls++;
      if (options.refuseInitialMux && !refusedInitialMux) {
        refusedInitialMux = true;
        return Promise.reject(new Error("state snapshot unavailable while tab state is initializing or changing"));
      }
      if (options.storageUnavailableInitialMux && !refusedInitialMux) {
        refusedInitialMux = true;
        return Promise.reject(new Error(STORAGE_UNAVAILABLE_MESSAGE));
      }
      const d = deferred<unknown>();
      pendingMuxGetState.push(d);
      return d.promise as Promise<T>;
    }
    if (cmd === "list_notifications") return [] as unknown as T;
    if (cmd === "ordinary_tabs_list") {
      ordinaryTabsCalls++;
      if (options.refuseInitialOrdinary && !refusedInitialOrdinary) {
        refusedInitialOrdinary = true;
        return Promise.reject(new Error("tab summary unavailable while tab state is initializing or changing"));
      }
      return (options.ordinaryTabs?.() ?? []) as unknown as T;
    }
    return undefined as unknown as T;
  });
  __setListenForTest(async <T,>(event: string, handler: (event: { payload: T }) => void) => {
    const listeners = eventListeners.get(event) ?? new Set();
    listeners.add(handler as (event: { payload: unknown }) => void);
    eventListeners.set(event, listeners);
    return () => listeners.delete(handler as (event: { payload: unknown }) => void);
  });

  // Structural spy over the owned scheduler seam: counts real
  // window.setInterval registrations without faking their behavior.
  let intervalCalls = 0;
  const realSetInterval = window.setInterval.bind(window);
  Object.defineProperty(window, "setInterval", {
    configurable: true,
    value: (...args: Parameters<typeof realSetInterval>) => {
      intervalCalls++;
      return realSetInterval(...args);
    },
  });

  const host = window.document.createElement("div");
  window.document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  let activeCacheAccount = options.pairedCacheAccount;
  const renderWithAccount = (account: string | null | undefined) => {
    activeCacheAccount = account;
    return act(async () => {
      root.render(React.createElement(MultiplexerProvider, { pairedCacheAccount: activeCacheAccount, children: React.createElement(StorageStatusProbe) }));
    });
  };
  await renderWithAccount(activeCacheAccount);

  const settleMuxGetState = async () => {
    const pending = pendingMuxGetState.splice(0, pendingMuxGetState.length);
    if (pending.length === 0) return;
    await act(async () => {
      for (const d of pending) {
        const snapshot = sampleState("ws-renewal");
        if (options.roster) snapshot.workspaces[0] = Object.assign(snapshot.workspaces[0], { protected: true });
        d.resolve(options.selectedLeaf ? { ...snapshot, focused_tab_id: "manager",
          tabs: { manager: { id: "manager", workspace_id: "ws-renewal", role: "Manager", agent_type: "provider", session_binding_nonce: "manager-nonce" } },
          workspaces: [{ ...snapshot.workspaces[0], tabs: ["manager"], active_tab_id: "manager" }],
        } : snapshot);
      }
      await Promise.all(pending.map((d) => d.promise));
    });
  };
  // The listener-bind promise resolving is a real, observable settle point
  // for the mount-time effect chain; the first authoritative read follows it.
  await waitUntil(
    () => Boolean((window as unknown as { __ctEvents?: { reconnects: number } }).__ctEvents?.reconnects),
    act,
  );
  await settleMuxGetState();

  return {
    act,
    window,
    host,
    pairCalls,
    focusCalls,
    get inventory() { return inventory; },
    get focusedTabId() { return latestState.focused_tab_id; },
    get tabStatuses() { return latestState.tabStatuses; },
    get tabs() { return latestState.tabs; },
    get toasts() { return latestState.toasts; },
    peerListeners,
    resumedPeers,
    get actions() { return actions; },
    get muxGetStateCalls() {
      return muxGetStateCalls;
    },
    get ordinaryTabsCalls() {
      return ordinaryTabsCalls;
    },
    get intervalCalls() {
      return intervalCalls;
    },
    get tabIds() {
      return Object.keys(latestState.tabs);
    },
    settleMuxGetState,
    rejectMuxGetState(error: unknown) {
      for (const pending of pendingMuxGetState.splice(0)) pending.reject(error);
    },
    emit(event: string, payload: unknown = null) {
      for (const handler of eventListeners.get(event) ?? []) handler({ payload });
    },
    setCacheAccount: renderWithAccount,
    unmount: async () => {
      await act(async () => root.unmount());
      __setInvokeForTest(null);
      __setListenForTest(null);
      peerEventRail.subscribe = originalSubscribe;
      peerEventRail.resume = originalResume;
    },
  };
}

test("owner pair creation never inherits a selected Manager or a claimed picker tab", async () => {
  const harness = await mountProvider({ selectedLeaf: true });
  try {
    for (const existingTabId of [undefined, "picker"]) {
      await harness.act(async () => {
        const result = await harness.actions.createOrchestrationPair({
          workspaceId: "ws-renewal", orchestratorAgent: "provider", plannerAgent: "provider", existingTabId,
        });
        assert(result.orchestrator_tab_id === "new-lead", "owner action must receive the created pair");
      });
      const request = harness.pairCalls[harness.pairCalls.length - 1];
      assert(!("callerTabId" in request), "owner action must carry no agent caller");
      assert(!("sessionBindingNonce" in request), "owner action must carry no agent session claim");
      assert((request.params as Record<string, unknown>).existing_tab_id === existingTabId, "picker reuse is preserved");
    }
    assert(harness.pairCalls.length === 2, "each owner action creates exactly one pair");
  } finally {
    await harness.unmount();
  }
});

test("generation-only mux events reuse cached snapshots and fetch changed generations", async () => {
  const harness = await mountProvider({ pairedPeerCount: 0 });
  try {
    const before = harness.muxGetStateCalls;
    await harness.act(async () => harness.emit("mux-state-changed", { generation: 1 }));
    assert(harness.muxGetStateCalls === before, "cached generation must skip mux_get_state");
    await harness.act(async () => harness.emit("mux-state-changed", { generation: 2 }));
    assert(harness.muxGetStateCalls === before + 1, "new generation must fetch mux_get_state");
    await harness.settleMuxGetState();
  } finally {
    await harness.unmount();
  }
});

test("a cancelled rebind waits for the next accepted peer snapshot", async () => {
  const harness = await mountProvider();
  const receipts: Array<{ success: boolean }> = [];
  const onReady = (event: Event) => receipts.push((event as CustomEvent).detail);
  window.addEventListener("codeterm-peer-switch-ready", onReady);
  try {
    await harness.act(async () => {
      window.dispatchEvent(new CustomEvent("codeterm-peer-switch-reset", { detail: { switchId: 18 } }));
      window.dispatchEvent(new CustomEvent("codeterm-peer-switch-rebind", { detail: { switchId: 18 } }));
      harness.rejectMuxGetState(new DOMException("Peer context changed", "AbortError"));
    });
    assert(receipts.length === 0, "cancellation must not announce a failed peer");
    await harness.act(async () => harness.emit("mux-state-changed", sampleState("ready-shell")));
    assert(Number(receipts.length) === 1 && receipts[0].success, "accepted snapshot must settle the rebind");
  } finally {
    window.removeEventListener("codeterm-peer-switch-ready", onReady);
    await harness.unmount();
  }
});

test("a peer snapshot pushed during rebind announces success before the refresh settles", async () => {
  const harness = await mountProvider();
  const receipts: Array<{ switchId: number; success: boolean }> = [];
  const onReady = (event: Event) => receipts.push((event as CustomEvent).detail);
  window.addEventListener("codeterm-peer-switch-ready", onReady);
  try {
    await harness.act(async () => {
      window.dispatchEvent(new CustomEvent("codeterm-peer-switch-reset", { detail: { switchId: 19 } }));
      window.dispatchEvent(new CustomEvent("codeterm-peer-switch-rebind", { detail: { switchId: 19 } }));
      harness.emit("mux-state-changed", sampleState("ready-shell"));
    });
    assert(receipts.length === 1 && receipts[0].switchId === 19 && receipts[0].success,
      "an accepted current-peer snapshot must announce successful readiness");
    await harness.settleMuxGetState();
    assert(receipts.length === 1, "refresh completion must not announce readiness twice");
  } finally {
    window.removeEventListener("codeterm-peer-switch-ready", onReady);
    await harness.unmount();
  }
});

test("Storage unavailable snapshot exposes its preservation status to the UI", async () => {
  const harness = await mountProvider({ storageUnavailableInitialMux: true });
  const { STORAGE_UNAVAILABLE_MESSAGE } = await import("./index");
  await waitUntil(
    () => harness.host.querySelector("[data-testid='storage-unavailable-probe']")?.textContent === STORAGE_UNAVAILABLE_MESSAGE,
    harness.act,
  );
  assert(
    harness.host.querySelector("[data-testid='storage-unavailable-probe']")?.textContent === STORAGE_UNAVAILABLE_MESSAGE,
    "the unavailable read must produce explicit preserved-data status",
  );
  await harness.unmount();
});

test("healthy stream: no renewal interval, no growth from non-resync events", async () => {
  const harness = await mountProvider();
  const baseline = harness.muxGetStateCalls;
  assert(baseline > 0, "mount should hydrate at least once");
  assert(harness.intervalCalls === 0, `no renewal interval may ever be registered, got ${harness.intervalCalls}`);

  // Arbitrary non-resync events must not touch mux_get_state.
  await harness.act(async () => {
    window.dispatchEvent(new Event("codeterm-tab-resize"));
    window.dispatchEvent(new CustomEvent("codeterm:open-panel", { detail: { panel: "extensions" } }));
    window.dispatchEvent(new Event("some-unrelated-event"));
  });

  assert(
    harness.muxGetStateCalls === baseline,
    `expected no growth in mux_get_state calls, baseline=${baseline} after=${harness.muxGetStateCalls}`,
  );
  assert(harness.intervalCalls === 0, "no renewal interval may be registered afterward either");
  await harness.unmount();
});

test("authoritative snapshot refusal waits for mux-state-changed", async () => {
  const harness = await mountProvider({ refuseInitialMux: true });
  assert(harness.muxGetStateCalls === 1, "the initial authoritative read must be attempted once");

  await harness.act(async () => {
    harness.emit("mux-state-changed");
  });
  await waitUntil(() => harness.muxGetStateCalls === 2, harness.act);
  await harness.settleMuxGetState();
  assert((harness.muxGetStateCalls as number) === 2, "one mux event must drive exactly one recovery read");

  await harness.act(async () => {
    await Promise.resolve();
  });
  assert((harness.muxGetStateCalls as number) === 2, "a refusal must not start a timer or caller-side retry");
  await harness.unmount();
});

test("ordinary tab refusal waits for mesh-state-changed", async () => {
  const harness = await mountProvider({ refuseInitialOrdinary: true });
  assert(harness.ordinaryTabsCalls === 1, "the initial ordinary-tab read must be attempted once");

  await harness.act(async () => {
    harness.emit("mesh-state-changed");
  });
  await waitUntil(() => harness.ordinaryTabsCalls === 2, harness.act);
  assert((harness.ordinaryTabsCalls as number) === 2, "one mesh event must drive exactly one recovery read");

  await harness.act(async () => {
    await Promise.resolve();
  });
  assert((harness.ordinaryTabsCalls as number) === 2, "ordinary tabs must not poll after a refusal");
  await harness.unmount();
});

test("local-only mux pushes skip the ordinary tab list", async () => {
  const harness = await mountProvider({ pairedPeerCount: 0 });
  Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, value: () => 1 });
  const baseline = harness.ordinaryTabsCalls;
  for (let generation = 2; generation <= 26; generation++) {
    await harness.act(async () => {
      harness.emit("mux-state-changed", { ...sampleState("ws-renewal"), generation });
    });
  }
  const calls = harness.ordinaryTabsCalls - baseline;
  console.log(`METRIC local-only mux pushes=25 ordinary_tabs_list=${calls}`);
  assert(calls === 0, `local-only pushes must not fetch the ordinary tab list, got ${calls}`);
  await harness.unmount();
});

test("telemetry-only mux pushes skip the ordinary tab list for paired peers", async () => {
  const harness = await mountProvider({ pairedPeerCount: 1 });
  Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, value: () => 1 });
  const baseline = harness.ordinaryTabsCalls;
  for (let generation = 2; generation <= 26; generation++) {
    await harness.act(async () => {
      harness.emit("mux-state-changed", { ...sampleState("ws-renewal"), generation });
    });
  }
  const calls = harness.ordinaryTabsCalls - baseline;
  assert(calls === 0, `telemetry-only pushes must not fetch the ordinary tab list, got ${calls}`);
  await harness.unmount();
});

test("a remote peer tab appears on remote-workers-changed and leaves on mesh-state-changed", async () => {
  const remoteId = "mesh:peer/worker";
  let peerTabs: Tab[] = [];
  const harness = await mountProvider({ pairedPeerCount: 1, ordinaryTabs: () => peerTabs });
  try {
    assert(!harness.tabIds.includes(remoteId), "no remote tab before the peer registers one");

    peerTabs = [{ id: remoteId, title: "Worker", pty_id: null, tab_type: "Terminal", cwd: null,
      workspace_id: "ws-renewal", remote_peer_id: onlinePeer.instance_id, remote_tab_id: "worker", parent_tab_id: "lead" }];
    await harness.act(async () => { harness.emit("remote-workers-changed", { orchestrator_tab_id: "lead", workers: {} }); });
    assert(harness.tabIds.includes(remoteId), "the worker event adds the online peer's tab");

    peerTabs = [];
    await harness.act(async () => { harness.emit("mesh-state-changed"); });
    assert(!harness.tabIds.includes(remoteId), "the mesh event removes the vanished tab while the peer is still online");
  } finally {
    await harness.unmount();
  }
});

function peerMain(peerId: string): Tab {
  return {
    id: "main", tab_type: "Terminal", title: `General on ${peerId}`, cwd: null, pty_id: null,
    role: "Manager", role_profile: "general_agent", protected: true, workspace_id: "peer-general",
  };
}

function peerSnapshot(peerId: string, project: string): MultiplexerState {
  return {
    ...sampleState("peer-general"),
    workspaces: [
      { id: "peer-general", name: "General", protected: true, tabs: ["main"], active_tab_id: "main", cwd: null },
      { id: "same-workspace", name: project, tabs: [], active_tab_id: null, cwd: null },
    ],
    tabs: { main: peerMain(peerId) },
  };
}

test("paired General opens the verified host tab and reuses attachments with colliding host tab ids", async () => {
  const a = { ...onlinePeer, instance_id: "a", instance_name: "Desk", relay_protocol_version: RELAY_PROTOCOL_VERSION };
  const b = { ...a, instance_id: "b" };
  const old = { ...a, instance_id: "old", relay_protocol_version: RELAY_PROTOCOL_VERSION - 1 };
  let roster = [a, b, old];
  const harness = await mountProvider({ roster: () => roster, peerMux: async id => peerSnapshot(id, id) });
  try {
    const ids = () => harness.inventory.generals.flatMap(item => item.sessions.map(tab => tab.viewerId));
    assert(ids().join(",") === "mesh:a/main,mesh:b/main", "the same raw Main resolves once per installation");
    assert(harness.inventory.generals[2].availability === "update-required", "an old peer has a card and no session route");
    await harness.act(async () => {
      harness.actions.attachRemoteTab?.("ws-renewal", { peer_id: "a", peer_name: "Desk", tabs: [] }, peerMain("a"));
    });
    await harness.act(async () => harness.actions.setActiveTab("ws-renewal", "mesh:a/main"));
    assert(harness.tabIds.filter(id => id === "mesh:a/main").length === 1, "opening the General reuses the attachment");
    await harness.act(async () => harness.actions.setActiveTab("ws-renewal", "mesh:b/main"));
    assert(harness.focusCalls.join(",") === "mesh:a/main,mesh:b/main", "selection addresses each exact host tab");
    roster = [a, { ...b, online: false }, old];
    await harness.act(async () => harness.emit("mesh-state-changed"));
    assert(ids().includes("mesh:b/main"), "a confirmed offline session stays in place");
    assert(harness.inventory.generals[1].availability === "offline", "the cached card shows offline");
    roster = [a, old];
    await harness.act(async () => harness.emit("mesh-state-changed"));
    assert(!ids().includes("mesh:b/main"), "unpair removes discovery");
    assert(harness.tabIds.includes("mesh:b/main") && harness.focusedTabId === "mesh:b/main", "the open viewer remains selected");
    await harness.act(async () => harness.actions.setActiveTab("ws-renewal", "mesh:b/main"));
    assert(harness.focusCalls.length === 2, "the retained viewer cannot send selection to the unpaired host");
  } finally {
    await harness.unmount();
  }
});

test("late A and B workspace replies cannot change the current A inventory or the selected viewer", async () => {
  const a = { ...onlinePeer, instance_id: "a", relay_protocol_version: RELAY_PROTOCOL_VERSION };
  const b = { ...a, instance_id: "b" };
  const initialA = deferred<MultiplexerState>();
  const initialB = deferred<MultiplexerState>();
  const finalA = deferred<MultiplexerState>();
  const browseReads = { a: [initialA, finalA], b: [initialB] };
  let browsing = false;
  const harness = await mountProvider({
    roster: () => [a, b],
    peerMux: id => browsing ? browseReads[id as keyof typeof browseReads].shift()!.promise : Promise.resolve(peerSnapshot(id, id)),
  });
  const { setWorkspaceBrowseTarget } = await import("../../lib/workspaceBrowseTarget");
  try {
    await harness.act(async () => harness.actions.setActiveTab("ws-renewal", "mesh:b/main"));
    const selected = harness.focusedTabId;
    assert(selected === "mesh:b/main", "the remote viewer is selected before workspace browsing");
    browsing = true;
    await harness.act(async () => setWorkspaceBrowseTarget({ id: "a", name: "A" }));
    await harness.act(async () => setWorkspaceBrowseTarget({ id: "b", name: "B" }));
    await harness.act(async () => setWorkspaceBrowseTarget({ id: "a", name: "A" }));
    await harness.act(async () => {
      initialA.resolve(peerSnapshot("a", "Stale A workspace"));
      initialB.resolve(peerSnapshot("b", "Stale B workspace"));
    });
    assert(browseReads.a.length === 0 && browseReads.b.length === 0, "the second A read starts after its first read settles");
    await harness.act(async () => finalA.resolve(peerSnapshot("a", "Current A workspace")));
    assert(harness.inventory.browse?.workspaces[0].workspace.name === "Current A workspace", "only the latest target response contributes workspace inventory");
    assert(harness.focusedTabId === selected && harness.tabIds.includes(selected), "browsing kept the same viewer identity and selection");
    assert(harness.inventory.generals.length === 2, "browsing kept both paired Generals");
  } finally {
    await harness.act(async () => setWorkspaceBrowseTarget(null));
    await harness.unmount();
  }
});

test("the peer rail opens without viewers and wakes browse and attached status for another tab", async () => {
  const peer = { ...onlinePeer, instance_id: "status-peer", relay_protocol_version: RELAY_PROTOCOL_VERSION };
  const workingTab: Tab = {
    id: "second", workspace_id: "same-workspace", title: "Second", tab_type: "Terminal",
    pty_id: null, cwd: null, agent_type: "opaque-agent", agent_session_id: "thread", session_binding_nonce: "nonce",
    agent_runtime_state: { state: "loaded", epoch: 1 },
  };
  let present = false;
  let status: "Idle" | "Working" = "Idle";
  const harness = await mountProvider({
    roster: () => [peer],
    peerMux: async id => {
      const snapshot = peerSnapshot(id, "Project");
      snapshot.workspaces[0].tabs = [];
      snapshot.tabs = present ? { second: workingTab } : {};
      snapshot.workspaces[1].tabs = present ? ["second"] : [];
      snapshot.tab_statuses = { second: status };
      return snapshot;
    },
    peerTabs: id => ({ peer_id: id, peer_name: "Peer", tabs: present ? [workingTab] : [], tab_statuses: { second: status } }),
  });
  const { setWorkspaceBrowseTarget } = await import("../../lib/workspaceBrowseTarget");
  try {
    await harness.act(async () => setWorkspaceBrowseTarget({ id: peer.instance_id, name: "Peer" }));
    assert(!harness.inventory.generals[0].sessions.length, "the peer starts without a General viewer");
    const events = harness.peerListeners.get(peer.instance_id);
    assert(events, "the peer rail starts without a remote tab");
    present = true;
    await harness.act(async () => events({ type: "mux-state-changed", data: {} }));
    const discovered = harness.inventory.browse?.workspaces[0].tabs[0];
    assert(discovered?.tab.id === workingTab.id, "topology updates from the peer rail");
    await harness.act(async () => harness.actions.attachRemoteTab?.(
      "ws-renewal", { peer_id: peer.instance_id, peer_name: "Peer", tabs: [] }, workingTab, discovered.status,
    ));
    status = "Working";
    await harness.act(async () => events({ type: "tab-status-changed", data: { tab_id: "second", status } }));
    assert(harness.inventory.browse?.workspaces[0].tabs[0]?.status === "Working", "browse shows the peer tab's status");
    assert(harness.tabStatuses[discovered.viewerId] === "Working", "the attached view uses the same wake");
    const process = { threadId: "thread", processId: "p1", itemId: "cmd", command: "python fixture.py", cwd: "/work", osPid: null };
    workingTab.agent_runtime_state = {
      state: "loaded", epoch: 1,
      backgroundProcesses: { rootThreadId: "thread", bindingNonce: "nonce", epoch: 1, processes: [process] },
    };
    await harness.act(async () => events({ type: "mux-state-changed", data: {} }));
    const projectedProcess = harness.tabs[discovered.viewerId]?.agent_runtime_state?.backgroundProcesses?.processes[0];
    assert(projectedProcess?.processId === "p1", "owner roster reaches the attached viewer through the peer rail");

    workingTab.agent_runtime_state = { state: "loaded", epoch: 1 };
    await harness.act(async () => events({ type: "mux-state-changed", data: {} }));
    assert(!harness.tabs[discovered.viewerId]?.agent_runtime_state?.backgroundProcesses, "the same rail clears the exited process");
  } finally {
    await harness.act(async () => setWorkspaceBrowseTarget(null));
    await harness.unmount();
  }
});

test("mesh off/on transitions peers offline on 503 and reconnects inventory, channels, and chat status when re-enabled", async () => {
  const peer = { ...onlinePeer, instance_id: "toggle-peer", instance_name: "Air", relay_protocol_version: RELAY_PROTOCOL_VERSION };
  let meshEnabled = true;
  let peerOnline = true;
  const { TransportError } = await import("../../lib/transportClient");
  const { readRemoteChatStatus, setRemoteChatFailure } = await import("../../lib/remoteChatStatus");
  const { setWorkspaceBrowseTarget } = await import("../../lib/workspaceBrowseTarget");
  const harness = await mountProvider({
    roster: () => {
      if (!meshEnabled) throw new TransportError(503, "/api/mesh/peers", "Mesh networking is disabled");
      return [{ ...peer, online: peerOnline }];
    },
    peerMux: async id => peerSnapshot(id, "AirProject"),
    peerTabs: id => ({ peer_id: id, peer_name: "Air", tabs: [peerMain(id)] }),
  });
  const viewerId = "mesh:toggle-peer/main";
  try {
    await harness.act(async () => harness.actions.setActiveTab("ws-renewal", viewerId));
    const peerAvailability = () => harness.inventory.generals[0]?.availability;
    assert(peerAvailability() === "online", "peer starts online");

    // Mesh turned OFF: /api/mesh/peers returns 503 Mesh networking is disabled.
    meshEnabled = false;
    peerOnline = false;
    setRemoteChatFailure(viewerId, { status: 503, path: "/api/mesh/relay-to", raw: "Mesh networking is disabled", at: 1 });
    await harness.act(async () => harness.emit("mesh-state-changed"));
    assert(peerAvailability() === "offline", "mesh off projects peer offline instead of stale online");
    assert(readRemoteChatStatus(viewerId, peer.instance_id).peer?.presence === "offline", "remoteChatStatus observes offline");

    // Mesh turned ON and peer switches in machine picker: peer reconnects, failure clears, channels recover.
    meshEnabled = true;
    peerOnline = true;
    await harness.act(async () => setWorkspaceBrowseTarget({ id: peer.instance_id, name: "Air" }));
    await harness.act(async () => harness.emit("mesh-state-changed"));
    assert(peerAvailability() === "online", "mesh on reconnects peer inventory");
    assert(harness.inventory.browse?.availability === "online", "switched machine browse recovers online");
    assert(harness.inventory.browse?.workspaces[0]?.workspace.name === "AirProject", "switched machine workspaces populate");
    assert(readRemoteChatStatus(viewerId, peer.instance_id).failure === undefined, "offline->online clears stale chat failure");
    assert(harness.tabs[viewerId]?.remote_channels?.control === "available", "control channel recovers from reconnecting");
  } finally {
    await harness.act(async () => setWorkspaceBrowseTarget(null));
    await harness.unmount();
  }
});

test("stream loss and Mesh off/on keep last known workspaces and sessions without emptying the list", async () => {
  const peer = { ...onlinePeer, instance_id: "steady-peer", instance_name: "Blackstar", relay_protocol_version: RELAY_PROTOCOL_VERSION };
  let meshEnabled = true;
  let workspaceName = "Alpha";
  const { TransportError } = await import("../../lib/transportClient");
  const { setWorkspaceBrowseTarget } = await import("../../lib/workspaceBrowseTarget");
  const harness = await mountProvider({
    roster: () => {
      if (!meshEnabled) throw new TransportError(503, "/api/mesh/peers", "Mesh networking is disabled");
      return [peer];
    },
    peerMux: async id => peerSnapshot(id, workspaceName),
    peerTabs: id => ({ peer_id: id, peer_name: "Blackstar", tabs: [peerMain(id)] }),
  });
  const generalAvailability = () => harness.inventory.generals[0]?.availability;
  const generalCount = () => harness.inventory.generals[0]?.sessions.length ?? 0;
  const browseAvailability = () => harness.inventory.browse?.availability;
  const browseNames = () => (harness.inventory.browse?.workspaces ?? []).map(w => w.workspace.name).join(",");
  const peerNames = () => (harness.inventory.peerWorkspaces ?? []).map(w => w.workspace.name).join(",");
  try {
    await harness.act(async () => setWorkspaceBrowseTarget({ id: peer.instance_id, name: "Blackstar" }));
    assert(browseNames() === "Alpha", "initial workspace visible");
    assert(generalCount() === 1, "initial General visible");

    // Stream drops with invalidate: last known workspaces and sessions stay visible while reconnecting.
    const rail = harness.peerListeners.get(peer.instance_id)!;
    await harness.act(async () => rail({ type: "invalidate" }));
    assert(generalAvailability() === "reconnecting", "availability shows quiet reconnecting mark");
    assert(generalCount() === 1, "General stays visible during stream loss");
    assert(browseNames() === "Alpha", "browse workspaces stay visible during stream loss");
    assert(peerNames() === "Alpha", "peerWorkspaces stay visible during stream loss");

    // Stream reconciles: fresh data replaces the old seamlessly.
    workspaceName = "AlphaRenamed";
    await harness.act(async () => rail({ type: "reconcile" }));
    assert(generalAvailability() === "online", "peer returns online");
    assert(browseNames() === "AlphaRenamed", "fresh workspace data replaces retained");

    // Mesh switched OFF then ON: offline keeps last known list; on brings it back without an empty screen.
    meshEnabled = false;
    await harness.act(async () => harness.emit("mesh-state-changed"));
    assert(generalAvailability() === "offline", "mesh off shows offline");
    assert(browseAvailability() === "offline", "browse shows offline");
    assert(browseNames() === "AlphaRenamed", "offline browse keeps last known workspaces");
    assert(peerNames() === "AlphaRenamed", "offline peerWorkspaces keep last known workspaces");

    meshEnabled = true;
    await harness.act(async () => harness.emit("mesh-state-changed"));
    assert(generalAvailability() === "online", "mesh on brings peer back online");
    assert(browseNames() === "AlphaRenamed", "workspaces remain present across mesh off/on");
  } finally {
    await harness.act(async () => setWorkspaceBrowseTarget(null));
    await harness.unmount();
  }
});

test("another peer's mesh-state-changed event never marks a healthy peer's channels reconnecting", async () => {
  const healthy = { ...onlinePeer, instance_id: "healthy-a", instance_name: "Blackstar", relay_protocol_version: RELAY_PROTOCOL_VERSION };
  let other = { ...onlinePeer, instance_id: "other-b", instance_name: "Air", relay_protocol_version: RELAY_PROTOCOL_VERSION };
  let roster = [healthy, other];
  const { publishRemoteTransportState } = await import("../../lib/remoteTabTransportState");
  const harness = await mountProvider({
    roster: () => roster,
    peerMux: async id => peerSnapshot(id, id),
    peerTabs: id => ({ peer_id: id, peer_name: id, tabs: [peerMain(id)] }),
  });
  const viewerA = "mesh:healthy-a/main";
  const viewerB = "mesh:other-b/main";
  const chatChannel = (id: string) => harness.tabs[id]?.remote_channels?.chat;
  const controlChannel = (id: string) => harness.tabs[id]?.remote_channels?.control;
  try {
    await harness.act(async () => harness.actions.setActiveTab("ws-renewal", viewerA));
    await harness.act(async () => harness.actions.setActiveTab("ws-renewal", viewerB));
    await harness.act(async () => {
      publishRemoteTransportState(viewerA, "chat", "available");
      publishRemoteTransportState(viewerB, "chat", "available");
    });
    assert(chatChannel(viewerA) === "available", "healthy peer starts with available chat channel");
    assert(chatChannel(viewerB) === "available", "other peer starts with available chat channel");

    // Another peer goes offline and a third peer links: mesh-state-changed fires.
    other = { ...other, online: false };
    const third = { ...onlinePeer, instance_id: "third-c", instance_name: "Mini", relay_protocol_version: RELAY_PROTOCOL_VERSION };
    roster = [healthy, other, third];
    await harness.act(async () => harness.emit("mesh-state-changed"));

    assert(chatChannel(viewerA) === "available", "healthy peer chat channel stays available");
    assert(controlChannel(viewerA) === "available", "healthy peer control channel stays available");
    assert(chatChannel(viewerB) === "reconnecting", "changed peer chat channel marks reconnecting");
  } finally {
    await harness.unmount();
  }
});

test("account change, public key rotation, and signed-out peer never show old workspaces or sessions", async () => {
  let peer = { ...onlinePeer, instance_id: "auth-peer", instance_name: "Blackstar", public_key: "key-1", relay_protocol_version: RELAY_PROTOCOL_VERSION };
  let installations: MeshPeersResponse["installations"] = [
    { installation_id: "inst-1", instance_id: "auth-peer", name: "Blackstar", active: true, signed_out: false, online: true } as never,
  ];
  let holdMux: Deferred<MultiplexerState> | null = null;
  let projectName = "SecretProject";
  const { setWorkspaceBrowseTarget } = await import("../../lib/workspaceBrowseTarget");
  const harness = await mountProvider({
    roster: () => [peer],
    installations: () => installations,
    pairedCacheAccount: "account-1",
    peerMux: id => holdMux ? holdMux.promise : Promise.resolve(peerSnapshot(id, projectName)),
    peerTabs: id => ({ peer_id: id, peer_name: "Blackstar", tabs: [peerMain(id)] }),
  });
  const generalAvailability = () => harness.inventory.generals[0]?.availability;
  const generalCount = () => harness.inventory.generals[0]?.sessions.length ?? 0;
  const browseWorkspaces = () => harness.inventory.browse?.workspaces ?? [];
  const peerWorkspaces = () => harness.inventory.peerWorkspaces ?? [];
  try {
    await harness.act(async () => setWorkspaceBrowseTarget({ id: peer.instance_id, name: "Blackstar" }));
    assert(browseWorkspaces()[0]?.workspace.name === "SecretProject", "initial project visible");
    assert(generalCount() === 1, "initial General visible");

    // Public key rotation: nothing from key-1 may be shown before key-2 responds.
    holdMux = deferred<MultiplexerState>();
    projectName = "KeyTwoProject";
    peer = { ...peer, public_key: "key-2" };
    await harness.act(async () => harness.emit("mesh-state-changed"));
    assert(generalCount() === 0, "key rotation clears old sessions");
    assert(browseWorkspaces().length === 0, "key rotation clears old browse workspaces");
    assert(peerWorkspaces().length === 0, "key rotation clears old peerWorkspaces");

    const nextRead = holdMux;
    holdMux = null;
    await harness.act(async () => nextRead.resolve(peerSnapshot(peer.instance_id, "KeyTwoProject")));
    assert(browseWorkspaces()[0]?.workspace.name === "KeyTwoProject", "new key project loads");

    // Signed-out peer: nothing old may be shown.
    installations = [{ installation_id: "inst-1", instance_id: "auth-peer", name: "Blackstar", active: true, signed_out: true, online: false } as never];
    await harness.act(async () => harness.emit("mesh-state-changed"));
    assert(generalAvailability() === "signed-out", "peer marked signed-out");
    assert(generalCount() === 0, "signed-out peer hides old sessions");
    assert(browseWorkspaces().length === 0, "signed-out peer hides old browse workspaces");
    assert(peerWorkspaces().length === 0, "signed-out peer hides old peerWorkspaces");

    // Restore online, then switch account: nothing from account-1 may be shown under account-2.
    installations = [{ installation_id: "inst-1", instance_id: "auth-peer", name: "Blackstar", active: true, signed_out: false, online: true } as never];
    await harness.act(async () => harness.emit("mesh-state-changed"));
    assert(browseWorkspaces()[0]?.workspace.name === "KeyTwoProject", "project restored under account-1");

    holdMux = deferred<MultiplexerState>();
    await harness.setCacheAccount("account-2");
    assert(generalCount() === 0, "account change hides old sessions");
    assert(browseWorkspaces().length === 0, "account change hides old browse workspaces");
    assert(peerWorkspaces().length === 0, "account change hides old peerWorkspaces");
  } finally {
    await harness.act(async () => setWorkspaceBrowseTarget(null));
    await harness.unmount();
  }
});

test("single inventory miss retries once while reconnecting, two misses mark unreachable, and daemon offline cancels retry", async () => {
  let peer = { ...onlinePeer, instance_id: "retry-peer", instance_name: "ROG", relay_protocol_version: RELAY_PROTOCOL_VERSION };
  const probe = {
    mode: "ok" as "ok" | "fail-once" | "fail-all" | "hang-then-offline",
    workspaceName: "Alpha",
    muxAttempts: 0,
    failedOnce: false,
    lastSignal: undefined as AbortSignal | undefined,
    retryDeferred: null as Deferred<MultiplexerState> | null,
  };
  const { setWorkspaceBrowseTarget } = await import("../../lib/workspaceBrowseTarget");
  const harness = await mountProvider({
    roster: () => [peer],
    peerMux: (id, signal) => {
      probe.muxAttempts += 1;
      probe.lastSignal = signal;
      if (probe.mode === "ok") return Promise.resolve(peerSnapshot(id, probe.workspaceName));
      if (probe.mode === "fail-once") {
        if (!probe.failedOnce) {
          probe.failedOnce = true;
          return Promise.reject(new Error("transient timeout"));
        }
        probe.retryDeferred = deferred<MultiplexerState>();
        return probe.retryDeferred.promise;
      }
      if (probe.mode === "fail-all") return Promise.reject(new Error("peer down"));
      return new Promise<MultiplexerState>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
    peerTabs: id => ({ peer_id: id, peer_name: "ROG", tabs: [peerMain(id)] }),
  });
  const availability = () => harness.inventory.generals[0]?.availability;
  const browseAvailability = () => harness.inventory.browse?.availability;
  const browseNames = () => (harness.inventory.browse?.workspaces ?? []).map(w => w.workspace.name).join(",");
  const attempts = () => probe.muxAttempts;
  const signalAborted = () => probe.lastSignal?.aborted;
  try {
    await harness.act(async () => setWorkspaceBrowseTarget({ id: peer.instance_id, name: "ROG" }));
    assert(availability() === "online" && browseNames() === "Alpha", "peer starts online with Alpha");

    // Single miss: stays reconnecting with last-known list while attempt 2 runs, then recovers online.
    const rail = harness.peerListeners.get(peer.instance_id)!;
    probe.mode = "fail-once";
    probe.failedOnce = false;
    probe.muxAttempts = 0;
    probe.workspaceName = "AlphaRetry";
    await harness.act(async () => rail({ type: "mux-state-changed", data: {} }));
    assert(attempts() === 2, `single miss immediately starts one bounded retry (got ${attempts()})`);
    assert(availability() === "reconnecting", "availability shows reconnecting during retry, never unreachable");
    assert(browseAvailability() === "reconnecting", "browse availability shows reconnecting during retry");
    assert(browseNames() === "Alpha", "last known workspaces remain visible during retry");
    const pendingRetry = probe.retryDeferred;
    assert(pendingRetry !== null, "retry attempt is in flight");
    probe.retryDeferred = null;
    await harness.act(async () => pendingRetry.resolve(peerSnapshot(peer.instance_id, probe.workspaceName)));
    assert(availability() === "online", "retry success returns online");
    assert(browseNames() === "AlphaRetry", "fresh workspaces replace retained after retry");

    // Two consecutive misses: marks unreachable after 2 attempts and keeps last known workspaces.
    probe.mode = "fail-all";
    probe.muxAttempts = 0;
    await harness.act(async () => rail({ type: "mux-state-changed", data: {} }));
    assert(attempts() === 2, `two consecutive misses stop after 2 bounded attempts (got ${attempts()})`);
    assert(availability() === "unreachable", "two consecutive misses mark peer unreachable");
    assert(browseAvailability() === "unreachable", "browse marks peer unreachable after 2 misses");
    assert(browseNames() === "AlphaRetry", "last known workspaces stay visible when unreachable");

    // Daemon says offline while an inventory read is in flight: aborts signal immediately with zero retry.
    probe.mode = "hang-then-offline";
    probe.muxAttempts = 0;
    await harness.act(async () => rail({ type: "mux-state-changed", data: {} }));
    assert(attempts() === 1 && signalAborted() === false, "in-flight read receives live AbortSignal");
    peer = { ...peer, online: false };
    await harness.act(async () => harness.emit("mesh-state-changed"));
    assert(signalAborted() === true, "daemon offline aborts in-flight inventory signal");
    assert(attempts() === 1, "daemon offline cancels without starting a retry");
    assert(availability() === "offline", "daemon offline shows offline");
    assert(browseNames() === "AlphaRetry", "offline keeps last known workspaces");
  } finally {
    await harness.act(async () => setWorkspaceBrowseTarget(null));
    await harness.unmount();
  }
});

test("phone wake via PEER_WAKE_EVENT, EVENT_STREAM_READY, and onResync staggers rails 2 at a time and coalesces roster refreshes", async () => {
  let peers = [
    { ...onlinePeer, instance_id: "wake-a", instance_name: "Alpha", relay_protocol_version: RELAY_PROTOCOL_VERSION },
    { ...onlinePeer, instance_id: "wake-b", instance_name: "Beta", relay_protocol_version: RELAY_PROTOCOL_VERSION },
    { ...onlinePeer, instance_id: "wake-c", instance_name: "Gamma", relay_protocol_version: RELAY_PROTOCOL_VERSION },
  ];
  let workspaceName = "BeforeSleep";
  const counts = { rosterReads: 0 };
  const { EVENT_STREAM_READY } = await import("../../lib/eventStreamReady");
  const { PEER_WAKE_EVENT } = await import("../../lib/peerWakeModel");
  const { fireResync } = await import("../../lib/resync");
  const { setWorkspaceBrowseTarget } = await import("../../lib/workspaceBrowseTarget");
  const harness = await mountProvider({
    roster: () => {
      counts.rosterReads += 1;
      return peers;
    },
    peerMux: async id => peerSnapshot(id, workspaceName),
    peerTabs: id => ({ peer_id: id, peer_name: id, tabs: [peerMain(id)] }),
  });
  const availability = (id: string) => harness.inventory.generals.find(g => g.peerId === id)?.availability;
  const browseNames = () => (harness.inventory.browse?.workspaces ?? []).map(w => w.workspace.name).join(",");
  const rosterReads = () => counts.rosterReads;
  try {
    await harness.act(async () => setWorkspaceBrowseTarget({ id: "wake-c", name: "Gamma" }));
    assert(availability("wake-c") === "online" && browseNames() === "BeforeSleep", "visible peer starts online");

    // Simultaneous wake burst (visibility wake + stream ready + overflow resync):
    // 1. Roster refreshes ONCE for the joined burst.
    // 2. Peer rails resume 2 at a time, visible computer (wake-c) first.
    harness.resumedPeers.length = 0;
    const beforeBurst = rosterReads();
    await harness.act(async () => {
      window.dispatchEvent(new Event(PEER_WAKE_EVENT));
      window.dispatchEvent(new Event(EVENT_STREAM_READY));
      harness.emit("mesh-state-changed");
      fireResync("overflow");
    });
    assert(rosterReads() - beforeBurst === 1, `joined wake burst refreshes roster once (got ${rosterReads() - beforeBurst})`);
    const firstBatch = harness.resumedPeers.filter(entry => entry.wake === true).map(entry => entry.peerId);
    assert(firstBatch.length === 2, `wake opens at most 2 rails at once (got ${firstBatch.join(",")})`);
    assert(firstBatch[0] === "wake-c", `visible peer resumes first (got ${firstBatch[0]})`);

    // Settling wake-c opens the 3rd peer (wake-b) automatically.
    await harness.act(async () => harness.peerListeners.get("wake-c")?.({ type: "reconcile" }));
    const allWoken = harness.resumedPeers.filter(entry => entry.wake === true).map(entry => entry.peerId);
    assert(allWoken.includes("wake-b"), `settling first slot advances queue to wake-b (got ${allWoken.join(",")})`);

    // Separate visibility wake after settle reflects offline and online changes without reload.
    peers = peers.map(item => item.instance_id === "wake-a" ? { ...item, online: false } : item);
    await harness.act(async () => { window.dispatchEvent(new Event(PEER_WAKE_EVENT)); });
    assert(availability("wake-a") === "offline", "PEER_WAKE_EVENT reflects offline peer without reload");

    peers = peers.map(item => ({ ...item, online: true }));
    workspaceName = "AfterWake";
    await harness.act(async () => { window.dispatchEvent(new Event(PEER_WAKE_EVENT)); });
    assert(availability("wake-a") === "online", "PEER_WAKE_EVENT brings returned peer back online without reload");
    assert(browseNames() === "AfterWake", "PEER_WAKE_EVENT refreshes workspaces without reload");
  } finally {
    await harness.act(async () => setWorkspaceBrowseTarget(null));
    await harness.unmount();
  }
});

test("live mesh-state-changed arriving during an in-flight wake refresh triggers one trailing roster read", async () => {
  const peer = { ...onlinePeer, instance_id: "midflight-peer", instance_name: "ROG", relay_protocol_version: RELAY_PROTOCOL_VERSION };
  const state = {
    online: true,
    hold: null as Deferred<MeshPeersResponse["paired"]> | null,
    reads: 0,
  };
  const { PEER_WAKE_EVENT } = await import("../../lib/peerWakeModel");
  const harness = await mountProvider({
    roster: () => {
      state.reads += 1;
      if (state.hold) {
        const pending = state.hold;
        state.hold = null;
        return pending.promise;
      }
      return [{ ...peer, online: state.online }];
    },
    peerMux: async id => peerSnapshot(id, "Project"),
    peerTabs: id => ({ peer_id: id, peer_name: "ROG", tabs: [peerMain(id)] }),
  });
  const availability = () => harness.inventory.generals[0]?.availability;
  const reads = () => state.reads;
  try {
    assert(availability() === "online", "peer starts online");
    const slowWake = deferred<MeshPeersResponse["paired"]>();
    state.hold = slowWake;
    const before = reads();

    // Wake starts slow GET /api/mesh/peers (snapshot S0 has ROG online).
    await harness.act(async () => { window.dispatchEvent(new Event(PEER_WAKE_EVENT)); });
    assert(reads() - before === 1, "wake starts one in-flight roster read");

    // While S0 is still in flight, ROG flips offline and emits live mesh-state-changed twice.
    state.online = false;
    await harness.act(async () => {
      harness.emit("mesh-state-changed");
      harness.emit("mesh-state-changed");
    });
    assert(reads() - before === 1, "mid-flight events wait for active read instead of racing it");

    // S0 arrives with stale online:true; coalesced wake immediately runs exactly one trailing read for S1.
    await harness.act(async () => slowWake.resolve([{ ...peer, online: true }]));
    assert(reads() - before === 2, `mid-flight live events coalesce into one trailing read (got ${reads() - before})`);
    assert(availability() === "offline", "trailing read reflects ROG offline instead of staying stuck online");
  } finally {
    await harness.unmount();
  }
});

test("async roster offline keeps reconnecting across refresh, and in-flight channel updates merge with recovered control", async () => {
  let online = true;
  const peer = { ...onlinePeer, instance_id: "race-peer", instance_name: "Air", relay_protocol_version: RELAY_PROTOCOL_VERSION };
  const holdTabs = { pending: null as Deferred<RemotePeerTabs> | null };
  const { publishRemoteTransportState } = await import("../../lib/remoteTabTransportState");
  const harness = await mountProvider({
    roster: async () => [{ ...peer, online }],
    peerMux: async id => peerSnapshot(id, "Project"),
    peerTabs: id => holdTabs.pending ? holdTabs.pending.promise : { peer_id: id, peer_name: "Air", tabs: [peerMain(id)] },
  });
  const viewer = "mesh:race-peer/main";
  const channels = () => harness.tabs[viewer]?.remote_channels;
  try {
    await harness.act(async () => harness.actions.setActiveTab("ws-renewal", viewer));
    await harness.act(async () => publishRemoteTransportState(viewer, "chat", "available"));
    assert(channels()?.chat === "available", "starts available");
    online = false;
    await harness.act(async () => harness.emit("mesh-state-changed"));
    assert(channels()?.chat === "reconnecting" && channels()?.control === "reconnecting", "offline reconnecting survives immediate async refresh");
    const pending = deferred<RemotePeerTabs>();
    holdTabs.pending = pending;
    online = true;
    await harness.act(async () => harness.emit("mesh-state-changed"));
    await harness.act(async () => {
      publishRemoteTransportState(viewer, "chat", "unavailable");
      publishRemoteTransportState(viewer, "output", "available");
    });
    holdTabs.pending = null;
    await harness.act(async () => pending.resolve({ peer_id: peer.instance_id, peer_name: "Air", tabs: [peerMain(peer.instance_id)] }));
    assert(channels()?.control === "available", "recovered control stays available");
    assert(channels()?.chat === "unavailable", "channel that died in flight stays unavailable");
    assert(channels()?.output === "available", "channel that came back in flight stays available");
  } finally {
    await harness.unmount();
  }
});

test("notification activation opens the exact discovered General without a gateway lookup", async () => {
  const a = { ...onlinePeer, instance_id: "activation-a", relay_protocol_version: RELAY_PROTOCOL_VERSION };
  const b = { ...a, instance_id: "activation-b" };
  const viewerA = "mesh:activation-a/main";
  const viewerB = "mesh:activation-b/main";
  const harness = await mountProvider({ roster: () => [a, b], peerMux: async id => peerSnapshot(id, id) });
  try {
    const localReads = harness.muxGetStateCalls;
    await harness.act(async () => harness.actions.selectTabByTab("ws-renewal", viewerB));
    assert(harness.focusedTabId === viewerB && !harness.tabIds.includes(viewerA), "the selected notification opens B's exact viewer");
    await harness.act(async () => harness.actions.selectTabByTab("foreign-workspace", viewerB));
    await harness.act(async () => harness.actions.selectTabByTab("ws-renewal", "mesh:unpaired/main"));
    assert(harness.focusCalls.join(",") === `${viewerB},${viewerB}`, "an unknown installation does not receive a selection");
    assert(harness.muxGetStateCalls === localReads, "a composite viewer never looks up a raw tab on the gateway");
  } finally {
    await harness.unmount();
  }
});

async function resyncCase(name: string, fire: () => Promise<void> | void) {
  test(`resync: ${name} triggers exactly one mux_get_state call`, async () => {
    const harness = await mountProvider();
    const baseline = harness.muxGetStateCalls;

    await harness.act(async () => {
      await fire();
    });
    await waitUntil(() => harness.muxGetStateCalls >= baseline + 1, harness.act);
    await harness.settleMuxGetState();

    const delta = harness.muxGetStateCalls - baseline;
    assert(delta === 1, `expected exactly one resync call for "${name}", got ${delta}`);
    await harness.unmount();
  });
}

// Case 1 — stream disconnect: the explicit test seam that forces a rebind,
// standing in for a genuinely torn-down mux-state-changed subscription.
void resyncCase("stream disconnect", () => {
  const stats = (window as unknown as { __ctEvents?: { breakMuxStream?: () => void } }).__ctEvents;
  assert(typeof stats?.breakMuxStream === "function", "breakMuxStream test seam must be installed");
  stats!.breakMuxStream!();
});

// Case 2 — overflow: webEvents.ts always fires this on any overflow frame
// (ring-evicted / lagged), regardless of reason.
void resyncCase("overflow signal", () => {
  window.dispatchEvent(new Event("codeterm-refresh-mux-state"));
});

// Case 3 — boot-namespace change: production always pairs this with the
// overflow refresh event above (webEvents.ts fires both for that reason).
void resyncCase("boot-namespace change", () => {
  window.dispatchEvent(new Event("codeterm-refresh-mux-state"));
  window.dispatchEvent(new CustomEvent("codeterm-web-boot-changed", { detail: { boot: "boot-2" } }));
});

// Case 4 — a whole-daemon context rebind has its own reset lifecycle.
void resyncCase("daemon context rebind", () => {
  const switchId = 7;
  window.dispatchEvent(new CustomEvent("codeterm-peer-switch-reset", { detail: { switchId } }));
  window.dispatchEvent(new CustomEvent("codeterm-peer-switch-rebind", { detail: { switchId } }));
});

test("remote selection explains clicks but keeps background restoration quiet", () => verifyRemoteChatOpenSelection(mountProvider, onlinePeer));
async function main() {
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`  ✓ ${name}`);
    } catch (e) {
      failed++;
      console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  console.log(`\n${tests.length - failed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

void main();
