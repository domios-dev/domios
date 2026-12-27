// Run: npx tsx src/store/multiplexer/writeGate.test.tsx

export {};
import type { ExtendedState } from "./tree";
import { configureDaemonTransport, daemonTransportForPeer } from "../../lib/daemonBootstrap";
import type { FrontendCacheChanges, FrontendCacheCommit, FrontendCacheManifest, FrontendCacheRecord, FrontendCacheSnapshot, FrontendCacheStorage } from "../../lib/frontendCacheRecords";

class FakeCacheStorage implements FrontendCacheStorage {
  private readonly scopes = new Map<string, { manifest: FrontendCacheManifest; records: Map<string, FrontendCacheRecord> }>();
  private readonly commits: Array<{ scope: string; changes: FrontendCacheChanges }> = [];
  private readGate?: { entered: () => void; finished: () => void; wait: Promise<void> };

  committedChanges(scope: string): FrontendCacheChanges[] {
    return this.commits.filter((commit) => commit.scope === scope).map((commit) => structuredClone(commit.changes));
  }

  holdNextRead(): { entered: Promise<void>; finished: Promise<void>; release: () => void } {
    let entered!: () => void;
    let finished!: () => void;
    let release!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    const finishedPromise = new Promise<void>((resolve) => { finished = resolve; });
    const wait = new Promise<void>((resolve) => { release = resolve; });
    this.readGate = { entered, finished, wait };
    return { entered: enteredPromise, finished: finishedPromise, release };
  }

  async read(scope: string): Promise<FrontendCacheSnapshot | null> {
    const gate = this.readGate;
    this.readGate = undefined;
    if (gate) { gate.entered(); await gate.wait; gate.finished(); }
    const value = this.scopes.get(scope);
    return value ? structuredClone({ manifest: value.manifest, records: [...value.records.values()] }) : null;
  }

  async commit(scope: string, expectedRevision: number, manifest: FrontendCacheManifest, changes: FrontendCacheChanges): Promise<FrontendCacheCommit> {
    const current = this.scopes.get(scope);
    if ((current?.manifest.revision ?? 0) !== expectedRevision) return "conflict";
    const records = new Map(current?.records ?? []);
    for (const row of changes.deletes) records.delete(`${row.kind}\u0000${row.id}`);
    for (const row of changes.upserts) records.set(`${row.kind}\u0000${row.id}`, structuredClone(row));
    assert(records.size === manifest.recordCount, "transaction commits a complete cache generation");
    this.scopes.set(scope, { manifest: structuredClone(manifest), records });
    this.commits.push({ scope, changes: structuredClone(changes) });
    return "committed";
  }

  async clear(scope: string, expectedRevision?: number): Promise<boolean> {
    const current = this.scopes.get(scope);
    if (expectedRevision !== undefined && (current?.manifest.revision ?? 0) !== expectedRevision) return false;
    return this.scopes.delete(scope);
  }
}

const cacheStorage = new FakeCacheStorage();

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

function bootstrapWebGlobals() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { __BUILD_HASH__?: string }).__BUILD_HASH__ = "write-gate-test";
  (globalThis as unknown as { window: unknown }).window = {
    location: { protocol: "http:", host: "localhost:7686" },
  };
  (globalThis as unknown as { localStorage: FakeStorage }).localStorage = new FakeStorage();
  (globalThis as unknown as { sessionStorage: FakeStorage }).sessionStorage = new FakeStorage();
  if (typeof (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame !== "function") {
    (globalThis as { requestAnimationFrame: (cb: FrameRequestCallback) => number }).requestAnimationFrame = (
      cb: FrameRequestCallback,
    ) => {
      cb(0);
      return 0;
    };
    (globalThis as { cancelAnimationFrame: (id: number) => void }).cancelAnimationFrame = () => {};
  }
  configureDaemonTransport({ origin: "http://localhost:7686", token: "write-gate-bootstrap" });
}

bootstrapWebGlobals();

type TestFn = () => void | Promise<void>;
const tests: Array<[string, TestFn]> = [];
function test(name: string, fn: TestFn) {
  tests.push([name, fn]);
}
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function sampleCachedState(wsId: string) {
  return {
    workspaces: [{ id: wsId, name: "Cached", tabs: [], active_tab_id: null, cwd: null }],
    tabs: {},
    active_workspace_id: wsId,
    focused_tab_id: null,
    generation: 1,
  };
}

