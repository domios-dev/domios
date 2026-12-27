// Run: npx tsx src/store/multiplexer/pendingClose.integration.test.tsx
// Regression: failed/redundant closes must neither hide items nor resurrect them.

import { deepStrictEqual } from "node:assert";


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
  (globalThis as { __BUILD_HASH__?: string }).__BUILD_HASH__ = "pending-close-test";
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
}

bootstrapWebGlobals();

type TestFn = () => Promise<void>;
const tests: Array<[string, TestFn]> = [];
function test(name: string, fn: TestFn) {
  tests.push([name, fn]);
}
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// ── authoritative backend model ────────────────────────────────────────────
interface BackendTab {
  id: string;
  title: string;
}
interface BackendWs {
  id: string;
  tabs: BackendTab[];
}

function makeSnapshot(workspaces: BackendWs[], gen: number) {
  const tabs: Record<string, unknown> = {};
  for (const w of workspaces) {
    for (const tab of w.tabs) tabs[tab.id] = tab;
  }
  return {
    workspaces: workspaces.map((w) => ({
      id: w.id,
      name: w.id,
      tabs: w.tabs.map((tab) => tab.id),
      active_tab_id: w.tabs[0]?.id ?? null,
      cwd: null,
    })),
    tabs,
    active_workspace_id: workspaces[0]?.id ?? null,
    focused_tab_id: null,
    generation: gen,
  };
}

type MuxLike = import("./tree").ExtendedState;
function hasTab(state: MuxLike, tabId: string): boolean {
  return state.workspaces.some((w) => w.tabs.includes(tabId));
}
function hasWorkspace(state: MuxLike, wsId: string): boolean {
  return state.workspaces.some((w) => w.id === wsId);
}

async function setupHappyDom() {
  const React = await import("react");
  const { act, useEffect } = React;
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
  return { act, useEffect, createRoot, React };
}

// Drain the microtask queue so awaited invoke/dispatch chains settle. Bounded
// so a broken path fails fast instead of hanging; no wall clock is consulted.
async function drain(n = 40): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

interface Harness {
  root: { unmount: () => void };
  act: (cb: () => Promise<void>) => Promise<void>;
  actions: () => import("./context").MultiplexerActionsContextType;
  state: () => MuxLike;
  emitMux: (snapshot: unknown) => void;
  emit: (name: string, payload: unknown) => void;
  clear: () => void;
}

async function renderHarness(
  invokeMock: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>,
): Promise<Harness> {
  const { act, useEffect, createRoot, React } = await setupHappyDom();
  const { __setInvokeForTest, __setListenForTest } = await import("../../lib/bridge");
  const { MultiplexerProvider, useMultiplexer, useMuxState } = await import("./index");

  __setInvokeForTest((async <T,>(command: string, args?: Record<string, unknown>) => command === "ordinary_tabs_list" ? [] as T : invokeMock<T>(command, args)) as never);
  const listeners: Record<string, (e: { payload: unknown }) => void> = {};
  __setListenForTest(async <T,>(event: string, handler: (e: { payload: T }) => void) => {
    listeners[event] = handler as (e: { payload: unknown }) => void;
    return () => {
      delete listeners[event];
    };
  });

  const stateHolder: { current: MuxLike | null } = { current: null };

  let actionsRef: import("./context").MultiplexerActionsContextType | null = null;
  function Probe() {
    const actions = useMultiplexer();
    const state = useMuxState();
    actionsRef = actions;
    useEffect(() => {
      stateHolder.current = state;
    }, [state]);
    return null;
  }

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(React.createElement(MultiplexerProvider, null, React.createElement(Probe)));
    await drain(); // let the initial mux_get_state reconcile settle
  });

  return {
    root,
    act,
    actions: () => {
      assert(actionsRef, "actions not bound");
      return actionsRef!;
    },
    state: () => {
      assert(stateHolder.current, "state not captured");
      return stateHolder.current!;
    },
    emitMux: (snapshot: unknown) => {
      assert(listeners["mux-state-changed"], "mux-state-changed listener not bound");
      listeners["mux-state-changed"]({ payload: snapshot });
    },
    emit: (name, payload) => listeners[name]?.({ payload }),
    clear: () => {
      __setInvokeForTest(null);
      __setListenForTest(null);
    },
  };
}

