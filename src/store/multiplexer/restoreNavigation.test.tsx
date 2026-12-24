import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { MultiplexerState, Tab, Workspace } from "../../lib/types";
import type { MultiplexerActionsContextType } from "./context";
import type { ExtendedState } from "./tree";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Bridge = typeof import("../../lib/bridge");
type Store = typeof import("./index");
type Handler = (event: { payload: unknown }) => void;

let bridge: Bridge;
let store: Store;
let loadClientPageSelection: typeof import("../../lib/clientPageSelection").loadClientPageSelection;
let saveClientPageSelection: typeof import("../../lib/clientPageSelection").saveClientPageSelection;
let useFrontendApp: typeof import("../../lib/frontendUpdate/useFrontendApp").useFrontendApp;

beforeAll(async () => {
  bridge = await import("../../lib/bridge");
  store = await import("./index");
  ({ loadClientPageSelection, saveClientPageSelection } = await import("../../lib/clientPageSelection"));
  ({ useFrontendApp } = await import("../../lib/frontendUpdate/useFrontendApp"));
});

const tab = (id: string) => ({ id, pty_id: null, title: id, cwd: null }) as unknown as Tab;
const workspace = (id: string, tabs: string[]) => ({ id, name: id, tabs, active_tab_id: tabs[0], cwd: null, protected: false }) as unknown as Workspace;

function snapshot(): MultiplexerState {
  const workspaces = [workspace("ws-a", ["a1", "a2"]), workspace("ws-b", ["b1"])];
  const tabs = Object.fromEntries(workspaces.flatMap((entry) => entry.tabs.map((id) => [id, tab(id)])));
  return { workspaces, tabs, teams: [], active_workspace_id: "ws-a", focused_tab_id: null, generation: 3 } as unknown as MultiplexerState;
}

/** A daemon whose first state read stays pending until the test lets the restore land. */
function createDaemon() {
  const listeners = new Map<string, Set<Handler>>();
  const selections: Array<Record<string, unknown> | undefined> = [];
  let land!: () => void;
  const read = new Promise<MultiplexerState>((resolve) => { land = () => resolve(snapshot()); });
  return {
    land,
    selections,
    emit: (event: string, payload: unknown) => {
      for (const listen of listeners.get(event) ?? []) listen({ payload });
    },
    invoke: async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
      if (cmd === "mux_get_state") return await read as T;
      if (cmd === "mux_set_active_tab_and_workspace") selections.push(args);
      if (cmd === "ordinary_tabs_list" || cmd === "list_notifications") return [] as T;
      return undefined as T;
    },
    listen: async <T,>(event: string, handler: (event: { payload: T }) => void) => {
      const set = listeners.get(event) ?? new Set<Handler>();
      set.add(handler as Handler);
      listeners.set(event, set);
      return () => set.delete(handler as Handler);
    },
  };
}

const mounted: Root[] = [];

async function settle(turns = 40) {
  for (let i = 0; i < turns; i++) await act(async () => { await Promise.resolve(); });
}

async function mountPage(daemon: ReturnType<typeof createDaemon>, opts?: { withFrontendApp?: boolean }) {
  bridge.__setInvokeForTest(daemon.invoke);
  bridge.__setListenForTest(daemon.listen);
  const holder: { state: ExtendedState | null; actions: MultiplexerActionsContextType | null } = { state: null, actions: null };
  function Probe() {
    holder.state = store.useMuxState() as ExtendedState;
    holder.actions = store.useMultiplexer();
    return null;
  }
  function ProbeWithFrontendApp() {
    const state = store.useMuxState() as ExtendedState;
    const actions = store.useMultiplexer();
    holder.state = state;
    holder.actions = actions;
    useFrontendApp({
      pageSnapshot: { workspaces: state.workspaces, tabs: state.tabs, active_workspace_id: state.active_workspace_id },
      generation: state.generation,
      workspaceId: state.active_workspace_id,
      tabId: state.active_workspace_id ? state.activeTabIds[state.active_workspace_id] ?? null : null,
      userNavigated: state.selectionNavigated === true,
      hasWorkspace: (id) => state.workspaces.some((ws) => ws.id === id),
      hasTab: (id) => !!state.tabs[id],
      selectWorkspace: actions.setActiveWorkspace,
      selectTab: actions.setActiveTab,
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  mounted.push(root);
  const child = opts?.withFrontendApp ? ProbeWithFrontendApp : Probe;
  await act(async () => root.render(createElement(store.MultiplexerProvider, null, createElement(child))));
  await settle();
  return { state: () => holder.state!, actions: () => holder.actions! };
}

afterEach(async () => {
  for (const root of mounted.splice(0)) await act(async () => root.unmount());
  bridge.__setInvokeForTest(null);
  bridge.__setListenForTest(null);
  window.sessionStorage.clear();
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("a reload restore lands behind the user's navigation", () => {
  it("restores the saved workspace and tab when the user has not navigated", async () => {
    saveClientPageSelection({ workspaceId: "ws-b", tabId: "b1" });
    const daemon = createDaemon();
    const page = await mountPage(daemon);
    daemon.land();
    await settle();
    expect(page.state().active_workspace_id).toBe("ws-b");
    expect(page.state().activeTabIds["ws-b"]).toBe("b1");
    expect(daemon.selections).toEqual([{ workspaceId: "ws-b", tabId: "b1" }]);
  });

  it("keeps what the user opened right after the reload when the restore completes later", async () => {
    saveClientPageSelection({ workspaceId: "ws-b", tabId: "b1" });
    const daemon = createDaemon();
    const page = await mountPage(daemon);
    await act(async () => page.actions().setActiveTab("ws-a", "a2"));
    expect(daemon.selections).toEqual([]);
    daemon.land();
    await settle();
    await act(async () => {
      daemon.emit("mux-state-changed", { ...snapshot(), generation: 4,
        active_workspace_id: "ws-b", focused_tab_id: "b1" });
      daemon.emit("tab-focused", { tab_id: "b1" });
    });
    expect(page.state().active_workspace_id).toBe("ws-a");
    expect(page.state().activeTabIds["ws-a"]).toBe("a2");
    expect(page.state().focused_tab_id).toBe("a2");
    expect(daemon.selections).toEqual([{ workspaceId: "ws-a", tabId: "a2" }]);
  });

  it("keeps a post-reload click when useFrontendApp reconciles after the first authoritative snapshot", async () => {
    saveClientPageSelection({ workspaceId: "ws-b", tabId: "b1" });
    const daemon = createDaemon();
    const page = await mountPage(daemon, { withFrontendApp: true });
    await act(async () => page.actions().setActiveTab("ws-a", "a2"));
    expect(loadClientPageSelection()).toEqual({ workspaceId: "ws-a", tabId: "a2" });
    expect(daemon.selections).toEqual([]);
    daemon.land();
    await settle();
    expect(page.state().active_workspace_id).toBe("ws-a");
    expect(page.state().activeTabIds["ws-a"]).toBe("a2");
    expect(page.state().focused_tab_id).toBe("a2");
    expect(loadClientPageSelection()).toEqual({ workspaceId: "ws-a", tabId: "a2" });
    expect(daemon.selections).toEqual([{ workspaceId: "ws-a", tabId: "a2" }]);
  });
});