async function seedCache(wsId: string) {
  const { saveStateSnapshot } = await import("../../lib/stateCache");
  await saveStateSnapshot(sampleCachedState(wsId));
}

async function setupHappyDom() {
  const React = await import("react");
  const { act, useLayoutEffect } = React;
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

  return { act, useLayoutEffect, createRoot, React };
}

async function renderProvider(
  onLayout: (setActiveWorkspace: (id: string) => void, state: ExtendedState) => void,
  onState?: (state: ExtendedState) => void,
  listenForTest?: <T>(event: string, handler: (e: { payload: T }) => void) => Promise<() => void>,
) {
  const { act, useLayoutEffect, createRoot, React } = await setupHappyDom();
  const { __setInvokeForTest, __setListenForTest } = await import("../../lib/bridge");
  const { MultiplexerProvider, useMultiplexer, useMuxState } = await import("./index");

  __setListenForTest(listenForTest ?? (async () => () => {}));

  function Probe() {
    const { setActiveWorkspace } = useMultiplexer();
    const state = useMuxState();
    useLayoutEffect(() => {
      onLayout(setActiveWorkspace, state);
    }, [setActiveWorkspace]);
    useLayoutEffect(() => { onState?.(state); }, [state]);
    return null;
  }

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      React.createElement(
        MultiplexerProvider,
        null,
        React.createElement(Probe),
      ),
    );
  });
  return { root, act, __setInvokeForTest, __setListenForTest };
}

test("webBootHasSyncCache is true when sync cache exists", async () => {
  const { setFrontendCacheStorageForTests } = await import("../../lib/frontendCacheRecords");
  setFrontendCacheStorageForTests(cacheStorage);
  configureDaemonTransport({ origin: "http://localhost:7686", token: "write-gate-seed" });
  (globalThis as unknown as { localStorage: FakeStorage }).localStorage.clear();
  await seedCache("ws-a");
  const { loadCachedStateSync } = await import("../../lib/stateCache");
  assert(loadCachedStateSync() !== null, "cache should round-trip in test harness");
  const { webBootHasSyncCache } = await import("./index");
  assert(webBootHasSyncCache() === true, "sync cache should be detected at boot");
});

test("webBootHasSyncCache is false with no cache", async () => {
  const { setFrontendCacheStorageForTests } = await import("../../lib/frontendCacheRecords");
  setFrontendCacheStorageForTests(cacheStorage);
  configureDaemonTransport({ origin: "http://localhost:7686", token: "write-gate-empty" });
  (globalThis as unknown as { localStorage: FakeStorage }).localStorage.clear();
  const { webBootHasSyncCache } = await import("./index");
  assert(webBootHasSyncCache() === false, "empty storage should not lock boot");
});

test("the first cached render selects the restored chat before a daemon read completes", async () => {
  const { setFrontendCacheStorageForTests } = await import("../../lib/frontendCacheRecords");
  setFrontendCacheStorageForTests(cacheStorage);
  configureDaemonTransport({ origin: "http://localhost:7686", token: "write-gate-first-render" });
  const { saveStateSnapshot } = await import("../../lib/stateCache");
  const { __setInvokeForTest } = await import("../../lib/bridge");
  const snapshot = { ...sampleCachedState("restored"), workspaces: [
    { id: "restored", name: "Restored", tabs: ["chat"], active_tab_id: "chat", cwd: null },
  ], tabs: { chat: { id: "chat", title: "Chat", pty_id: null, cwd: null, tab_type: "Terminal" as const } },
    tab_statuses: { chat: "Waiting" as const } };
  saveStateSnapshot(snapshot);
  __setInvokeForTest(async <T,>(cmd: string): Promise<T> => {
    if (cmd === "mux_get_state") return new Promise<T>(() => {});
    return [] as T;
  });
  let firstState: ExtendedState | undefined;
  const { root, act, __setListenForTest } = await renderProvider((_select, state) => { firstState ??= state; });
  assert(firstState?.active_workspace_id === "restored", "first render restores the workspace");
  assert(firstState.activeTabIds.restored === "chat", "first render selects the chat instead of an empty plan view");
  assert(firstState.focused_tab_id === "chat", "first render focuses the restored chat");
  assert(firstState.tabStatuses.chat === "Waiting", "first cached render presents the retained tab status");
  await act(async () => root.unmount());
  __setInvokeForTest(null);
  __setListenForTest(null);
});