test("restore incidents and Blueprint outcomes cannot create toasts", async () => {
  const h = await renderHarness(async <T,>(cmd: string) => {
    if (cmd === "mux_get_state") return makeSnapshot([], 1) as T;
    if (cmd === "list_notifications") return [] as T;
    return {} as T;
  });
  try {
    await h.act(async () => {
      h.emit("crash_report_available", { dir: "opaque", files: [], recovery: { crash_presentation: "active" } });
      h.emit("recovery-state-changed", { crash_presentation: "active", last_crash: { classification: "abnormal_exit" } });
      h.emit("automation-graph-changed", { workspace_id: "workspace", run: { state: "completed" } });
    });
    assert(h.state().toasts.length === 0, "system events create no toasts");
    assert(h.state().notifications.length === 0, "system events create no bell entries");
    await h.act(async () => h.emit("notification-created", {
      id: "agent", title: "opaque", body: null, tab_id: null, workspace_id: null, severity: "Info",
    }));
    assert(h.state().notifications.length === 1, "agent notification remains in the bell");
    assert(h.state().toasts.length === 0, "agent notification does not synthesize a local toast");
  } finally {
    await h.act(async () => h.root.unmount());
    h.clear();
  }
});

test("live notification-created preserves condition so answered runtime questions do not leave a chat ask card", async () => {
  const { selectTabAsks } = await import("./selectors");
  const h = await renderHarness(async <T,>(cmd: string) => {
    if (cmd === "mux_get_state") return makeSnapshot([{ id: "w1", tabs: [{ id: "tab-ask", title: "QaMt" }] }], 1) as T;
    if (cmd === "list_notifications") return [] as T;
    return {} as T;
  });
  try {
    const storedTimestamp = Date.now() - 5000;
    await h.act(async () => {
      h.emit("notification-created", {
        id: "q-live",
        title: "QaMt has a question",
        body: "Which option?",
        tab_id: "tab-ask",
        tab_title: "QaMt",
        target_tab_id: "tab-ask",
        chat_message_id: "msg-live-1",
        workspace_id: "w1",
        severity: "Info",
        level: "action_needed",
        timestamp: storedTimestamp,
        condition: "agent_question",
        answer: { asked_from_tab: "tab-ask", answered: null, answered_via: null, delivered: false },
      });
    });
    const live = h.state().notifications[0];
    assert(live?.condition === "agent_question", "live notification keeps condition");
    assert(live?.tab_title === "QaMt", "live notification keeps tab_title");
    assert(live?.target_tab_id === "tab-ask", "live notification keeps target_tab_id");
    assert(live?.chat_message_id === "msg-live-1", "live notification keeps chat_message_id");
    assert(live?.timestamp === storedTimestamp, "live notification keeps stored timestamp");
    assert(selectTabAsks(h.state(), "tab-ask").length === 0, "live runtime question renders no duplicate chat ask card");
    await h.act(async () => {
      h.emit("notification-resolved", { id: "q-live" });
    });
    assert(h.state().notifications[0]?.resolved === true, "bell entry resolves");
    assert(selectTabAsks(h.state(), "tab-ask").length === 0, "resolved live runtime question leaves no chat ask card");
  } finally {
    await h.act(async () => h.root.unmount());
    h.clear();
  }
});

