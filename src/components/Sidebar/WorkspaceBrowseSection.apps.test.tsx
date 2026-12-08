import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { DragEndEvent } from "@dnd-kit/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { clearRelayTarget } from "../../lib/webApi";
import type { Tab, Team, Workspace } from "../../lib/types";
import { PairedWorkspaceInventoryContext } from "../../store/multiplexer/context";
import type { BrowsedWorkspace, PairedGeneral } from "../../store/multiplexer/pairedWorkspaceProjection";
import {
  __resetWorkspaceAppsStoreForTest,
  __seedAllAppsForTest,
  __setWorkspaceAppsClientForTest,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
  type SavedWorkspaceApp,
} from "../../lib/workspaceApps";
import { WorkspaceAppHostLayer } from "../Apps/WorkspaceAppHostLayer";
import { resetScopedAppsDisclosureForTest } from "../Apps/WorkspaceAppsSidebarList";
import { workspaceAppWindowStore } from "../Apps/workspaceAppWindowStore";
import { WorkspaceBrowseSection } from "./WorkspaceBrowseSection";
import { SidebarGeneralSection } from "./SidebarGeneralSection";
import { setSidebarMachineFilter } from "./sidebarMachineFilter";
import {
  APP_PREFIX,
  TAB_PREFIX,
  commitSidebarDrag,
  type ReorderHandlers,
  type SortableGroupData,
} from "./sidebarReorderModel";
import { SidebarDnd } from "./sortable";
import type { SidebarWorkspaceDetailActions, SidebarWorkspaceDetailData } from "./SidebarWorkspaceDetail";