test("async cache hydration presents retained status while live state is pending", async () => {
  const { frontendCacheScope, FrontendCacheRepository, setFrontendCacheStorageForTests } = await import("../../lib/frontendCacheRecords");
  setFrontendCacheStorageForTests(cacheStorage);
  configureDaemonTransport({ origin: "http://localhost:7686", token: "write-gate-async-status" });
  const scope = frontendCacheScope("codeterm:state-cache");
  assert(scope, "web cache scope exists");
  const workspace = { id: "cached-status", name: "Cached", tabs: ["cached-tab"], active_tab_id: "cached-tab", cwd: null };
  const tab = { id: "cached-tab", title: "Cached tab", pty_id: null, cwd: null, tab_type: "Terminal" as const };
  await new FrontendCacheRepository(cacheStorage).write(scope, [
    { kind: "workspace", id: workspace.id, value: { position: 0, workspace } },
    { kind: "tab", id: tab.id, value: tab },
    { kind: "tab-status", id: tab.id, value: "Waiting" },
    { kind: "selection", id: "current", value: { active_workspace_id: workspace.id, focused_tab_id: tab.id, activeTabIds: { [workspace.id]: tab.id } } },
  ], {
    schemaVersion: 2,
    buildHash: "write-gate-test",
    generation: 8,
    counts: { workspace: 1, tab: 1, "tab-status": 1, selection: 1 },
  });

  const { __setInvokeForTest } = await import("../../lib/bridge");
  __setInvokeForTest(async <T,>(cmd: string): Promise<T> => {
    if (cmd === "mux_get_state") return new Promise<T>(() => {});
    if (cmd === "list_notifications") return [] as T;
    return [] as T;
  });
  let resolveCachedStatus!: () => void;
  const cachedStatusSeen = new Promise<void>((resolve) => { resolveCachedStatus = resolve; });
  let cachedState: ExtendedState | undefined;
  const { root, act, __setInvokeForTest: clearInvoke, __setListenForTest } = await renderProvider(() => {}, (state) => {
    if (state.tabStatuses["cached-tab"] === "Waiting") {
      cachedState = state;
      resolveCachedStatus();
    }
  });
  try {
    await act(async () => { await cachedStatusSeen; });
    assert(cachedState?.tabStatuses["cached-tab"] === "Waiting", "cache hydration presents retained status before live reconcile");
  } finally {
    await act(async () => root.unmount());
    clearInvoke(null);
    __setListenForTest(null);
  }
});