test("failed closeTab restores the tab from authoritative state", async () => {
  const backend: BackendWs[] = [
    { id: "w1", tabs: [{ id: "tab-A", title: "A" }, { id: "tab-B", title: "B" }] },
  ];
  let gen = 10;
  const invokeMock = async <T,>(cmd: string): Promise<T> => {
    if (cmd === "mux_get_state") return makeSnapshot(backend, ++gen) as T;
    if (cmd === "list_notifications") return [] as T;
    // Backend rejects the close: the tab keeps living.
    if (cmd === "mux_close_tab") throw new Error("close rejected");
    return {} as T;
  };

  const h = await renderHarness(invokeMock as never);
  assert(hasTab(h.state(), "tab-B"), "tab B present after initial reconcile");

  // No mux events or timers fire in-test, so the ONLY way B returns after the
  // optimistic removal is the close-failure's own authoritative refresh.
  await h.act(async () => {
    h.actions().closeTab("w1", "tab-B");
    await drain(); // failed close -> restore -> authoritative refresh
  });

  assert(hasTab(h.state(), "tab-B"), "tab B must reappear from authoritative state after a failed close");
  await h.act(async () => h.root.unmount());
  h.clear();
});

test("shared close uses the owning daemon and retains the row when the relay refuses it", async () => {
  const { remoteTransportCall } = await import("../../lib/remoteTabTransport");
  const { createTabsTransport } = await import("../../lib/transport/tabs");
  const tabId = "mesh:owner-machine/peer-shell";
  const source = { id: "peer-shell", title: "Shell", workspace_id: "owning-workspace" } as import("../../lib/types").Tab;
  let peerTabs = [source];
  let receipt: Record<string, unknown> = { ok: false, status: 503, error: "Peer owner-machine is offline" };
  const relays: unknown[] = [];
  const { mesh_remote_tab_action } = createTabsTransport({
    json: async <T,>(method: string, path: string, body?: unknown) => {
      relays.push({ method, path, body });
      return receipt as T;
    },
  });
  const h = await renderHarness(async <T,>(cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "mux_get_state") return makeSnapshot([{ id: "viewer-workspace", tabs: [] }], 1) as T;
    if (cmd === "list_notifications") return [] as T;
    if (cmd === "mesh_peer_tabs_list") return { peer_id: "owner-machine", peer_name: "Owner", tabs: peerTabs } as T;
    if (cmd === "mux_close_tab") {
      const route = remoteTransportCall(cmd, args);
      assert(route, "shared close uses a composite owner route");
      return mesh_remote_tab_action({ ...route }) as Promise<T>;
    }
    return {} as T;
  });
  try {
    await h.act(async () => h.actions().attachRemoteTab!("viewer-workspace", {
      peer_id: "owner-machine", peer_name: "Owner", tabs: peerTabs,
    }, source));
    assert(hasTab(h.state(), tabId), "the shared row is visible before the close");

    for (const refusal of [
      receipt,
      { ok: false, status: 403, error: "Peer not authorized (access_level=ReadOnly)" },
    ]) {
      receipt = refusal;
      await h.act(async () => {
        h.actions().closeTab("viewer-workspace", tabId);
        await drain();
      });
      assert(hasTab(h.state(), tabId), "the refused shared tab stays visible");
      assert(h.state().toasts.some(toast => toast.body?.includes(String(refusal.error))), "the close names the relay refusal");
    }

    const expectedRelay = {
      method: "POST", path: "/api/mesh/relay-to",
      body: { target_instance_id: "owner-machine", method: "POST", path: "/api/tabs/peer-shell/close", body: { as_owner: true } },
    };
    deepStrictEqual(relays, [expectedRelay, expectedRelay], "both attempts route only to the exact owner");
    receipt = { ok: true, status: 200, data: { ok: true } };
    peerTabs = [];
    await h.act(async () => {
      h.actions().closeTab("viewer-workspace", tabId);
      await drain();
    });
    deepStrictEqual(relays, [expectedRelay, expectedRelay, expectedRelay], "successful close uses the same owner route");
    assert(!hasTab(h.state(), tabId), "the owner's updated inventory removes the row");
  } finally {
    await h.act(async () => h.root.unmount());
    h.clear();
  }
});

