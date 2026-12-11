import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { __resetPluginSnapshotStoreForTest } from "../../lib/pluginSnapshotStore";
import {
  __resetWorkspaceAppsStoreForTest,
  __setWorkspaceAppsClientForTest,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
  type AppScope,
  type SavedWorkspaceApp,
  type WorkspaceAppsClient,
} from "../../lib/workspaceApps";
import { setWorkspaceBrowseTarget } from "../../lib/workspaceBrowseTarget";
import {
  MultiplexerActionsContext,
  PairedWorkspaceInventoryContext,
  type MultiplexerActionsContextType,
} from "../../store/multiplexer/context";
import type { BrowsedWorkspace, PairedGeneral } from "../../store/multiplexer/pairedWorkspaceProjection";
import { appCardTarget } from "../Apps/appCardDropModel";
import { useAppScopeDrop } from "../Apps/useAppScopeDrop";
import { SharedSidebarDnd, SidebarDnd, SortableRow } from "../Sidebar/sortable";
import { ExtensionsView } from "./ExtensionsView";
import { buildStoreAppItems, filterFlatStoreApps } from "./storeModel";
import { StoreAppsTab, type StoreAppsData } from "./StoreAppsTab";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PEER_ID = "peer-rog";
const OTHER_PEER_ID = "peer-mac";
const REMOTE_WS_ID = "ws-remote";
const REMOTE_GENERAL_WS_ID = "ws-remote-general";
const REMOTE_TEAM_ID = "team-remote-b";
const REMOTE_TAB_ID = "tab-mesh-proof";
const REMOTE_VIEWER_ID = `mesh:${PEER_ID}/${REMOTE_TAB_ID}`;

const remoteSaved: SavedWorkspaceApp = {
  id: "saved-remote-1",
  slug: "mesh-board",
  workspace_id: REMOTE_WS_ID,
  title: "Mesh Board",
  source: { kind: "url", url: "https://remote.example" },
  protocol_version: 1,
  created_at: 1,
  updated_at: 1,
};

const remoteRunning: ActiveAppInstance = {
  app_id: "app-remote-1",
  workspace_id: REMOTE_WS_ID,
  slug: "mesh-board",
  title: "Mesh Board",
  saved: true,
  source: { kind: "url", url: "https://remote.example" },
  serve_url: "https://remote.example", frame_url: "https://remote.example",
  controller_tab_id: REMOTE_TAB_ID,
  scope: { kind: "tab", tab_id: REMOTE_TAB_ID },
  revision: 1,
  created_at: 2,
};

const remoteBrowsedWorkspaces: BrowsedWorkspace[] = [
  {
    peerId: PEER_ID,
    workspace: {
      id: REMOTE_WS_ID,
      name: "Release Mesh QA B",
      tabs: [REMOTE_TAB_ID],
      active_tab_id: REMOTE_TAB_ID,
      cwd: "/repo",
    },
    teams: [
      {
        id: REMOTE_TEAM_ID,
        name: "ReleaseMeshB",
        workspace_id: REMOTE_WS_ID,
        lifecycle: "active",
        created_at: 1,
      },
    ],
    tabs: [
      {
        viewerId: REMOTE_VIEWER_ID,
        tab: {
          id: REMOTE_TAB_ID,
          workspace_id: REMOTE_WS_ID,
          title: "MeshProof",
          agent_type: "codex",
          cwd: "/repo",
          kind: "terminal",
        } as unknown as BrowsedWorkspace["tabs"][number]["tab"],
      },
    ],
  },
];

const remoteGenerals: PairedGeneral[] = [
  {
    peerId: PEER_ID,
    name: "ROG #2",
    availability: "online",
    sessions: [
      {
        viewerId: `mesh:${PEER_ID}/tab-main`,
        tab: {
          id: "tab-main",
          workspace_id: REMOTE_GENERAL_WS_ID,
          title: "Main",
          agent_type: "claude",
          cwd: "/",
          kind: "terminal",
          protected: true,
        } as unknown as PairedGeneral["sessions"][number]["tab"],
      },
    ],
  },
];