test("paired General cache restores rows before reconciliation without enabling activation", async () => {
  const { act, createRoot, React } = await setupHappyDom();
  const { setFrontendCacheStorageForTests } = await import("../../lib/frontendCacheRecords");
  const { __setInvokeForTest, __setListenForTest } = await import("../../lib/bridge");
  const { MultiplexerProvider, useMultiplexer, useMuxState, usePairedWorkspaceInventory } = await import("./index");
  const { pairedGeneralCacheScope, readPairedGeneralCache, writePairedGeneralCache } = await import("./pairedGeneralCache");
  const { RELAY_PROTOCOL_VERSION } = await import("../../lib/types");
  const { FIRST_RUN_GA_TAB_MARKER } = await import("../../components/AgentPicker/constants");
  type Tab = import("../../lib/types").Tab;
  type MultiplexerState = import("../../lib/types").MultiplexerState;
  setFrontendCacheStorageForTests(cacheStorage);
  configureDaemonTransport({ origin: "http://localhost:7686", token: "paired-general-test" });
  const account = "cache-owner";
  const scope = pairedGeneralCacheScope(account)!;
  const peerId = "peer-cache";
  const peerTransport = daemonTransportForPeer(peerId);
  const readPeerJson = peerTransport.json;
  const viewerId = `mesh:${peerId}/main`;
  const saved: Tab = { id: "main", title: "Saved General", tab_type: "Terminal", cwd: "/private", pty_id: "private",
    protected: true, role: "Manager", role_profile: "general_agent", agent_session_id: "private-session" };
  await writePairedGeneralCache(scope, new Map([[peerId, {
    publicKey: "authorized-key", sessions: [{ viewerId, tab: saved, status: "Waiting" }],
  }]]));
  const stored = (await readPairedGeneralCache(scope)).get(peerId)?.sessions[0];
  assert(stored?.tab.pty_id === null && !stored.tab.agent_session_id && stored.tab.cwd === null, "disk cache contains only presentation");
  assert((await readPairedGeneralCache(pairedGeneralCacheScope("other-account")!)).size === 0, "another account does not inherit the inventory");

  const mainWorkspace = { id: "local-general", name: "General", protected: true, tabs: [], active_tab_id: null, cwd: null };
  const actualMain = { ...saved, title: "Live General", workspace_id: "peer-general" };
  const firstRunMain = { ...actualMain, id: "not-started", title: "Main", tab_type: "Choice" as const,
    role: undefined, role_profile: undefined, description: FIRST_RUN_GA_TAB_MARKER, protected: true };
  const unprotectedPicker = { ...firstRunMain, id: "unprotected-picker", title: "Picker", protected: false };
  let publishLive!: (state: MultiplexerState) => void;
  const livePeer = new Promise<MultiplexerState>(resolve => { publishLive = resolve; });
  const focusCalls: string[] = [];
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
    if (command === "mesh_list_peers") return { local_instance_name: "Local", paired: [
      { instance_id: peerId, instance_name: "Peer", public_key: "authorized-key", online: true, relay_protocol_version: RELAY_PROTOCOL_VERSION },
    ] } as T;
    if (command === "mesh_peer_mux_state") return await livePeer as T;
    if (command === "mesh_peer_tabs_list") return { peer_id: peerId, peer_name: "Peer", tabs: [actualMain] } as T;
    if (command === "mux_get_state") return { ...sampleCachedState(mainWorkspace.id), workspaces: [mainWorkspace] } as T;
    if (command === "mux_set_focused_tab") focusCalls.push(String(args?.tabId));
    return [] as T;
  });
  __setListenForTest(async () => () => {});
  let firstVisible: ReturnType<typeof usePairedWorkspaceInventory> | undefined;
  let actions!: ReturnType<typeof useMultiplexer>;
  let inventory!: ReturnType<typeof usePairedWorkspaceInventory>;
  let state!: ExtendedState;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  function Probe() {
    actions = useMultiplexer();
    inventory = usePairedWorkspaceInventory();
    state = useMuxState();
    if (inventory.ready) firstVisible ??= inventory;
    return null;
  }
  try {
    peerTransport.json = async <T,>(): Promise<T> => [] as T;
    await act(async () => root.render(React.createElement(MultiplexerProvider, { pairedCacheAccount: account, children: React.createElement(Probe) })));
    const cachedPeer = firstVisible?.generals[0];
    assert(cachedPeer?.cached && cachedPeer.sessions[0]?.viewerId === viewerId, "the first ready inventory includes the cached viewer");
    assert(cachedPeer.sessions[0].status === "Waiting", "cached presentation keeps its previous status");
    await act(async () => actions.setActiveTab(mainWorkspace.id, viewerId));
    assert(!Object.prototype.hasOwnProperty.call(state.tabs, viewerId) && focusCalls.length === 0, "cached presentation grants no viewer activation");

    await act(async () => publishLive({
      ...sampleCachedState("peer-general"),
      workspaces: [{ ...mainWorkspace, id: "peer-general", tabs: ["main", "not-started", "unprotected-picker"], active_tab_id: "main" }],
      tabs: { main: actualMain, "not-started": firstRunMain, "unprotected-picker": unprotectedPicker },
      tab_statuses: { main: "Idle" },
    }));
    const live = inventory.generals[0];
    const firstRunViewerId = `mesh:${peerId}/not-started`;
    assert(
      live?.sessions.length === 2
        && live.sessions[0].viewerId === viewerId
        && live.sessions[1].viewerId === firstRunViewerId,
      "reconciliation preserves the viewer and protected first-run Main while omitting unprotected picker",
    );
    assert(!live.cached && live.sessions[0].status === "Idle", "live status replaces the retained status");
    await act(async () => actions.setActiveTab(mainWorkspace.id, viewerId));
    assert(state.tabs[viewerId]?.id === viewerId && focusCalls.includes(viewerId), "the authoritative inventory enables activation");
  } finally {
    await act(async () => root.unmount());
    peerTransport.json = readPeerJson;
    host.remove();
    __setInvokeForTest(null);
    __setListenForTest(null);
  }
});