test("an unfinished Worker prompts once and closes only after confirmation", async () => {
  for (const accepted of [false, true]) {
    const tabs = [{ id: "tab-A", title: "A" }, { id: "worker", title: "Worker" }];
    const backend: BackendWs[] = [{ id: "w1", tabs }];
    const requests: boolean[] = [];
    let prompts = 0;
    let gen = 10;
    const invokeMock = async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
      if (cmd === "mux_get_state") return makeSnapshot(backend, ++gen) as T;
      if (cmd === "list_notifications") return [] as T;
      if (cmd !== "mux_close_tab") return {} as T;
      assert(args?.tabId === "worker", "close targets the Worker");
      const force = args.force === true;
      requests.push(force);
      if (!force) return { ok: false, confirmation_required: true } as T;
      backend[0].tabs = tabs.filter((tab) => tab.id !== "worker");
      return { ok: true } as T;
    };
    const h = await renderHarness(invokeMock);
    window.confirm = () => { prompts++; return accepted; };
    try {
      await h.act(async () => {
        h.actions().closeTab("w1", "worker");
        await drain();
      });
      assert(prompts === 1, "one prompt per close request");
      assert(requests[0] === false && requests.length === (accepted ? 2 : 1), "only an accepted prompt submits a second request");
      if (accepted) assert(requests[1] === true, "the second request carries confirmation");
      assert(hasTab(h.state(), "worker") === !accepted, "cancelling keeps the tab and confirming closes it");
      assert(h.state().toasts.length === 0, "confirmation does not look like a refusal");
    } finally {
      await h.act(async () => h.root.unmount());
      h.clear();
    }
  }
});

test("failed closeWorkspace restores the workspace from authoritative state", async () => {
  const backend: BackendWs[] = [
    { id: "w1", tabs: [{ id: "tab-A", title: "A" }] },
    { id: "w2", tabs: [{ id: "tab-X", title: "X" }] },
  ];
  let gen = 10;
  const invokeMock = async <T,>(cmd: string): Promise<T> => {
    if (cmd === "mux_get_state") return makeSnapshot(backend, ++gen) as T;
    if (cmd === "list_notifications") return [] as T;
    if (cmd === "mux_close_workspace") throw new Error("close rejected");
    return {} as T;
  };

  const h = await renderHarness(invokeMock as never);
  assert(hasWorkspace(h.state(), "w1"), "workspace w1 present after initial reconcile");

  await h.act(async () => {
    h.actions().closeWorkspace("w1");
    await drain(); // failed close -> restore -> authoritative refresh
  });

  assert(hasWorkspace(h.state(), "w1"), "workspace w1 must reappear from authoritative state after a failed close");
  const closeToast = h.state().toasts.find((toast) => toast.title === "Could not close this workspace.");
  assert(closeToast?.body?.includes("close rejected"), "workspace close rejection retains the backend reason in a toast");
  assert(!closeToast?.body?.includes('"A"'), "the remaining tab title must not replace the error");
  await h.act(async () => h.root.unmount());
  h.clear();
});

test("successful closeWorkspace stays removed (authoritative removal sticks)", async () => {
  let backend: BackendWs[] = [
    { id: "w1", tabs: [{ id: "tab-A", title: "A" }] },
    { id: "w2", tabs: [{ id: "tab-X", title: "X" }] },
  ];
  let gen = 10;
  const invokeMock = async <T,>(cmd: string): Promise<T> => {
    if (cmd === "mux_get_state") return makeSnapshot(backend, ++gen) as T;
    if (cmd === "list_notifications") return [] as T;
    if (cmd === "mux_close_workspace") {
      backend = backend.filter((w) => w.id !== "w1"); // backend actually removes it
      return {} as T;
    }
    return {} as T;
  };

  const h = await renderHarness(invokeMock as never);
  assert(hasWorkspace(h.state(), "w1"), "workspace w1 present after initial reconcile");

  await h.act(async () => {
    h.actions().closeWorkspace("w1");
    await drain(); // success -> authoritative refresh (backend no longer has w1)
  });

  // The tombstone must have self-cleared and the workspace must NOT reappear.
  assert(!hasWorkspace(h.state(), "w1"), "successfully closed workspace must not reappear");
  assert(hasWorkspace(h.state(), "w2"), "sibling workspace remains");
  await h.act(async () => h.root.unmount());
  h.clear();
});