const rect = (x: number, y: number, width: number, height: number) => new DOMRect(x, y, width, height);

describe("remote appCardTarget isolation", () => {
  it("extracts raw remote tab IDs for matching peers and rejects cross-peer drops", () => {
    const remoteTabData = {
      group: "tab" as const,
      groupKey: `${PEER_ID}:${REMOTE_WS_ID}`,
      workspaceId: REMOTE_WS_ID,
      peerId: PEER_ID,
      bindTabId: REMOTE_TAB_ID,
      canBindApp: true,
    };
    const remoteTeamData = {
      group: "app-scope-drop" as const,
      groupKey: `${PEER_ID}:team:${REMOTE_TEAM_ID}`,
      workspaceId: REMOTE_WS_ID,
      peerId: PEER_ID,
      targetScope: { kind: "team" as const, team_id: REMOTE_TEAM_ID },
    };
    const localTabData = {
      group: "tab" as const,
      groupKey: "ws-local",
      workspaceId: "ws-local",
    };

    expect(appCardTarget(`tab:${REMOTE_VIEWER_ID}`, remoteTabData, undefined, { peerId: PEER_ID })).toEqual({
      kind: "tab",
      tab_id: REMOTE_TAB_ID,
    });
    expect(appCardTarget("scope", remoteTeamData, undefined, { peerId: PEER_ID })).toEqual({
      kind: "team",
      team_id: REMOTE_TEAM_ID,
    });

    expect(appCardTarget(`tab:${REMOTE_VIEWER_ID}`, remoteTabData, undefined, { peerId: null })).toBeUndefined();
    expect(appCardTarget(`tab:${REMOTE_VIEWER_ID}`, remoteTabData, undefined, { peerId: OTHER_PEER_ID })).toBeUndefined();
    expect(appCardTarget("tab:local-agent", localTabData, undefined, { peerId: PEER_ID })).toBeUndefined();
    expect(appCardTarget("scope", remoteTeamData, undefined, { peerId: null })).toBeUndefined();
  });
});