test("paired workspace cache shows workspaces before first read and strips private fields", async () => {
  const { act, createRoot, React } = await setupHappyDom();
  const { setFrontendCacheStorageForTests } = await import("../../lib/frontendCacheRecords");
  const { __setInvokeForTest, __setListenForTest } = await import("../../lib/bridge");
  const { setWorkspaceBrowseTarget } = await import("../../lib/workspaceBrowseTarget");
  const { MultiplexerProvider, usePairedWorkspaceInventory } = await import("./index");
  const { pairedGeneralCacheScope, readPairedGeneralCache, writePairedGeneralCache } = await import("./pairedGeneralCache");
  const { RELAY_PROTOCOL_VERSION } = await import("../../lib/types");
  type Tab = import("../../lib/types").Tab;
  type MultiplexerState = import("../../lib/types").MultiplexerState;
  setFrontendCacheStorageForTests(cacheStorage);
  configureDaemonTransport({ origin: "http://localhost:7686", token: "paired-workspace-cache-test" });
  const account = "ws-cache-owner";
  const scope = pairedGeneralCacheScope(account)!;
  const peerId = "peer-ws-cache";
  const peerTransport = daemonTransportForPeer(peerId);
  const readPeerJson = peerTransport.json;
  const mainViewerId = `mesh:${peerId}/main`;
  const workerViewerId = `mesh:${peerId}/worker-1`;
  const savedMain: Tab = {
    id: "main", title: "Saved General", tab_type: "Terminal", cwd: "/private", pty_id: "pty-priv",
    protected: true, role: "Manager", role_profile: "general_agent", agent_session_id: "secret-session",
  };
  const savedWorker: Tab = {
    id: "worker-1", title: "Pulse", tab_type: "Terminal", cwd: "/private/repo", pty_id: "pty-worker",
    workspace_id: "ws-remote", team_id: "team-1", role: "Worker", sort_order: 2, agent_session_id: "secret-worker",
  };
  await writePairedGeneralCache(scope, new Map([[peerId, {
    publicKey: "ws-key-1",
    sessions: [{ viewerId: mainViewerId, tab: savedMain, status: "Idle" }],
    workspaces: [{
      peerId,
      workspace: { id: "ws-remote", name: "Domios", tabs: ["worker-1"], active_tab_id: "worker-1", cwd: "/private/repo", protected: false, sort_order: 1 },
      teams: [{ id: "team-1", name: "Core", lifecycle: "active", created_at: 10, workspace_id: "ws-remote", remote_peer_id: peerId }],
      tabs: [{ viewerId: workerViewerId, tab: savedWorker, status: "Working" }],
      tabIds: [workerViewerId],
      selected: true,
    }],
  }]]));

  const storedPeer = (await readPairedGeneralCache(scope)).get(peerId);
  const storedWs = storedPeer?.workspaces?.[0];
  assert(storedWs?.workspace.name === "Domios" && storedWs.workspace.cwd === null, "workspace cache keeps title and strips cwd");
  assert(storedWs?.teams[0]?.name === "Core", "workspace cache keeps team presentation");
  assert(
    storedWs?.tabs[0]?.tab.title === "Pulse"
      && storedWs.tabs[0].tab.team_id === "team-1"
      && storedWs.tabs[0].tab.cwd === null
      && storedWs.tabs[0].tab.pty_id === null
      && !storedWs.tabs[0].tab.agent_session_id,
    "workspace tab cache keeps presentation and strips private fields",
  );
  assert((await readPairedGeneralCache(pairedGeneralCacheScope("foreign-account")!)).size === 0, "another account sees no cached workspaces");

  const mainWorkspace = { id: "local-general", name: "General", protected: true, tabs: [], active_tab_id: null, cwd: null };
  let publishLive!: (state: MultiplexerState) => void;
  const livePeer = new Promise<MultiplexerState>(resolve => { publishLive = resolve; });
  __setInvokeForTest(async <T,>(command: string): Promise<T> => {
    if (command === "mesh_list_peers") return {
      local_instance_name: "Local",
      paired: [{ instance_id: peerId, instance_name: "Blackstar", public_key: "ws-key-1", online: true, relay_protocol_version: RELAY_PROTOCOL_VERSION }],
    } as T;
    if (command === "mesh_peer_mux_state") return await livePeer as T;
    if (command === "mux_get_state") return { ...sampleCachedState(mainWorkspace.id), workspaces: [mainWorkspace] } as T;
    return [] as T;
  });
  __setListenForTest(async () => () => {});
  let inventory!: ReturnType<typeof usePairedWorkspaceInventory>;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  function Probe() {
    inventory = usePairedWorkspaceInventory();
    return null;
  }
  try {
    peerTransport.json = async <T,>(): Promise<T> => [] as T;
    await act(async () => setWorkspaceBrowseTarget({ id: peerId, name: "Blackstar" }));
    await act(async () => root.render(React.createElement(MultiplexerProvider, { pairedCacheAccount: account, children: React.createElement(Probe) })));
    assert(inventory.peerWorkspaces?.[0]?.workspace.name === "Domios", "cached workspace shows in peerWorkspaces before the first read");
    assert(inventory.browse?.workspaces[0]?.workspace.name === "Domios", "cached workspace shows in browse before the first read");
    assert(inventory.browse?.workspaces[0]?.tabs[0]?.tab.title === "Pulse", "cached workspace tabs show before the first read");

    // Live read arrives with a workspace closed/renamed: fresh data replaces the cached list.
    await act(async () => publishLive({
      ...sampleCachedState("peer-general"),
      workspaces: [
        { ...mainWorkspace, id: "peer-general", tabs: ["main"], active_tab_id: "main" },
        { id: "ws-live", name: "LiveProject", tabs: [], active_tab_id: null, cwd: null },
      ],
      tabs: { main: { ...savedMain, workspace_id: "peer-general" } },
      tab_statuses: { main: "Idle" },
    }));
    assert(inventory.browse?.workspaces.map(w => w.workspace.name).join(",") === "LiveProject", "live read replaces cached workspaces");
    assert((inventory.peerWorkspaces ?? []).map(w => w.workspace.name).join(",") === "LiveProject", "closed cached workspace disappears on live read");
  } finally {
    await act(async () => setWorkspaceBrowseTarget(null));
    await act(async () => root.unmount());
    peerTransport.json = readPeerJson;
    host.remove();
    __setInvokeForTest(null);
    __setListenForTest(null);
  }
});