test("redundant tab-close failure after tab-close success keeps a delayed pre-close snapshot masked", async () => {
  const backend: BackendWs[] = [
    { id: "w1", tabs: [{ id: "tab-A", title: "A" }, { id: "tab-B", title: "B" }] },
  ];
  let gen = 10;
  let hold = false;
  let closeCalls = 0;
  const invokeMock = async <T,>(cmd: string): Promise<T> => {
    if (cmd === "mux_get_state") {
      if (hold) return new Promise<T>(() => {}); // hold the authoritative post-close refresh
      return makeSnapshot(backend, ++gen) as T;
    }
    if (cmd === "list_notifications") return [] as T;
    if (cmd === "mux_close_tab") {
      closeCalls += 1;
      if (closeCalls === 1) {
        backend[0].tabs = backend[0].tabs.filter((tab) => tab.id !== "tab-B");
        return {} as T;
      }
      throw new Error("tab already gone");
    }
    return {} as T;
  };

  const h = await renderHarness(invokeMock as never);
  assert(hasTab(h.state(), "tab-B"), "tab B present after initial reconcile");
  hold = true; // from here the authoritative omission never arrives

  await h.act(async () => {
    h.actions().closeTab("w1", "tab-B");
    await drain();
  });

  // Deliver a delayed PRE-close snapshot: higher generation, still lists B.
  await h.act(async () => {
    h.emitMux(makeSnapshot(backend, 999));
    await drain();
  });

  assert(
    !hasTab(h.state(), "tab-B"),
    "redundant tab-close failure must not clear the tombstone; delayed pre-close snapshot stays masked",
  );
  await h.act(async () => h.root.unmount());
  h.clear();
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



test("workspace close bookkeeping rejection after removal produces no failure", async () => {
  let backend: BackendWs[] = [{ id: "w1", tabs: [{ id: "tab-A", title: "A" }] }];
  let gen = 10;
  const invokeMock = async <T,>(cmd: string): Promise<T> => {
    if (cmd === "mux_get_state") return makeSnapshot(backend, ++gen) as T;
    if (cmd === "list_notifications" || cmd === "mux_list_tabs") return [] as T;
    if (cmd === "mux_close_workspace") {
      backend = [];
      throw new Error("history failed after close");
    }
    return {} as T;
  };
  const h = await renderHarness(invokeMock);
  await h.act(async () => { h.actions().closeWorkspace("w1", true); await drain(); });
  assert(!hasWorkspace(h.state(), "w1"), "closed workspace stays removed after a bookkeeping rejection");
  assert(!h.state().toasts.some(toast => toast.level === "failure"), "closed workspace produces no failure");
  await h.act(async () => h.root.unmount());
  h.clear();
});

test("background preserved lane event stays out of the toast stack and bell", async () => {
  let gen = 10;
  const h = await renderHarness(async <T,>(cmd: string): Promise<T> => {
    if (cmd === "mux_get_state") return makeSnapshot([], ++gen) as T;
    return [] as T;
  });
  await h.act(async () => { h.emit("close-lanes-preserved", { workspace_id: "w1", paths: ["C:/lanes/work"] }); });
  assert(!h.state().toasts.some(toast => toast.body === "C:/lanes/work"), "background lane preservation creates no toast");
  assert(h.state().notifications.length === 0, "diagnostics do not enter the bell");
  await h.act(async () => h.root.unmount());
  h.clear();
});

void main();