vi.mock("../../hooks/useWorkspaceCrons", () => ({ useWorkspaceCrons: () => ({ jobs: [], refresh: () => {} }) }));
vi.mock("./useGeneralJobs", () => ({ useGeneralJobs: () => ({ jobs: [], failed: false, refresh: () => {} }) }));
vi.mock("../MeshPanel/useMeshData", () => ({
  useMeshData: () => ({
    services: [],
    peers: [],
    thisMachine: { name: "Local", ip: "" },
    loading: false,
    error: null,
    loaded: true,
    refresh: () => {},
  }),
}));
vi.mock("./SpinalCord", () => ({ SpinalCordButton: () => null }));
vi.mock("../../store/multiplexer/hooks", async (actual) => ({
  ...(await actual<object>()),
  useMultiplexer: () => ({ spawnAgentTab: vi.fn(), selectTabByTab: vi.fn(), upsertToast: vi.fn() }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeApp(overrides: Partial<ActiveAppInstance> = {}): ActiveAppInstance {
  return {
    app_id: "app-rog-1",
    slug: null,
    workspace_id: "ws-rog",
    title: "ROG Inspector",
    description: "Remote app",
    icon: "sparkles",
    saved: false,
    source: { kind: "dir", path: "/work/inspector", entry: "index.html" },
    serve_url: "http://127.0.0.1:49999/apps/app-rog-1/index.html", frame_url: "http://127.0.0.1:49999/apps/app-rog-1/index.html",
    controller_tab_id: "tab-codex",
    controller_tab_title: "Codex",
    scope: { kind: "tab", tab_id: "tab-codex" },
    revision: 1,
    state: null,
    created_at: 1000,
    ...overrides,
  };
}

function makeSavedApp(overrides: Partial<SavedWorkspaceApp> = {}): SavedWorkspaceApp {
  return {
    id: "saved-team-1",
    slug: "team-board",
    workspace_id: "ws-rog",
    title: "Team Board",
    source: { kind: "dir", path: "/work/board" },
    protocol_version: 1,
    scope: { kind: "team", team_id: "team-rog" },
    installed_scopes: [{ kind: "team", team_id: "team-rog" }],
    created_at: 1000,
    updated_at: 2000,
    ...overrides,
  };
}

let mounted: { host: HTMLElement; root: Root } | null = null;

async function renderNode(node: React.ReactNode) {
  if (!mounted) {
    const host = document.createElement("div");
    document.body.append(host);
    mounted = { host, root: createRoot(host) };
  }
  await act(async () => {
    mounted!.root.render(node);
    await Promise.resolve();
  });
  return mounted.host;
}

async function unmountNode() {
  if (!mounted) return;
  await act(async () => {
    mounted!.root.unmount();
  });
  mounted.host.remove();
  mounted = null;
}

beforeEach(() => {
  localStorage.clear();
  __resetWorkspaceAppsStoreForTest();
  workspaceAppWindowStore.reset();
  resetScopedAppsDisclosureForTest();
  setSidebarMachineFilter("all");
  clearRelayTarget();
  __setListenForTest(async () => () => {});
  __setInvokeForTest(async () => ({ ok: true }) as never);
});

afterEach(async () => {
  await unmountNode();
  localStorage.clear();
  setSidebarMachineFilter("all");
  clearRelayTarget();
  __resetWorkspaceAppsStoreForTest();
  workspaceAppWindowStore.reset();
  __setInvokeForTest(null);
  __setListenForTest(null);
});

describe("Observed remote workspace apps", () => {
  const rogTab: Tab = {
    id: "tab-codex",
    title: "Codex",
    pty_id: "pty-codex",
    tab_type: "Terminal",
    agent_type: "codex",
    cwd: "/work/rog",
    workspace_id: "ws-rog",
    sort_order: 1,
  };
  const rogManager: Tab = {
    id: "tab-orch",
    title: "Orch",
    role: "Manager",
    role_profile: "orchestrator",
    team_id: "team-rog",
    pty_id: "pty-orch",
    tab_type: "Terminal",
    agent_type: "claude",
    cwd: "/work/rog",
    workspace_id: "ws-rog",
    sort_order: 2,
  };
  const rogTeam: Team = {
    id: "team-rog",
    name: "ROG Team",
    lifecycle: "active",
    created_at: 1,
    workspace_id: "ws-rog",
    remote_peer_id: "peer-rog",
  };
  const rogWorkspace: BrowsedWorkspace = {
    peerId: "peer-rog",
    workspace: { id: "ws-rog", name: "ROG Project", cwd: "/work/rog", active_tab_id: null, tabs: ["mesh:peer-rog/tab-codex", "mesh:peer-rog/tab-orch"] },
    teams: [rogTeam],
    tabs: [
      { viewerId: "mesh:peer-rog/tab-codex", tab: rogTab, status: "Idle" },
      { viewerId: "mesh:peer-rog/tab-orch", tab: rogManager, status: "Idle" },
    ],
  };
  const rogPeer: PairedGeneral = {
    peerId: "peer-rog",
    name: "ROG",
    availability: "online",
    sessions: [
      {
        viewerId: "mesh:peer-rog/main",
        tab: {
          id: "main",
          title: "Main",
          protected: true,
          role: "Manager",
          role_profile: "general_agent",
          agent_type: "claude",
          pty_id: "pty-main",
          tab_type: "Terminal",
          cwd: "/srv/peer-workspace",
          workspace_id: "ws-rog-general",
          sort_order: 1,
        },
        status: "Idle",
      },
    ],
  };

  it("shows ROG's bound and Team-scoped apps, ignores local apps, and routes open/stop to ROG only", async () => {
    const rogBoundApp = makeApp({
      app_id: "app-rog-bound",
      title: "Codex Preview",
      controller_tab_id: "tab-codex",
      scope: { kind: "tab", tab_id: "tab-codex" },
    });
    const rogTeamApp = makeApp({
      app_id: "app-rog-team",
      title: "Team Metrics",
      controller_tab_id: null,
      scope: { kind: "team", team_id: "team-rog" },
    });
    const rogSavedTeamApp = makeSavedApp();
    const localDecoyApp = makeApp({
      app_id: "app-local-decoy",
      title: "Local Decoy",
      controller_tab_id: "tab-codex",
      scope: { kind: "tab", tab_id: "tab-codex" },
    });

    const closeCalls: Array<{ peerId: string | null; appId: string }> = [];
    const listPeers: Array<string | null> = [];
    __setWorkspaceAppsClientForTest((peerId) => ({
      list: vi.fn(async () => {
        listPeers.push(peerId);
        if (peerId === "peer-rog") {
          return { active: [rogBoundApp, rogTeamApp], saved: [rogSavedTeamApp] };
        }
        return { active: [localDecoyApp], saved: [] };
      }),
      close: vi.fn(async (appId) => {
        closeCalls.push({ peerId, appId });
      }),
    }));
    __seedAllAppsForTest({ active: [localDecoyApp], saved: [] });

    const noop = () => {};
    const host = await renderNode(
      <PairedWorkspaceInventoryContext.Provider value={{ generals: [rogPeer], browse: null, peerWorkspaces: [rogWorkspace] }}>
        <WorkspaceBrowseSection
          workspace={rogWorkspace}
          selectedViewerId={null}
          attachedTabs={{}}
          touchMode={false}
          onSelectViewer={noop}
          onRenameViewer={noop}
          onCloseViewer={noop}
        />
      </PairedWorkspaceInventoryContext.Provider>,
    );

    expect(listPeers).toEqual(["peer-rog"]);
    expect(host.textContent).not.toContain("Local Decoy");

    const ownerBlock = host.querySelector('[data-testid="surface-owner-block"][data-owner-id="mesh:peer-rog/tab-codex"]');
    expect(ownerBlock).not.toBeNull();
    const boundRow = ownerBlock?.querySelector('[data-testid="workspace-app-attachment-row"][data-app-id="app-rog-bound"]');
    expect(boundRow).not.toBeNull();

    const teamAppsSection = host.querySelector('[data-testid="team-apps-section"]');
    expect(teamAppsSection).not.toBeNull();
    expect(teamAppsSection?.querySelector('[data-testid="scoped-app-row"][data-app-id="app-rog-team"]')).not.toBeNull();
    expect(teamAppsSection?.querySelector('[data-testid="scoped-app-row"][data-app-slug="team-board"]')).toBeNull();

    await act(async () => {
      boundRow?.querySelector<HTMLButtonElement>('button[aria-label="Codex Preview"]')?.click();
    });
    expect(workspaceAppsSelectionStore.get()).toEqual({
      activeAppId: "app-rog-bound",
      activeAppWorkspaceId: "ws-rog",
      activeAppPeerId: "peer-rog",
    });

    const menuTrigger = boundRow?.querySelector<HTMLButtonElement>('button[aria-label="App actions for Codex Preview"]');
    await act(async () => {
      menuTrigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="app-menu-stop"]')?.click();
    });
    expect(closeCalls).toEqual([{ peerId: "peer-rog", appId: "app-rog-bound" }]);
  });

  it("opens an observed remote app via /mesh-apps/<peer>/<app>/ and routes view actions to that peer", async () => {
    const rogBoundApp = makeApp({
      app_id: "app_rog_view",
      title: "ROG Viewer",
      source: { kind: "dir", path: "/work/viewer", entry: "dist/index.html" },
      serve_url: "http://127.0.0.1:49999/apps/app_rog_view/dist/index.html?view=live", frame_url: "http://127.0.0.1:49999/apps/app_rog_view/dist/index.html?view=live",
      controller_tab_id: "tab-codex",
      revision: 4,
    });

    const bindCalls: Array<{ peerId: string | null; appId: string; tabId: string | null }> = [];
    const closeCalls: Array<{ peerId: string | null; appId: string }> = [];
    __setWorkspaceAppsClientForTest((peerId) => ({
      list: vi.fn(async () => (peerId === "peer-rog" ? { active: [rogBoundApp], saved: [] } : { active: [], saved: [] })),
      localOrigin: vi.fn(async () => "http://127.0.0.1:54321"),
      releaseLocalOrigin: vi.fn(async () => undefined),
      bind: vi.fn(async (appId, tabId) => {
        bindCalls.push({ peerId, appId, tabId });
        return { ...rogBoundApp, controller_tab_id: tabId };
      }),
      close: vi.fn(async (appId) => {
        closeCalls.push({ peerId, appId });
      }),
    }));

    workspaceAppsSelectionStore.openApp("ws-rog", "app_rog_view", "peer-rog");

    const host = await renderNode(
      <PairedWorkspaceInventoryContext.Provider value={{ generals: [rogPeer], browse: null, peerWorkspaces: [rogWorkspace] }}>
        <WorkspaceAppHostLayer
          mainView="workspace"
          navigationReady
          workspaces={[{ id: "ws-local", name: "Local", cwd: "/local", active_tab_id: null, tabs: [] }]}
          activeWorkspaceId="ws-local"
          tabs={{}}
          onActivateWorkspace={() => {}}
          onClearOverlays={() => {}}
        />
      </PairedWorkspaceInventoryContext.Provider>,
    );

    const iframe = host.querySelector<HTMLIFrameElement>("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute("src")).toBe(
      "http://127.0.0.1:54321/mesh-apps/peer-rog/app_rog_view/dist/index.html?view=live&rev=4",
    );
    expect(iframe?.getAttribute("src")).not.toContain("49999");

    const bindTrigger = host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-bind-trigger"]');
    await act(async () => {
      bindTrigger?.click();
    });
    const orchItem = Array.from(document.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')).find(
      (btn) => btn.textContent?.includes("Orch"),
    );
    expect(orchItem).toBeDefined();
    await act(async () => {
      orchItem?.click();
    });
    expect(bindCalls).toEqual([{ peerId: "peer-rog", appId: "app_rog_view", tabId: "tab-orch" }]);

    const moreTrigger = host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-more-trigger"]');
    await act(async () => {
      moreTrigger?.click();
    });
    const stopItem = Array.from(document.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')).find(
      (btn) => btn.textContent?.includes("Stop"),
    );
    await act(async () => {
      stopItem?.click();
    });
    expect(closeCalls).toEqual([{ peerId: "peer-rog", appId: "app_rog_view" }]);
  });

  it("binds remote app drag onto a remote agent using raw remote tab id and refuses cross-peer drops", () => {
    const bindSpy = vi.fn();
    const handlers: ReorderHandlers = {
      reorderWorkspaces: vi.fn(),
      reorderTabs: vi.fn(),
      reorderDisplay: vi.fn(),
      onBindApp: bindSpy,
    };
    const makeDrag = (
      activeId: string,
      activeData: SortableGroupData,
      overId: string,
      overData: SortableGroupData,
    ): DragEndEvent => ({
      active: { id: activeId, data: { current: activeData } },
      over: { id: overId, data: { current: overData } },
    }) as unknown as DragEndEvent;

    commitSidebarDrag(
      makeDrag(
        `${APP_PREFIX}app-rog-1`,
        {
          group: "app",
          groupKey: "peer-rog:tab:tab-codex",
          workspaceId: "ws-rog",
          peerId: "peer-rog",
          controllerTabId: "tab-codex",
          appScope: { kind: "tab", tab_id: "tab-codex" },
        },
        `${TAB_PREFIX}mesh:peer-rog/tab-orch`,
        {
          group: "tab",
          groupKey: "peer-rog:ws-rog",
          workspaceId: "ws-rog",
          peerId: "peer-rog",
          bindTabId: "tab-orch",
          canBindApp: true,
        },
      ),
      handlers,
    );
    expect(bindSpy).toHaveBeenCalledWith("ws-rog", "app-rog-1", "tab-orch", { kind: "tab", tab_id: "tab-orch" }, "peer-rog");

    bindSpy.mockClear();
    commitSidebarDrag(
      makeDrag(
        `${APP_PREFIX}app-rog-1`,
        {
          group: "app",
          groupKey: "peer-rog:tab:tab-codex",
          workspaceId: "ws-rog",
          peerId: "peer-rog",
          controllerTabId: "tab-codex",
        },
        `${TAB_PREFIX}local-tab-1`,
        {
          group: "tab",
          groupKey: "ws-local",
          workspaceId: "ws-local",
        },
      ),
      handlers,
    );
    expect(bindSpy).not.toHaveBeenCalled();
  });

  it("shows selected peer's General-scoped and General-bound apps in SidebarGeneralSection", async () => {
    const rogGeneralApp = makeApp({
      app_id: "app-rog-gen",
      title: "ROG Monitor",
      workspace_id: "ws-rog-general",
      controller_tab_id: null,
      scope: { kind: "general" },
    });
    const rogMainBoundApp = makeApp({
      app_id: "app-rog-main-bound",
      title: "ROG Main Widget",
      workspace_id: "ws-rog-general",
      controller_tab_id: "main",
      scope: { kind: "tab", tab_id: "main" },
    });
    const localGeneralApp = makeApp({
      app_id: "app-local-gen",
      title: "Local Monitor",
      workspace_id: "general",
      controller_tab_id: null,
      scope: { kind: "general" },
    });

    const closeCalls: Array<{ peerId: string | null; appId: string }> = [];
    __setWorkspaceAppsClientForTest((peerId) => ({
      list: vi.fn(async () =>
        peerId === "peer-rog"
          ? { active: [rogGeneralApp, rogMainBoundApp], saved: [] }
          : { active: [localGeneralApp], saved: [] },
      ),
      close: vi.fn(async (appId) => {
        closeCalls.push({ peerId, appId });
      }),
    }));

    const localMain: Tab = {
      id: "main",
      title: "Main",
      protected: true,
      role: "Manager",
      role_profile: "general_agent",
      agent_type: "claude",
      pty_id: "local-main-pty",
      tab_type: "Terminal",
      cwd: "/general",
      sort_order: 1,
    };
    const generalWs: Workspace = {
      id: "general",
      name: "General",
      protected: true,
      cwd: "/general",
      tabs: [localMain.id],
      active_tab_id: localMain.id,
    };
    const noop = () => {};
    const data: SidebarWorkspaceDetailData = {
      tabs: { [localMain.id]: localMain },
      tabStatuses: {},
      attention: {},
      teams: [],
      planIndex: [],
      plans: [],
      providers: [],
      providersLoading: false,
      closingTabIds: new Set(),
      closingTeamIds: new Set(),
      activeTabIds: { general: localMain.id },
      activeWorkspaceId: "general",
      isWorkspaceMode: true,
      workspaceCanvasActive: false,
      touchMode: false,
      compact: false,
      sidebarActionText: "",
      orchestrators: [],
      newSessionDisabled: false,
    };
    const actions: SidebarWorkspaceDetailActions = {
      activateWorkspace: noop,
      activateTab: noop,
      closeTab: noop,
      renameTab: noop,
      renameWorkspace: noop,
      closeWorkspace: noop,
      newTerminal: noop,
      newSession: noop,
      newAgent: noop,
    };

    setSidebarMachineFilter({ id: "peer-rog", name: "ROG" });
    const host = await renderNode(
      <SidebarDnd handlers={{ reorderTabs: noop, reorderDisplay: noop, reorderWorkspaces: noop }}>
        <PairedWorkspaceInventoryContext.Provider value={{ generals: [rogPeer], browse: null, peerWorkspaces: [rogWorkspace] }}>
          <SidebarGeneralSection
            workspace={generalWs}
            data={data}
            actions={actions}
            workspaces={[generalWs]}
          />
        </PairedWorkspaceInventoryContext.Provider>
      </SidebarDnd>,
    );

    const rogGeneralSection = Array.from(host.querySelectorAll('[data-testid="general-apps-section"]')).find(
      (section) => !section.closest("[hidden]"),
    );
    expect(rogGeneralSection).toBeDefined();
    expect(rogGeneralSection?.querySelector('[data-testid="scoped-app-row"][data-app-id="app-rog-gen"]')).not.toBeNull();
    expect(rogGeneralSection?.querySelector('[data-testid="scoped-app-row"][data-app-id="app-local-gen"]')).toBeNull();

    const mainBoundRow = host.querySelector('[data-testid="workspace-app-attachment-row"][data-app-id="app-rog-main-bound"]');
    expect(mainBoundRow).not.toBeNull();

    await act(async () => {
      rogGeneralSection?.querySelector<HTMLButtonElement>('button[aria-label="ROG Monitor, running"]')?.click();
    });
    expect(workspaceAppsSelectionStore.get()).toEqual({
      activeAppId: "app-rog-gen",
      activeAppWorkspaceId: "ws-rog-general",
      activeAppPeerId: "peer-rog",
    });

    const stopTrigger = rogGeneralSection?.querySelector<HTMLButtonElement>('button[aria-label="App actions for ROG Monitor"]');
    await act(async () => {
      stopTrigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="app-menu-stop"]')?.click();
    });
    expect(closeCalls).toEqual([{ peerId: "peer-rog", appId: "app-rog-gen" }]);
  });
});