test("mux status-only updates persist one status row and identical status writes nothing", async () => {
  const { frontendCacheScope, setFrontendCacheStorageForTests } = await import("../../lib/frontendCacheRecords");
  setFrontendCacheStorageForTests(cacheStorage);
  configureDaemonTransport({ origin: "http://localhost:7686", token: "write-gate-status-projection" });
  const scope = frontendCacheScope("codeterm:state-cache");
  assert(scope, "web cache scope exists");

  const handlers = new Map<string, Array<(event: { payload: unknown }) => void>>();
  const { __setInvokeForTest } = await import("../../lib/bridge");
  let resolveMuxListener!: () => void;
  const muxListenerBound = new Promise<void>((resolve) => { resolveMuxListener = resolve; });
  let resolveStatusListener!: () => void;
  const statusListenerBound = new Promise<void>((resolve) => { resolveStatusListener = resolve; });
  const listenForStatusTest = async <T,>(event: string, handler: (e: { payload: T }) => void): Promise<() => void> => {
    const registered = handlers.get(event) ?? [];
    registered.push(handler as (event: { payload: unknown }) => void);
    handlers.set(event, registered);
    if (event === "mux-state-changed") resolveMuxListener();
    if (event === "tab-status-changed") resolveStatusListener();
    return () => {};
  };
  const liveSnapshot = {
    ...sampleCachedState("ws-status"),
    tabs: { "status-tab": { id: "status-tab", title: "Status", pty_id: null, cwd: null, tab_type: "Terminal" as const } },
    workspaces: [{ id: "ws-status", name: "Status", tabs: ["status-tab"], active_tab_id: "status-tab", cwd: null }],
    tab_statuses: {},
  };
  __setInvokeForTest(async <T,>(cmd: string): Promise<T> => {
    if (cmd === "mux_get_state") return new Promise<T>(() => {});
    if (cmd === "list_notifications") return [] as T;
    if (cmd === "ordinary_tabs_list") return [] as T;
    if (cmd === "mesh_list_peers") return { paired: [] } as T;
    return [] as T;
  });

  let renderedState: ExtendedState | undefined;
  const { root, act, __setInvokeForTest: clearInvoke, __setListenForTest: clearListen } = await renderProvider(() => {}, (state) => {
    renderedState = state;
  }, listenForStatusTest);
  try {
    await muxListenerBound;
    await statusListenerBound;
    const muxHandlers = handlers.get("mux-state-changed") ?? [];
    const acceptMuxSnapshot = muxHandlers[muxHandlers.length - 1];
    assert(acceptMuxSnapshot, "authoritative mux listener is bound");
    await act(async () => {
      acceptMuxSnapshot({ payload: liveSnapshot });
    });
    assert(renderedState?.generation === 1, "authoritative mux snapshot is accepted before status-only update");
    const { loadCachedStateAsync } = await import("../../lib/stateCache");
    await loadCachedStateAsync();
    const commitsBeforeStatus = cacheStorage.committedChanges(scope).length;
    const emitStatus = () => {
      for (const handler of handlers.get("tab-status-changed") ?? []) {
        handler({ payload: { tab_id: "status-tab", status: "Working" } });
      }
    };
    assert((handlers.get("tab-status-changed") ?? []).length > 0, "live status listener is bound");
    await act(async () => { emitStatus(); });
    assert(renderedState?.tabStatuses["status-tab"] === "Working", "status-only event updates the live mux projection");
    const afterStatus = await loadCachedStateAsync();
    assert(afterStatus?.tab_statuses?.["status-tab"] === "Working", "accepted status-only event reaches persisted cache state");
    const statusCommits = cacheStorage.committedChanges(scope).slice(commitsBeforeStatus);
    assert(statusCommits.length === 1, "one status update makes one cache transaction");
    assert(statusCommits[0].upserts.length === 1 && statusCommits[0].upserts[0].kind === "tab-status" &&
      statusCommits[0].upserts[0].id === "status-tab", "only the affected status record is upserted");
    assert(statusCommits[0].deletes.length === 0, "status update deletes no records");

    await act(async () => { emitStatus(); });
    await loadCachedStateAsync();
    assert(cacheStorage.committedChanges(scope).length === commitsBeforeStatus + 1,
      "an identical semantic status refresh causes no additional cache transaction");
  } finally {
    await act(async () => root.unmount());
    clearInvoke(null);
    clearListen(null);
  }
});