describe("Store Apps tab and card drag for an observed remote peer", () => {
  let host: HTMLDivElement;
  let root: Root;
  let localCalls: string[];
  let peerList: ReturnType<typeof vi.fn<WorkspaceAppsClient["list"]>>;
  let peerInstall: ReturnType<typeof vi.fn<WorkspaceAppsClient["install"]>>;
  let peerLaunch: ReturnType<typeof vi.fn<WorkspaceAppsClient["launch"]>>;
  let peerBind: ReturnType<typeof vi.fn<WorkspaceAppsClient["bind"]>>;
  let peerClose: ReturnType<typeof vi.fn<WorkspaceAppsClient["close"]>>;
  let peerDeleteSaved: ReturnType<typeof vi.fn<WorkspaceAppsClient["deleteSaved"]>>;
  let peerUninstall: ReturnType<typeof vi.fn<WorkspaceAppsClient["uninstall"]>>;
  let remoteInventory: { active: ActiveAppInstance[]; saved: SavedWorkspaceApp[] };

  beforeEach(() => {
    vi.useFakeTimers();
    localCalls = [];
    remoteInventory = { active: [], saved: [remoteSaved] };
    peerList = vi.fn(async () => ({
      active: [...remoteInventory.active],
      saved: [...remoteInventory.saved],
    }));
    peerInstall = vi.fn(async () => remoteSaved);
    peerLaunch = vi.fn(async (_slug: string, scope?: AppScope, workspaceId?: string) => {
      const launched: ActiveAppInstance = {
        ...remoteRunning,
        workspace_id: workspaceId || REMOTE_WS_ID,
        scope: scope ?? { kind: "general" },
        controller_tab_id: scope?.kind === "tab" ? scope.tab_id : null,
      };
      remoteInventory.active = [launched];
      return launched;
    });
    peerBind = vi.fn(async (appId: string, controllerTabId: string | null, scope?: AppScope) => {
      const bound: ActiveAppInstance = {
        ...remoteRunning,
        app_id: appId,
        controller_tab_id: controllerTabId,
        scope,
      };
      remoteInventory.active = [bound];
      return bound;
    });
    peerClose = vi.fn(async () => {
      remoteInventory.active = [];
    });
    peerDeleteSaved = vi.fn(async () => {
      remoteInventory.saved = [];
    });
    peerUninstall = vi.fn(async () => remoteSaved);

    __resetWorkspaceAppsStoreForTest();
    __resetPluginSnapshotStoreForTest();
    __setListenForTest(async () => () => {});
    __setInvokeForTest(async (cmd) => {
      if (cmd === "get_config") return {} as never;
      return { plugins: [], channels: [], diff: [] } as never;
    });
    setWorkspaceBrowseTarget({ id: PEER_ID, name: "ROG #2" });

    __setWorkspaceAppsClientForTest((peerId) => {
      if (peerId === PEER_ID) {
        return {
          list: peerList,
          install: peerInstall,
          launch: peerLaunch,
          bind: peerBind,
          close: peerClose,
          deleteSaved: peerDeleteSaved,
          uninstall: peerUninstall,
        };
      }
      return {
        list: async () => {
          localCalls.push("list");
          return { active: [], saved: [] };
        },
        install: async () => {
          localCalls.push("install");
          return remoteSaved;
        },
        launch: async () => {
          localCalls.push("launch");
          return remoteRunning;
        },
        bind: async () => {
          localCalls.push("bind");
          return remoteRunning;
        },
        close: async () => {
          localCalls.push("close");
        },
        deleteSaved: async () => {
          localCalls.push("deleteSaved");
        },
        uninstall: async () => {
          localCalls.push("uninstall");
          return remoteSaved;
        },
      };
    });

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
    setWorkspaceBrowseTarget(null);
    __resetWorkspaceAppsStoreForTest();
    __resetPluginSnapshotStoreForTest();
    __setListenForTest(null);
    __setInvokeForTest(null);
  });

  it("exposes the Store Apps tab while observing a remote peer and routes list, open, and stop to that peer", async () => {
    remoteInventory = { active: [remoteRunning], saved: [remoteSaved] };
    await act(async () => {
      root.render(
        <PairedWorkspaceInventoryContext.Provider
          value={{
            generals: remoteGenerals,
            browse: {
              target: { id: PEER_ID, name: "ROG #2" },
              availability: "online",
              workspaces: remoteBrowsedWorkspaces,
            },
            peerWorkspaces: remoteBrowsedWorkspaces,
          }}
        >
          <SharedSidebarDnd>
            <ExtensionsView
              visible
              pluginActivities={new Map()}
              pluginActivityDisplayMap={new Map()}
            />
          </SharedSidebarDnd>
        </PairedWorkspaceInventoryContext.Provider>,
      );
    });

    const appsTab = host.querySelector<HTMLButtonElement>(
      '[data-testid="store-section-switcher"] button[data-value="apps"]',
    );
    expect(appsTab).not.toBeNull();

    await act(async () => {
      appsTab!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(peerList).toHaveBeenCalled();
    expect(localCalls).toEqual([]);
    const card = host.querySelector<HTMLElement>('[data-testid="store-app-card"]');
    expect(card?.textContent).toContain("Mesh Board");

    const openBtn = host.querySelector<HTMLButtonElement>('[data-testid="store-app-open-btn"]');
    expect(openBtn).not.toBeNull();
    await act(async () => {
      openBtn!.click();
    });
    expect(workspaceAppsSelectionStore.get()).toEqual({
      activeAppId: remoteRunning.app_id,
      activeAppWorkspaceId: REMOTE_WS_ID,
      activeAppPeerId: PEER_ID,
    });

    const stopBtn = host.querySelector<HTMLButtonElement>('[data-testid="store-app-stop-btn"]');
    expect(stopBtn).not.toBeNull();
    await act(async () => {
      stopBtn!.click();
    });
    expect(peerClose).toHaveBeenCalledExactlyOnceWith(remoteRunning.app_id);
    expect(localCalls).toEqual([]);
  });

  function RemoteScopeTarget({
    scope,
    workspaceId,
    peerId,
    testId,
  }: {
    scope: AppScope;
    workspaceId: string;
    peerId: string;
    testId: string;
  }) {
    const drop = useAppScopeDrop(scope, workspaceId, false, undefined, peerId);
    return <div {...drop} data-testid={testId}>{testId}</div>;
  }

  async function mountDragSurface(target: "agent" | "general" | "team") {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === "store-app-card") return rect(400, 100, 240, 180);
      if (this.dataset.dndId === `tab:${REMOTE_VIEWER_ID}`) return rect(0, 120, 220, 40);
      if (this.dataset.testid === "remote-general-target") return rect(0, 180, 220, 40);
      if (this.dataset.testid === "remote-team-target") return rect(0, 240, 220, 40);
      if (this.dataset.dndId === "tab:local-agent") return rect(0, 300, 220, 40);
      return rect(0, 0, 1000, 800);
    });

    const data: StoreAppsData = {
      response: remoteInventory,
      loading: false,
      loaded: true,
      error: null,
      refresh: vi.fn(async () => undefined),
    };

    await act(async () => {
      root.render(
        <PairedWorkspaceInventoryContext.Provider
          value={{
            generals: remoteGenerals,
            browse: {
              target: { id: PEER_ID, name: "ROG #2" },
              availability: "online",
              workspaces: remoteBrowsedWorkspaces,
            },
            peerWorkspaces: remoteBrowsedWorkspaces,
          }}
        >
          <SharedSidebarDnd>
            <aside>
              <SidebarDnd handlers={{ reorderTabs: vi.fn(), reorderDisplay: vi.fn(), reorderWorkspaces: vi.fn() }}>
                <SortableRow
                  id={`tab:${REMOTE_VIEWER_ID}`}
                  disabled
                  data={{
                    group: "tab",
                    groupKey: `${PEER_ID}:${REMOTE_WS_ID}`,
                    workspaceId: REMOTE_WS_ID,
                    peerId: PEER_ID,
                    bindTabId: REMOTE_TAB_ID,
                    canBindApp: true,
                  }}
                >
                  <button type="button">MeshProof</button>
                </SortableRow>
                <SortableRow
                  id="tab:local-agent"
                  data={{ group: "tab", groupKey: "ws-local", workspaceId: "ws-local" }}
                >
                  <button type="button">LocalAgent</button>
                </SortableRow>
                {target === "general" && (
                  <RemoteScopeTarget
                    scope={{ kind: "general" }}
                    workspaceId={REMOTE_GENERAL_WS_ID}
                    peerId={PEER_ID}
                    testId="remote-general-target"
                  />
                )}
                {target === "team" && (
                  <RemoteScopeTarget
                    scope={{ kind: "team", team_id: REMOTE_TEAM_ID }}
                    workspaceId={REMOTE_WS_ID}
                    peerId={PEER_ID}
                    testId="remote-team-target"
                  />
                )}
              </SidebarDnd>
            </aside>
            <main>
              <StoreAppsTab
                data={data}
                peerId={PEER_ID}
                filter="all"
                query=""
                onClearSearch={vi.fn()}
                onShowAll={vi.fn()}
                selectedId={null}
                onSelectId={vi.fn()}
              />
            </main>
          </SharedSidebarDnd>
        </PairedWorkspaceInventoryContext.Provider>,
      );
    });
  }

  async function dragCardTo(x: number, y: number) {
    const card = host.querySelector<HTMLElement>('[data-testid="store-app-card"]')!;
    await act(async () => {
      card.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: 430, clientY: 130 }));
      document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 450, clientY: 130, buttons: 1 }));
    });
    await act(async () => {
      document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: x, clientY: y, buttons: 1 }));
    });
    await act(async () => {
      document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: x, clientY: y, button: 0 }));
    });
  }

  it("drops a remote Store card onto a remote agent row, installs+launches on that peer, and ignores local rows", async () => {
    await mountDragSurface("agent");

    const card = host.querySelector<HTMLElement>('[data-testid="store-app-card"]')!;
    await act(async () => {
      card.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: 430, clientY: 130 }));
      document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 450, clientY: 130, buttons: 1 }));
    });
    expect(host.querySelector(`[data-dnd-id="tab:${REMOTE_VIEWER_ID}"]`)?.getAttribute("data-app-card-target")).toBe("ready");
    expect(host.querySelector('[data-dnd-id="tab:local-agent"]')?.getAttribute("data-app-card-target")).toBeNull();

    await act(async () => {
      document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 110, clientY: 140, buttons: 1 }));
    });
    expect(host.querySelector(`[data-dnd-id="tab:${REMOTE_VIEWER_ID}"]`)?.getAttribute("data-app-card-target")).toBe("over");

    await act(async () => {
      document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 110, clientY: 140, button: 0 }));
    });

    const expectedScope: AppScope = { kind: "tab", tab_id: REMOTE_TAB_ID };
    expect(peerInstall).toHaveBeenCalledExactlyOnceWith("mesh-board", expectedScope);
    expect(peerLaunch).toHaveBeenCalledExactlyOnceWith("mesh-board", expectedScope, REMOTE_WS_ID);
    expect(localCalls).toEqual([]);
    expect(workspaceAppsSelectionStore.get()).toEqual({
      activeAppId: remoteRunning.app_id,
      activeAppWorkspaceId: REMOTE_WS_ID,
      activeAppPeerId: PEER_ID,
    });
  });

  it("drops a remote Store card onto remote General and launches on that peer", async () => {
    await mountDragSurface("general");
    await dragCardTo(110, 200);

    expect(peerInstall).toHaveBeenCalledExactlyOnceWith("mesh-board", { kind: "general" });
    expect(peerLaunch).toHaveBeenCalledExactlyOnceWith("mesh-board", { kind: "general" }, REMOTE_GENERAL_WS_ID);
    expect(localCalls).toEqual([]);
    expect(workspaceAppsSelectionStore.get().activeAppPeerId).toBe(PEER_ID);
  });

  it("drops a remote Store card onto a remote Team header and launches on that peer", async () => {
    await mountDragSurface("team");
    await dragCardTo(110, 260);

    const expectedScope: AppScope = { kind: "team", team_id: REMOTE_TEAM_ID };
    expect(peerInstall).toHaveBeenCalledExactlyOnceWith("mesh-board", expectedScope);
    expect(peerLaunch).toHaveBeenCalledExactlyOnceWith("mesh-board", expectedScope, REMOTE_WS_ID);
    expect(localCalls).toEqual([]);
    expect(workspaceAppsSelectionStore.get().activeAppPeerId).toBe(PEER_ID);
  });

  it("renders a core app with a Built-in badge, searchable as core, and no Remove action", async () => {
    const coreSaved: SavedWorkspaceApp = {
      id: "core:canvas",
      slug: "canvas",
      workspace_id: REMOTE_GENERAL_WS_ID,
      scope: { kind: "general" },
      installed_scopes: [{ kind: "general" }],
      core: true,
      audience: "managers",
      title: "Canvas",
      description: "Collaborative visual board",
      icon: "layout",
      source: { kind: "core", slug: "canvas", entry: "index.html" },
      protocol_version: 1,
      created_at: 0,
      updated_at: 0,
    };
    const modelItems = buildStoreAppItems(
      { active: [], saved: [coreSaved] },
      { workspaces: [], teams: [], tabs: {}, activeWorkspaceId: null },
    );
    expect(modelItems).toHaveLength(1);
    expect(modelItems[0].core).toBe(true);
    expect(filterFlatStoreApps(modelItems, "all", "core")).toHaveLength(1);

    const data: StoreAppsData = {
      response: { active: [], saved: [coreSaved] },
      loading: false,
      loaded: true,
      error: null,
      refresh: async () => {},
    };
    let selectedId: string | null = null;
    const renderTab = async () => {
      await act(async () => {
        root.render(
          <StoreAppsTab
            data={data}
            peerId={PEER_ID}
            filter="all"
            query=""
            onClearSearch={() => {}}
            onShowAll={() => {}}
            selectedId={selectedId}
            onSelectId={(id) => {
              selectedId = id;
            }}
          />,
        );
      });
    };
    await renderTab();
    const card = host.querySelector<HTMLElement>('[data-testid="store-app-card"]');
    expect(card?.getAttribute("data-app-core")).toBe("true");
    expect(card?.querySelector('[data-testid="store-app-core-badge"]')?.textContent).toBe("Built-in");

    selectedId = coreSaved.id;
    await renderTab();
    expect(host.querySelector('[data-testid="store-app-delete"]')).toBeNull();
    expect(host.textContent).toContain("domios app fork");
  });

  it("focuses the peer's most recent running browser tab (including agent-owned) on Browser Open click without launching", async () => {
    const selectTabByTab = vi.fn().mockResolvedValue(undefined);
    const savedBrowser: SavedWorkspaceApp = {
      id: "surface:browser:browser",
      slug: "browser",
      workspace_id: REMOTE_GENERAL_WS_ID,
      scope: { kind: "general" },
      installed_scopes: [{ kind: "general" }],
      bundled_by_plugin: "browser",
      title: "Browser",
      description: "Live Chromium browser",
      icon: "globe",
      source: { kind: "surface", plugin_id: "browser", surface_id: "browser" },
      protocol_version: 1,
      created_at: 0,
      updated_at: 0,
    };
    const olderUnowned: ActiveAppInstance = {
      app_id: "surface:tab-remote-browser-1",
      slug: "browser",
      workspace_id: REMOTE_WS_ID,
      title: "Browser",
      saved: true,
      bundled_by_plugin: "browser",
      scope: { kind: "general" },
      source: { kind: "surface", plugin_id: "browser", surface_id: "browser", tab_id: "tab-remote-browser-1" },
      serve_url: "", frame_url: "",
      controller_tab_id: null,
      revision: 1,
      created_at: 1000,
    };
    const newerAgentOwned: ActiveAppInstance = {
      app_id: "surface:tab-remote-browser-2",
      slug: "browser",
      workspace_id: REMOTE_WS_ID,
      title: "Browser",
      saved: true,
      bundled_by_plugin: "browser",
      scope: { kind: "tab", tab_id: REMOTE_TAB_ID },
      source: { kind: "surface", plugin_id: "browser", surface_id: "browser", tab_id: "tab-remote-browser-2" },
      serve_url: "", frame_url: "",
      controller_tab_id: REMOTE_TAB_ID,
      revision: 1,
      created_at: 5000,
    };
    const data: StoreAppsData = {
      response: { active: [olderUnowned, newerAgentOwned], saved: [savedBrowser] },
      loading: false,
      loaded: true,
      error: null,
      refresh: vi.fn(async () => undefined),
    };
    const onSelectId = vi.fn();
    await act(async () => {
      root.render(
        <MultiplexerActionsContext.Provider value={{ selectTabByTab } as unknown as MultiplexerActionsContextType}>
          <PairedWorkspaceInventoryContext.Provider
            value={{
              generals: remoteGenerals,
              browse: {
                target: { id: PEER_ID, name: "ROG #2" },
                availability: "online",
                workspaces: remoteBrowsedWorkspaces,
              },
              peerWorkspaces: remoteBrowsedWorkspaces,
            }}
          >
            <StoreAppsTab
              data={data}
              peerId={PEER_ID}
              filter="all"
              query=""
              onClearSearch={() => {}}
              onShowAll={() => {}}
              selectedId={null}
              onSelectId={onSelectId}
            />
          </PairedWorkspaceInventoryContext.Provider>
        </MultiplexerActionsContext.Provider>,
      );
    });

    const openBtn = host.querySelector<HTMLButtonElement>('[data-testid="store-app-open-btn"]');
    expect(openBtn).not.toBeNull();
    await act(async () => {
      openBtn!.click();
    });
    expect(selectTabByTab).not.toHaveBeenCalled();
    expect(workspaceAppsSelectionStore.get()).toEqual({
      activeAppId: "surface:tab-remote-browser-2",
      activeAppWorkspaceId: REMOTE_WS_ID,
      activeAppPeerId: PEER_ID,
    });
    expect(onSelectId).not.toHaveBeenCalled();
    expect(peerLaunch).not.toHaveBeenCalled();
  });
});