test("guarded mux writes stay blocked until first reconcile, then open", async () => {
  const { setFrontendCacheStorageForTests } = await import("../../lib/frontendCacheRecords");
  setFrontendCacheStorageForTests(cacheStorage);
  configureDaemonTransport({ origin: "http://localhost:7686", token: "write-gate-guard" });
  (globalThis as unknown as { localStorage: FakeStorage }).localStorage.clear();
  await seedCache("ws-cached");

  const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
  let resolveReconcile!: (state: ReturnType<typeof sampleCachedState>) => void;
  const reconcilePending = new Promise<ReturnType<typeof sampleCachedState>>((resolve) => {
    resolveReconcile = resolve;
  });

  const { __setInvokeForTest } = await import("../../lib/bridge");
  __setInvokeForTest(async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    if (cmd === "mux_get_state") {
      return reconcilePending as Promise<T>;
    }
    if (cmd === "list_notifications") {
      return [] as T;
    }
    if (cmd === "ordinary_tabs_list") return [] as T;
    if (cmd === "mesh_list_peers") return { paired: [] } as T;
    calls.push({ cmd, args });
    return {} as T;
  });

  let layoutSetActiveWorkspace: ((id: string) => void) | undefined;
  const { root, act, __setInvokeForTest: clearInvoke, __setListenForTest } = await renderProvider(
    (setActiveWorkspace) => {
      layoutSetActiveWorkspace = setActiveWorkspace;
      setActiveWorkspace("ws-cached");
    },
  );

  assert(typeof layoutSetActiveWorkspace === "function", "probe should expose setActiveWorkspace");
  const setActiveWorkspaceAfterMount = layoutSetActiveWorkspace;
  const blockedCalls = calls.filter((c) => c.cmd === "mux_set_active_workspace");
  assert(
    blockedCalls.length === 0,
    "layout-phase setActiveWorkspace must not invoke mux_set_active_workspace before reconcile",
  );

  resolveReconcile(sampleCachedState("ws-live"));
  await act(async () => {
    await reconcilePending;
  });

  await act(async () => {
    setActiveWorkspaceAfterMount("ws-live");
  });

  const afterReconcile = calls.filter((c) => c.cmd === "mux_set_active_workspace");
  assert(
    afterReconcile.some((c) => c.args?.workspaceId === "ws-live"),
    "setActiveWorkspace should invoke mux_set_active_workspace after reconcile unlocks the gate",
  );

  await act(async () => root.unmount());
  clearInvoke(null);
  __setListenForTest(null);
});

test("late async hydration cannot replace a live reconcile", async () => {
  const { frontendCacheScope, FrontendCacheRepository, setFrontendCacheStorageForTests } = await import("../../lib/frontendCacheRecords");
  setFrontendCacheStorageForTests(cacheStorage);
  configureDaemonTransport({ origin: "http://localhost:7686", token: "write-gate-late-hydration" });
  const scope = frontendCacheScope("codeterm:state-cache");
  assert(scope, "web cache scope exists");
  const workspace = { id: "cached", name: "Cached", tabs: [], active_tab_id: null, cwd: null };
  const records: FrontendCacheRecord[] = [
    { kind: "workspace", id: "cached", value: { position: 0, workspace } },
    { kind: "tab-status", id: "live-tab", value: "Waiting" },
    { kind: "selection", id: "current", value: { active_workspace_id: "cached", focused_tab_id: null, activeTabIds: {} } },
  ];
  await new FrontendCacheRepository(cacheStorage).write(scope, records, {
    schemaVersion: 2,
    buildHash: "write-gate-test",
    generation: 8,
    counts: { workspace: 1, "tab-status": 1, selection: 1 },
  });

  const readGate = cacheStorage.holdNextRead();
  const { __setInvokeForTest } = await import("../../lib/bridge");
  __setInvokeForTest(async <T,>(cmd: string): Promise<T> => {
    if (cmd === "mux_get_state") return { ...sampleCachedState("live"), tab_statuses: { "live-tab": "Idle" } } as T;
    if (cmd === "list_notifications") return [] as T;
    if (cmd === "ordinary_tabs_list") return [] as T;
    if (cmd === "mesh_list_peers") return { paired: [] } as T;
    return {} as T;
  });
  let liveState: ExtendedState | undefined;
  let resolveLive!: () => void;
  const liveSeen = new Promise<void>((resolve) => { resolveLive = resolve; });
  const { root, act, __setInvokeForTest: clearInvoke, __setListenForTest } = await renderProvider(() => {}, (state) => {
    if (state.active_workspace_id === "live") { liveState = state; resolveLive(); }
  });
  try {
    await readGate.entered;
    await act(async () => { await liveSeen; });
    assert(liveState?.active_workspace_id === "live", "accepted backend state reaches the UI while cache read is pending");
    assert(liveState?.tabStatuses["live-tab"] === "Idle", "accepted live status reaches the UI before cache read finishes");
    await act(async () => { readGate.release(); await readGate.finished; });
    assert(liveState?.active_workspace_id === "live", "late cache hydration is ignored after live reconcile");
    assert(liveState?.tabStatuses["live-tab"] === "Idle", "late cached status cannot replace live authority");
  } finally {
    await act(async () => root.unmount());
    clearInvoke(null);
    __setListenForTest(null);
  }
});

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

await main();
