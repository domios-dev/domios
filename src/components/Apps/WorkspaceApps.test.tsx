import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { DragEndEvent } from "@dnd-kit/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { nativeBridge } from "../../lib/nativeBridge";
import { clearRelayTarget, setRelayTarget } from "../../lib/webApi";
import {
  __resetWorkspaceAppsStoreForTest,
  __seedAllAppsForTest,
  __setWorkspaceAppsClientForTest,
  filterAppsByScope,
  partitionWorkspaceAppsByController,
  resolveAppScope,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
  type SavedWorkspaceApp,
  type WorkspaceAppsClient,
} from "../../lib/workspaceApps";
import {
  APP_PREFIX,
  APP_SCOPE_DROP_PREFIX,
  TAB_PREFIX,
  commitSidebarDrag,
  type ReorderHandlers,
  type SortableGroupData,
} from "../Sidebar/sidebarReorderModel";
import { sameGroupCollision } from "../Sidebar/sortable";
import { SurfaceOwnerBlock } from "../Sidebar/SurfaceAttachments";
import { TeamUnit } from "../Sidebar/TeamUnit";
import { WorkspaceNavigationActions } from "../Sidebar/WorkspaceNavigationActions";
import { APP_ICON_KEYS, AppIcon } from "./appIcons";
import { DetachedAppWindow } from "./DetachedAppWindow";
import { WorkspaceAppAttachmentRow } from "./WorkspaceAppAttachmentRow";
import {
  ScopedAppsSidebarSection,
  resetScopedAppsDisclosureForTest,
} from "./WorkspaceAppsSidebarList";
import { WorkspaceAppView } from "./WorkspaceAppView";
import { buildAppIframeUrl, resolveWorkspaceAppIframeUrl } from "./workspaceAppBridgeModel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeActiveApp(overrides: Partial<ActiveAppInstance> = {}): ActiveAppInstance {
  return {
    app_id: "app-1",
    slug: null,
    workspace_id: "ws-1",
    title: "Sprite Studio",
    description: "Interactive sprite editor",
    icon: "sparkles",
    saved: false,
    source: { kind: "dir", path: "/tmp/sprite-studio" },
    serve_url: "http://127.0.0.1:45123/index.html?view=main", frame_url: "http://127.0.0.1:45123/index.html?view=main",
    controller_tab_id: "tab-main",
    controller_tab_title: "Main",
    revision: 1,
    state: null,
    created_at: 1000,
    ...overrides,
  };
}

function makeSavedApp(overrides: Partial<SavedWorkspaceApp> = {}): SavedWorkspaceApp {
  return {
    id: "saved-1",
    slug: "sprite-studio",
    workspace_id: "ws-1",
    title: "Sprite Studio",
    description: "Saved sprite tool",
    icon: "gamepad",
    source: { kind: "dir", path: "/tmp/sprite-studio" },
    protocol_version: 1,
    created_at: 1000,
    updated_at: 2000,
    ...overrides,
  };
}

let mounted: { host: HTMLElement; root: Root } | null = null;
const eventListeners = new Map<string, Set<(event: { payload: unknown }) => void>>();

function emitDaemonEvent(name: string, payload: unknown) {
  const listeners = eventListeners.get(name);
  if (!listeners) return;
  for (const listener of listeners) listener({ payload });
}

async function renderNode(node: React.ReactNode) {
  if (!mounted) {
    const host = document.createElement("div");
    document.body.append(host);
    mounted = { host, root: createRoot(host) };
  }
  await act(async () => {
    mounted!.root.render(node);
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
  __resetWorkspaceAppsStoreForTest();
  resetScopedAppsDisclosureForTest();
  eventListeners.clear();
  __setListenForTest(async (event, handler) => {
    let set = eventListeners.get(event);
    if (!set) {
      set = new Set();
      eventListeners.set(event, set);
    }
    set.add(handler as (e: { payload: unknown }) => void);
    return () => {
      set?.delete(handler as (e: { payload: unknown }) => void);
    };
  });
  __setInvokeForTest(async () => ({ ok: true }) as never);
});

afterEach(async () => {
  vi.useRealTimers();
  await unmountNode();
  clearRelayTarget();
  __resetWorkspaceAppsStoreForTest();
  __setInvokeForTest(null);
  __setListenForTest(null);
});

describe("Scoped Apps sidebar surfaces", () => {
  it("renders only Map and Jobs in workspace navigation with no workspace-level Apps button", async () => {
    const opened: string[] = [];
    const host = await renderNode(
      <WorkspaceNavigationActions
        workspaceId="ws-1"
        workspaceName="Demo"
        onOpenMap={(id) => opened.push(`map:${id}`)}
        onOpenJobs={(id) => opened.push(`jobs:${id}`)}
        jobs={{ count: 2, running: 1 }}
      />,
    );

    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>("button"));
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual(["Map", "Jobs, 2, 1 running"]);
    expect(host.textContent).not.toContain("Apps");

    await act(async () => {
      buttons[0]?.click();
      buttons[1]?.click();
    });
    expect(opened).toEqual(["map:ws-1", "jobs:ws-1"]);
  });

  it("partitions tab, team, and general scopes cleanly and falls back when older payloads lack scope", () => {
    const legacyTabApp = makeActiveApp({ app_id: "legacy-tab", controller_tab_id: "tab-1", scope: undefined });
    const legacyGeneralApp = makeActiveApp({ app_id: "legacy-gen", controller_tab_id: null, scope: undefined });
    const teamApp = makeActiveApp({ app_id: "team-live", controller_tab_id: null, scope: { kind: "team", team_id: "team-1" } });
    const generalApp = makeActiveApp({ app_id: "gen-live", controller_tab_id: null, scope: { kind: "general" } });

    expect(resolveAppScope(legacyTabApp)).toEqual({ kind: "tab", tab_id: "tab-1" });
    expect(resolveAppScope(legacyGeneralApp)).toEqual({ kind: "general" });

    const teamSaved = makeSavedApp({
      id: "s-team",
      slug: "team-tool",
      bundled_by_team: "team-1",
      scope: { kind: "team", team_id: "team-1" },
      installed_scopes: [{ kind: "team", team_id: "team-1" }],
    });
    const generalSaved = makeSavedApp({
      id: "s-gen",
      slug: "gen-tool",
      scope: { kind: "general" },
      installed_scopes: [{ kind: "general" }],
    });

    const teamFiltered = filterAppsByScope([legacyTabApp, legacyGeneralApp, teamApp, generalApp], [teamSaved, generalSaved], { kind: "team", team_id: "team-1" });
    expect(teamFiltered.active.map((a) => a.app_id)).toEqual(["team-live"]);
    expect(teamFiltered.saved.map((s) => s.slug)).toEqual(["team-tool"]);

    const genFiltered = filterAppsByScope([legacyTabApp, legacyGeneralApp, teamApp, generalApp], [teamSaved, generalSaved], { kind: "general" });
    expect(genFiltered.active.map((a) => a.app_id)).toEqual(["legacy-gen", "gen-live"]);
    expect(genFiltered.saved.map((s) => s.slug)).toEqual(["gen-tool"]);

    const tabFiltered = filterAppsByScope([legacyTabApp, legacyGeneralApp, teamApp, generalApp], [teamSaved, generalSaved], { kind: "tab", tab_id: "tab-1" });
    expect(tabFiltered.active.map((a) => a.app_id)).toEqual(["legacy-tab"]);
  });

  it("renders Team APPS N directly above MANAGERS, omits empty APPS 0, handles default collapse <=3 vs >3, and persists user toggle", async () => {
    const runningTeamApp = makeActiveApp({
      app_id: "team-app-1",
      slug: "live-tool",
      title: "Live Tool",
      controller_tab_id: null,
      scope: { kind: "team", team_id: "team-alpha" },
    });
    const savedTeamApp = makeSavedApp({
      id: "s-1",
      slug: "saved-tool",
      title: "Saved Tool",
      scope: { kind: "team", team_id: "team-alpha" },
      installed_scopes: [{ kind: "team", team_id: "team-alpha" }],
    });
    const tabBoundApp = makeActiveApp({
      app_id: "tab-app-1",
      title: "Personal Browser Tool",
      controller_tab_id: "tab-mgr",
      scope: { kind: "tab", tab_id: "tab-mgr" },
    });
    const launchedApp = makeActiveApp({
      app_id: "app-launched",
      slug: "saved-tool",
      title: "Saved Tool",
      controller_tab_id: null,
      scope: { kind: "team", team_id: "team-alpha" },
    });
    const launchSpy = vi.fn(async () => launchedApp);
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({
        active: [runningTeamApp, launchedApp, tabBoundApp],
        saved: [savedTeamApp],
      })),
      launch: launchSpy,
    });
    __seedAllAppsForTest({
      active: [runningTeamApp, launchedApp, tabBoundApp],
      saved: [savedTeamApp],
    });

    const team = { id: "team-alpha", name: "Alpha", lifecycle: "active" as const, created_at: 0, workspace_id: "ws-1" };
    const host = await renderNode(
      <TeamUnit
        team={team}
        plan={null}
        tabs={{}}
        appsSection={
          <ScopedAppsSidebarSection
            scope={{ kind: "team", team_id: "team-alpha" }}
            workspaceId="ws-1"
            sectionLabel="Alpha apps"
            testId="team-apps-section"
          />
        }
        managers={<div data-testid="mgr-row">Manager</div>}
        managerCount={1}
        workers={null}
        workerCount={0}
        workingWorkerCount={0}
        providers={[]}
      />,
    );

    const body = host.querySelector(".sidebar-team-body") as HTMLElement;
    const childTestIds = Array.from(body.children).map((el) => el.getAttribute("data-testid"));
    expect(childTestIds).toEqual(["team-apps-section", "managers-section"]);

    const appsToggle = host.querySelector<HTMLButtonElement>('[data-testid="team-apps-section"] [data-testid="apps-collapse-toggle"]')!;
    expect(appsToggle.getAttribute("aria-label")).toBe("APPS 2");
    expect(appsToggle.getAttribute("aria-expanded")).toBe("true");
    expect(host.textContent).not.toContain("Personal Browser Tool");

    const rows = Array.from(host.querySelectorAll('[data-testid="scoped-app-row"]'));
    expect(rows).toHaveLength(2);
    expect(rows[0].getAttribute("data-running")).toBe("true");
    expect(rows[0].querySelector('[data-testid="scoped-app-running"]')?.textContent).toBe("running");
    expect(rows[1].getAttribute("data-running")).toBe("true");
    expect(rows[1].querySelector('[data-testid="scoped-app-running"]')?.textContent).toBe("running");

    await act(async () => {
      rows[0].querySelector<HTMLButtonElement>("button")?.click();
    });
    expect(workspaceAppsSelectionStore.get().activeAppId).toBe("team-app-1");

    await act(async () => {
      rows[1].querySelector<HTMLButtonElement>("button")?.click();
    });
    expect(launchSpy).not.toHaveBeenCalled();
    expect(workspaceAppsSelectionStore.get().activeAppId).toBe("app-launched");

    const currentToggle = host.querySelector<HTMLButtonElement>('[data-testid="team-apps-section"] [data-testid="apps-collapse-toggle"]')!;
    await act(async () => {
      currentToggle.click();
    });
    expect(currentToggle.getAttribute("aria-expanded")).toBe("false");

    await renderNode(
      <ScopedAppsSidebarSection
        key="remount-alpha"
        scope={{ kind: "team", team_id: "team-alpha" }}
        workspaceId="ws-1"
        sectionLabel="Alpha apps"
        testId="team-apps-section"
      />,
    );
    const remountedToggle = host.querySelector<HTMLButtonElement>('[data-testid="team-apps-section"] [data-testid="apps-collapse-toggle"]')!;
    expect(remountedToggle.getAttribute("aria-expanded")).toBe("false");

    const fourActive: ActiveAppInstance[] = [1, 2, 3, 4].map((n) =>
      makeActiveApp({
        app_id: `app-many-${n}`,
        slug: `tool-${n}`,
        title: `Tool ${n}`,
        scope: { kind: "team", team_id: "team-many" },
        installed_scopes: [{ kind: "team", team_id: "team-many" }],
      }),
    );
    await renderNode(
      <ScopedAppsSidebarSection
        key="many"
        scope={{ kind: "team", team_id: "team-many" }}
        workspaceId="ws-1"
        sectionLabel="Many apps"
        active={fourActive}
        saved={[]}
        testId="many-apps-section"
      />,
    );
    const manyToggle = host.querySelector<HTMLButtonElement>('[data-testid="many-apps-section"] [data-testid="apps-collapse-toggle"]')!;
    expect(manyToggle.getAttribute("aria-label")).toBe("APPS 4");
    expect(manyToggle.getAttribute("aria-expanded")).toBe("false");

    await renderNode(
      <ScopedAppsSidebarSection
        key="empty"
        scope={{ kind: "team", team_id: "team-empty" }}
        workspaceId="ws-1"
        sectionLabel="Empty apps"
        active={[]}
        saved={[]}
        testId="empty-apps-section"
      />,
    );
    expect(host.querySelector('[data-testid="empty-apps-section"]')).toBeNull();
  });

  it("renders all expanded app icon keys without fallback collision", async () => {
    expect(APP_ICON_KEYS.length).toBe(30);
    const host = await renderNode(
      <div>
        {APP_ICON_KEYS.map((key) => (
          <span key={key} data-icon-key={key}>
            <AppIcon icon={key} size={14} />
          </span>
        ))}
      </div>,
    );
    expect(host.querySelectorAll("svg")).toHaveLength(30);
  });

  it("renders agent-bound apps tethered inside SurfaceOwnerBlock under their controlling tab without Bound pills", async () => {
    const boundApp = makeActiveApp({
      app_id: "app-bound",
      title: "Shader Lab",
      controller_tab_id: "tab-1",
      controller_tab_title: "Main",
      scope: { kind: "tab", tab_id: "tab-1" },
    });
    const ownerApp = makeActiveApp({
      app_id: "app-owner",
      title: "Color Picker",
      controller_tab_id: null,
      controller_tab_title: null,
      scope: { kind: "general" },
    });
    const { ownerApps, boundByTab } = partitionWorkspaceAppsByController([boundApp, ownerApp], ["tab-1"]);
    expect(ownerApps.map((app) => app.app_id)).toEqual(["app-owner"]);
    expect(boundByTab.get("tab-1")?.map((app) => app.app_id)).toEqual(["app-bound"]);

    const closeSpy = vi.fn();
    const openSpy = vi.fn((wsId: string, appId: string) => workspaceAppsSelectionStore.openApp(wsId, appId));
    const reloadSpy = vi.fn(async () => boundApp);
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: [boundApp], saved: [] })),
      reload: reloadSpy,
    });
    const host = await renderNode(
      <SurfaceOwnerBlock
        ownerId="tab-1"
        attachments={[]}
        extraAttachments={[
          {
            id: `${APP_PREFIX}${boundApp.app_id}`,
            node: (
              <WorkspaceAppAttachmentRow
                app={boundApp}
                workspaceId="ws-1"
                isActive={false}
                insetPx={30}
                onOpen={openSpy}
                onClose={closeSpy}
              />
            ),
          },
        ]}
        compact={false}
        renderOwner={() => (
          <div data-testid="owner-row">
            <span data-testid="tab-tab-icon" />
            <span>Main</span>
          </div>
        )}
        renderAttachment={() => null}
      />,
    );

    const attachment = host.querySelector('[data-tether-attachment="app:app-bound"]');
    expect(attachment).not.toBeNull();
    expect(attachment?.querySelector('[data-testid="tab-tab-icon"]')).not.toBeNull();
    expect(attachment?.textContent).toContain("Shader Lab");
    expect(attachment?.textContent).not.toContain("Bound");
    expect(attachment?.textContent).not.toContain("Owner");
    expect(attachment?.querySelector('button[aria-label="Close app Shader Lab"]')).toBeNull();

    const menuTrigger = attachment?.querySelector<HTMLButtonElement>('button[aria-label="App actions for Shader Lab"]');
    expect(menuTrigger).not.toBeNull();
    await act(async () => {
      menuTrigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(openSpy).not.toHaveBeenCalled();
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="app-menu-reload"]')?.click();
    });
    expect(reloadSpy).toHaveBeenCalledWith("app-bound");
    expect(openSpy).not.toHaveBeenCalled();

    const openBtn = attachment?.querySelector<HTMLButtonElement>('button[aria-label="Shader Lab"]');
    await act(async () => {
      openBtn?.click();
    });
    expect(workspaceAppsSelectionStore.get()).toEqual({
      activeAppId: "app-bound",
      activeAppWorkspaceId: "ws-1",
    });

    await act(async () => {
      menuTrigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="app-menu-stop"]')?.click();
    });
    expect(closeSpy).toHaveBeenCalledWith("app-bound");
    expect(openSpy).toHaveBeenCalledTimes(1);
  });

  it("handles cross-scope app drag-and-drop binding to tab, team APPS, and General APPS", () => {
    const reorderAppsSpy = vi.fn();
    const bindAppSpy = vi.fn();
    const handlers: ReorderHandlers = {
      reorderWorkspaces: vi.fn(),
      reorderTabs: vi.fn(),
      reorderDisplay: vi.fn(),
      reorderApps: reorderAppsSpy,
      onBindApp: bindAppSpy,
    };

    const makeDrag = (
      activeId: string,
      activeData: SortableGroupData & { sortable?: { items: string[] } },
      overId: string,
      overData: SortableGroupData,
    ): DragEndEvent => ({
      active: { id: activeId, data: { current: activeData } },
      over: { id: overId, data: { current: overData } },
    }) as unknown as DragEndEvent;

    commitSidebarDrag(
      makeDrag(
        `${APP_PREFIX}a1`,
        {
          group: "app",
          groupKey: "team:team-1",
          workspaceId: "ws-1",
          controllerTabId: null,
          appScope: { kind: "team", team_id: "team-1" },
          sortable: { items: [`${APP_PREFIX}a1`, `${APP_PREFIX}a2`] },
        },
        `${APP_PREFIX}a2`,
        {
          group: "app",
          groupKey: "team:team-1",
          workspaceId: "ws-1",
          controllerTabId: null,
          appScope: { kind: "team", team_id: "team-1" },
        },
      ),
      handlers,
    );
    expect(reorderAppsSpy).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      groupKey: "team:team-1",
      controllerTabId: null,
      orderedAppIds: ["a2", "a1"],
    });
    expect(bindAppSpy).not.toHaveBeenCalled();

    commitSidebarDrag(
      makeDrag(
        `${APP_PREFIX}a1`,
        {
          group: "app",
          groupKey: "team:team-1",
          workspaceId: "ws-1",
          controllerTabId: null,
          appScope: { kind: "team", team_id: "team-1" },
        },
        `${TAB_PREFIX}tab-coder`,
        { group: "team", groupKey: "team-1:1", workspaceId: "ws-1" },
      ),
      handlers,
    );
    expect(bindAppSpy).toHaveBeenCalledWith("ws-1", "a1", "tab-coder", { kind: "tab", tab_id: "tab-coder" });

    bindAppSpy.mockClear();
    commitSidebarDrag(
      makeDrag(
        `${APP_PREFIX}b1`,
        {
          group: "app",
          groupKey: "tab:tab-coder",
          workspaceId: "ws-1",
          controllerTabId: "tab-coder",
          appScope: { kind: "tab", tab_id: "tab-coder" },
        },
        `${APP_SCOPE_DROP_PREFIX}team:team-2`,
        {
          group: "app-scope-drop",
          groupKey: "team:team-2",
          workspaceId: "ws-1",
          controllerTabId: null,
          targetScope: { kind: "team", team_id: "team-2" },
        },
      ),
      handlers,
    );
    expect(bindAppSpy).toHaveBeenCalledWith("ws-1", "b1", null, { kind: "team", team_id: "team-2" });

    bindAppSpy.mockClear();
    commitSidebarDrag(
      makeDrag(
        `${APP_PREFIX}b1`,
        {
          group: "app",
          groupKey: "tab:tab-coder",
          workspaceId: "ws-1",
          controllerTabId: "tab-coder",
          appScope: { kind: "tab", tab_id: "tab-coder" },
        },
        `${APP_SCOPE_DROP_PREFIX}general`,
        {
          group: "app-scope-drop",
          groupKey: "general",
          workspaceId: "ws-general",
          controllerTabId: null,
          targetScope: { kind: "general" },
        },
      ),
      handlers,
    );
    expect(bindAppSpy).toHaveBeenCalledWith("ws-general", "b1", null, { kind: "general" });

    const activeApp = {
      id: `${APP_PREFIX}b1`,
      data: {
        current: {
          group: "app",
          groupKey: "tab:tab-coder",
          workspaceId: "ws-1",
          controllerTabId: "tab-coder",
          appScope: { kind: "tab", tab_id: "tab-coder" },
        },
      },
    };
    const teamDropContainer = {
      id: `${APP_SCOPE_DROP_PREFIX}team:team-1`,
      disabled: false,
      data: {
        current: {
          group: "app-scope-drop",
          groupKey: "team:team-1",
          workspaceId: "ws-1",
          targetScope: { kind: "team", team_id: "team-1" },
        },
      },
    };
    const tabContainer = {
      id: `${TAB_PREFIX}tab-reviewer`,
      disabled: false,
      data: { current: { group: "team", groupKey: "team-1:1", workspaceId: "ws-1" } },
    };
    const rects = new Map([
      [teamDropContainer.id, { top: 0, bottom: 32 }],
      [tabContainer.id, { top: 80, bottom: 112 }],
    ]);
    const hitTeam = sameGroupCollision({
      active: activeApp,
      droppableContainers: [teamDropContainer, tabContainer],
      droppableRects: rects,
      pointerCoordinates: { x: 20, y: 16 },
    } as unknown as Parameters<typeof sameGroupCollision>[0]);
    expect(hitTeam.map((c) => c.id)).toEqual([`${APP_SCOPE_DROP_PREFIX}team:team-1`]);

    const hitTab = sameGroupCollision({
      active: activeApp,
      droppableContainers: [teamDropContainer, tabContainer],
      droppableRects: rects,
      pointerCoordinates: { x: 20, y: 96 },
    } as unknown as Parameters<typeof sameGroupCollision>[0]);
    expect(hitTab.map((c) => c.id)).toEqual([`${TAB_PREFIX}tab-reviewer`]);
  });
});

describe("WorkspaceAppView and isolated postMessage bridge", () => {
  it("preserves query params when appending revision to iframe URL", () => {
    expect(buildAppIframeUrl("http://127.0.0.1:43000/app?mode=dark", 3)).toBe(
      "http://127.0.0.1:43000/app?mode=dark&rev=3",
    );
    expect(buildAppIframeUrl("http://127.0.0.1:43000/app?rev=1#panel", 4)).toBe(
      "http://127.0.0.1:43000/app?rev=4#panel",
    );
  });

  it("enforces sandbox attributes, verifies event.source, forwards messages, debounces state, and binds/reloads/saves", async () => {
    vi.useFakeTimers();
    document.documentElement.dataset.ctTheme = "dark";
    document.documentElement.style.setProperty("--ct-bg", "#0d1117");
    document.documentElement.style.setProperty("--ct-accent", "#58a6ff");

    const setStateSpy = vi.fn(async () => undefined);
    const bindSpy = vi.fn(async (_appId: string, controllerTabId: string | null) =>
      makeActiveApp({ controller_tab_id: controllerTabId, controller_tab_title: controllerTabId ? "Coder" : null }),
    );
    const saveSpy = vi.fn(async () => makeActiveApp({ saved: true, slug: "sprite-studio" }));
    const reloadSpy = vi.fn(async () => makeActiveApp({ revision: 2 }));
    const invokeCalls: Array<{ cmd: string; args: Record<string, unknown> | undefined }> = [];

    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: [], saved: [] })),
      setState: setStateSpy,
      bind: bindSpy as WorkspaceAppsClient["bind"],
      save: saveSpy,
      reload: reloadSpy,
    });
    __setInvokeForTest(async (cmd, args) => {
      invokeCalls.push({ cmd, args });
      return { send_id: "s-1" } as never;
    });

    const app = makeActiveApp({ revision: 2, open_handles: ["checkin", "todo_done"] });
    const host = await renderNode(
      <WorkspaceAppView
        app={app}
        agentTabs={[
          { id: "tab-main", title: "Main" },
          { id: "tab-coder", title: "Coder" },
        ]}
      />,
    );

    const iframe = host.querySelector("iframe") as HTMLIFrameElement;
    expect(iframe).not.toBeNull();
    expect(iframe.getAttribute("sandbox")).toBe(
      "allow-scripts allow-same-origin allow-forms allow-downloads allow-pointer-lock allow-modals allow-popups allow-popups-to-escape-sandbox",
    );
    expect(iframe.getAttribute("allow")).toBe("autoplay; fullscreen; pointer-lock");
    expect(iframe.getAttribute("src")).toBe("http://127.0.0.1:45123/index.html?view=main&rev=2");

    const posted: Array<{ message: unknown; origin: string }> = [];
    const fakeFrameWindow = {
      postMessage: (message: unknown, origin: string) => {
        posted.push({ message, origin });
      },
    } as unknown as Window;
    Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeFrameWindow });

    await act(async () => {
      iframe.dispatchEvent(new Event("load"));
    });
    expect(posted.length).toBeGreaterThanOrEqual(1);
    expect(posted[posted.length - 1]).toEqual({
      origin: "http://127.0.0.1:45123",
      message: expect.objectContaining({
        protocol: "domios.app/1",
        type: "domios:init",
        appId: "app-1",
        title: "Sprite Studio",
        controllerTabId: "tab-main",
        openHandles: ["checkin", "todo_done"],
        theme: expect.objectContaining({
          mode: "dark",
          vars: expect.objectContaining({ "--ct-bg": "#0d1117", "--ct-accent": "#58a6ff" }),
        }),
      }),
    });

    const beforeForeign = posted.length;
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { protocol: "domios.app/1", type: "domios:send", text: "spoofed message" },
          source: {} as Window,
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { protocol: "domios.app/99", type: "domios:send", text: "wrong protocol version" },
          source: fakeFrameWindow, origin: "http://127.0.0.1:45123",
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "domios:state", state: { hacked: true } },
          source: {} as Window,
        }),
      );
    });
    vi.advanceTimersByTime(400);
    expect(invokeCalls).toEqual([]);
    expect(setStateSpy).not.toHaveBeenCalled();
    expect(posted.length).toBe(beforeForeign);

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { protocol: "domios.app/1", type: "domios:ready" },
          source: fakeFrameWindow, origin: "http://127.0.0.1:45123",
        }),
      );
    });
    expect(posted.length).toBe(beforeForeign + 1);

    await act(async () => {
      emitDaemonEvent("workspace-app-message", {
        app_id: "app-1",
        workspace_id: "ws-1",
        handle: "checkin",
        sender_tab_id: "tab-coder",
        sender_tab_title: "Coder",
        payload: { frame: 42 },
      });
      emitDaemonEvent("workspace-app-message", {
        app_id: "other-app",
        workspace_id: "ws-1",
        payload: { ignored: true },
      });
    });
    expect(posted[posted.length - 1]).toEqual({
      origin: "http://127.0.0.1:45123",
      message: {
        protocol: "domios.app/1",
        type: "domios:message",
        handle: "checkin",
        sender_tab_id: "tab-coder",
        sender_tab_title: "Coder",
        payload: { frame: 42 },
      },
    });

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { protocol: "domios.app/1", type: "domios:state", state: { zoom: 1 } },
          source: fakeFrameWindow, origin: "http://127.0.0.1:45123",
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "domios:state", state: { zoom: 2 } },
          source: fakeFrameWindow, origin: "http://127.0.0.1:45123",
        }),
      );
      vi.advanceTimersByTime(300);
    });
    expect(setStateSpy).toHaveBeenCalledTimes(1);
    expect(setStateSpy).toHaveBeenCalledWith("app-1", { zoom: 2 });

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { protocol: "domios.app/1", type: "domios:action", action: "export_sprite", payload: { format: "png" } },
          source: fakeFrameWindow, origin: "http://127.0.0.1:45123",
        }),
      );
      await Promise.resolve();
    });
    expect(invokeCalls).toEqual([
      {
        cmd: "chat_send_text",
        args: {
          tabId: "tab-main",
          text: '[App "Sprite Studio" (app-1) action: export_sprite]\n{"format":"png"}',
        },
      },
    ]);
    expect(host.querySelector('[data-testid="workspace-app-bridge-notice"]')?.textContent).toContain("Sent to Main");

    const bindTrigger = host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-bind-trigger"]');
    expect(bindTrigger?.getAttribute("aria-label")).toBe("Change agent");
    await act(async () => {
      bindTrigger?.click();
    });
    expect(document.querySelector('[role="menu"][aria-label="Connected agent"]')).not.toBeNull();
    const bindMenuItems = Array.from(document.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'));
    expect(bindMenuItems.some((btn) => btn.textContent?.includes("Disconnect agent"))).toBe(true);
    const coderItem = bindMenuItems.find((btn) => btn.textContent?.includes("Coder"));
    await act(async () => {
      coderItem?.click();
    });
    expect(bindSpy).toHaveBeenCalledWith("app-1", "tab-coder", undefined);

    const openMoreMenu = async () => {
      const moreBtn = host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-more-trigger"]')!;
      const EventCtor = typeof PointerEvent !== "undefined" ? PointerEvent : MouseEvent;
      await act(async () => {
        moreBtn.dispatchEvent(new EventCtor("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
      });
    };

    await openMoreMenu();
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="workspace-app-save-item"]')?.click();
    });
    const saveForm = document.querySelector('form[aria-label="Save app to workspace"]');
    await act(async () => {
      saveForm?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(saveSpy).toHaveBeenCalledWith("app-1", { title: "Sprite Studio", slug: "sprite-studio" });

    await openMoreMenu();
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="workspace-app-reload-item"]')?.click();
    });
    expect(reloadSpy).toHaveBeenCalledWith("app-1");

    await renderNode(
      <WorkspaceAppView
        app={makeActiveApp({ controller_tab_id: null, controller_tab_title: null })}
        agentTabs={[{ id: "tab-main", title: "Main" }]}
      />,
    );
    expect(host.querySelector('[data-testid="workspace-app-bind-trigger"]')).toBeNull();
    await openMoreMenu();
    expect(
      document.querySelector('[data-testid="workspace-app-agent-menu-item"]')?.textContent,
    ).toContain("Connect to an agent");
    const unboundIframe = host.querySelector("iframe") as HTMLIFrameElement;
    Object.defineProperty(unboundIframe, "contentWindow", { configurable: true, value: fakeFrameWindow });
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "domios:send", text: "please help" },
          source: fakeFrameWindow, origin: "http://127.0.0.1:45123",
        }),
      );
    });
    expect(invokeCalls.length).toBe(1);
    expect(host.querySelector('[data-testid="workspace-app-bridge-notice"]')?.textContent).toBe(
      "Bind an agent to send actions",
    );
  });

  it("rewrites remote Mesh peer apps to local isolated /mesh-apps/ origin and never targets remote localhost port", async () => {
    const remoteDirApp = makeActiveApp({
      app_id: "app_1234",
      source: { kind: "dir", path: "/work/game", entry: "dist/index.html" },
      serve_url: "http://127.0.0.1:49999/apps/app_1234/dist/index.html?view=scene", frame_url: "http://127.0.0.1:49999/apps/app_1234/dist/index.html?view=scene",
      revision: 3,
    });
    const remoteUrlApp = makeActiveApp({
      app_id: "app_5678",
      source: { kind: "url", url: "http://127.0.0.1:5173/editor?mode=3d" },
      serve_url: "http://127.0.0.1:5173/editor?mode=3d", frame_url: "http://127.0.0.1:5173/editor?mode=3d",
      revision: 2,
    });

    expect(resolveWorkspaceAppIframeUrl(remoteDirApp, "peer-blackstar", null)).toBeNull();
    expect(resolveWorkspaceAppIframeUrl(remoteDirApp, "peer-blackstar", "http://127.0.0.1:54321")).toEqual({
      frameUrl: "http://127.0.0.1:54321/mesh-apps/peer-blackstar/app_1234/dist/index.html?view=scene",
      iframeUrl: "http://127.0.0.1:54321/mesh-apps/peer-blackstar/app_1234/dist/index.html?view=scene&rev=3",
    });
    expect(resolveWorkspaceAppIframeUrl(remoteUrlApp, "peer-blackstar", "http://127.0.0.1:54321")).toEqual({
      frameUrl: "http://127.0.0.1:54321/mesh-apps/peer-blackstar/app_5678/editor?mode=3d",
      iframeUrl: "http://127.0.0.1:54321/mesh-apps/peer-blackstar/app_5678/editor?mode=3d&rev=2",
    });

    let resolveOrigin!: (origin: string) => void;
    const localOriginSpy = vi.fn(
      (_peerId: string, _appId: string, _frameId?: string) =>
        new Promise<string>((resolve) => {
          resolveOrigin = resolve;
        }),
    );
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: [], saved: [] })),
      localOrigin: localOriginSpy,
      releaseLocalOrigin: async () => undefined,
    });
    setRelayTarget("peer-blackstar", "BLACKSTAR");

    const host = await renderNode(
      <WorkspaceAppView
        app={remoteDirApp}
        agentTabs={[{ id: "tab-main", title: "Main" }]}
      />,
    );

    // Must NEVER mount an iframe pointed at the remote peer's 127.0.0.1:49999 before local origin resolves.
    expect(host.querySelector("iframe")).toBeNull();
    expect(localOriginSpy.mock.calls).toEqual([["peer-blackstar", remoteDirApp.app_id, expect.any(String)]]);

    await act(async () => {
      resolveOrigin("http://127.0.0.1:54321");
      await Promise.resolve();
    });

    const iframe = host.querySelector("iframe") as HTMLIFrameElement;
    expect(iframe).not.toBeNull();
    expect(iframe.getAttribute("src")).toBe(
      "http://127.0.0.1:54321/mesh-apps/peer-blackstar/app_1234/dist/index.html?view=scene&rev=3",
    );
    expect(iframe.getAttribute("src")).not.toContain("49999");

    const posted: Array<{ message: unknown; origin: string }> = [];
    const fakeFrameWindow = {
      postMessage: (message: unknown, origin: string) => {
        posted.push({ message, origin });
      },
    } as unknown as Window;
    Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeFrameWindow });

    await act(async () => {
      iframe.dispatchEvent(new Event("load"));
      emitDaemonEvent("workspace-app-message", {
        app_id: "app_1234",
        workspace_id: "ws-1",
        payload: { remote: true },
      });
    });

    expect(posted.length).toBeGreaterThanOrEqual(2);
    expect(posted.every((entry) => entry.origin === "http://127.0.0.1:54321")).toBe(true);
    expect(posted[posted.length - 1]).toEqual({
      origin: "http://127.0.0.1:54321",
      message: {
        protocol: "domios.app/1",
        type: "domios:message",
        handle: null,
        sender_tab_id: null,
        sender_tab_title: null,
        payload: { remote: true },
      },
    });
  });

  it("reloads mounted iframe in-place on workspace-app-updated revision bump without losing detached mode", async () => {
    const v1 = makeActiveApp({
      app_id: "app-hot-1",
      slug: "pc-monitor",
      saved: true,
      title: "PC Monitor v1",
      revision: 1,
      serve_url: "http://127.0.0.1:45123/apps/app-hot-1/index.html", frame_url: "http://127.0.0.1:45123/apps/app-hot-1/index.html",
    });
    const v2 = { ...v1, title: "PC Monitor v2", revision: 2 };
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: [v2], saved: [] })),
    });
    __seedAllAppsForTest({ active: [v1], saved: [] });

    const host = await renderNode(<DetachedAppWindow appId="app-hot-1" workspaceId="ws-1" />);
    const viewBefore = host.querySelector<HTMLElement>('[data-testid="workspace-app-view"]');
    const iframeBefore = host.querySelector<HTMLIFrameElement>("iframe");
    expect(viewBefore?.getAttribute("data-window-mode")).toBe("detached");
    expect(iframeBefore?.getAttribute("src")).toBe(
      "http://127.0.0.1:45123/apps/app-hot-1/index.html?rev=1",
    );

    await act(async () => {
      emitDaemonEvent("workspace-app-updated", {
        app_id: "app-hot-1",
        slug: "pc-monitor",
        workspace_id: "ws-1",
        revision: 2,
        instance: v2,
      });
      await Promise.resolve();
    });

    const viewAfter = host.querySelector<HTMLElement>('[data-testid="workspace-app-view"]');
    const iframeAfter = host.querySelector<HTMLIFrameElement>("iframe");
    expect(viewAfter).toBe(viewBefore);
    expect(viewAfter?.getAttribute("data-window-mode")).toBe("detached");
    expect(viewAfter?.textContent).toContain("PC Monitor v2");
    expect(iframeAfter).not.toBeNull();
    expect(iframeAfter).not.toBe(iframeBefore);
    expect(iframeAfter?.getAttribute("src")).toBe(
      "http://127.0.0.1:45123/apps/app-hot-1/index.html?rev=2",
    );
  });

  it("forwards all active --ct-* theme vars (including --ct-red) and data-ct-theme on mount and live theme updates", async () => {
    const root = document.documentElement;
    root.dataset.ctTheme = "dark";
    root.style.setProperty("--ct-bg", "#10141c");
    root.style.setProperty("--ct-fg", "#f1f5f9");
    root.style.setProperty("--ct-bg-elev", "#18202c");
    root.style.setProperty("--ct-red", "#ff7b72");
    root.style.setProperty("--ct-custom-token", "#38bdf8");

    const app = makeActiveApp({
      app_id: "app-theme-1",
      serve_url: "http://127.0.0.1:45123/apps/app-theme-1/index.html", frame_url: "http://127.0.0.1:45123/apps/app-theme-1/index.html",
    });
    const host = await renderNode(<WorkspaceAppView app={app} agentTabs={[]} />);
    const iframe = host.querySelector("iframe") as HTMLIFrameElement;
    const posted: Array<{ message: Record<string, unknown>; origin: string }> = [];
    const fakeFrameWindow = {
      postMessage: (message: unknown, origin: string) => {
        posted.push({ message: message as Record<string, unknown>, origin });
      },
    } as unknown as Window;
    Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeFrameWindow });

    await act(async () => {
      iframe.dispatchEvent(new Event("load"));
    });

    const mountThemeMsg = posted.find((entry) => entry.message.type === "theme");
    expect(mountThemeMsg).toEqual({
      origin: "http://127.0.0.1:45123",
      message: {
        protocol: "domios.app/1",
        type: "theme",
        theme: "dark",
        vars: expect.objectContaining({
          "--ct-bg": "#10141c",
          "--ct-fg": "#f1f5f9",
          "--ct-bg-elev": "#18202c",
          "--ct-red": "#ff7b72",
          "--ct-custom-token": "#38bdf8",
        }),
      },
    });
    const mountInitMsg = posted.find((entry) => entry.message.type === "domios:init");
    expect(mountInitMsg?.message.theme).toEqual({
      mode: "dark",
      vars: expect.objectContaining({
        "--ct-bg": "#10141c",
        "--ct-red": "#ff7b72",
      }),
    });

    const beforeSwitch = posted.length;
    await act(async () => {
      root.dataset.ctTheme = "light";
      root.style.setProperty("--ct-bg", "#ffffff");
      root.style.setProperty("--ct-fg", "#0f172a");
      root.style.setProperty("--ct-red", "#cf222e");
      await Promise.resolve();
    });

    const liveThemeMsg = posted.slice(beforeSwitch).find((entry) => entry.message.type === "theme");
    expect(liveThemeMsg).toEqual({
      origin: "http://127.0.0.1:45123",
      message: {
        protocol: "domios.app/1",
        type: "theme",
        theme: "light",
        vars: expect.objectContaining({
          "--ct-bg": "#ffffff",
          "--ct-fg": "#0f172a",
          "--ct-red": "#cf222e",
        }),
      },
    });
    const liveDomiosThemeMsg = posted.slice(beforeSwitch).find((entry) => entry.message.type === "domios:theme");
    expect(liveDomiosThemeMsg?.message.theme).toEqual({
      mode: "light",
      vars: expect.objectContaining({
        "--ct-bg": "#ffffff",
        "--ct-red": "#cf222e",
      }),
    });

    root.style.removeProperty("--ct-bg-elev");
    root.style.removeProperty("--ct-red");
    root.style.removeProperty("--ct-custom-token");
    delete root.dataset.ctTheme;
  });

  it("enforces host-side gesture gating and mesh refusal for domios:reveal at the message handler", async () => {
    const revealPathSpy = vi.fn(async (_appId: string, path: string) => ({
      ok: true as const,
      path: `/tmp/sprite-studio/${path}`,
    }));
    const nativeRevealCalls: string[] = [];
    const origWindow = nativeBridge.window;
    const origRevealFile = nativeBridge.revealFile;
    nativeBridge.window = {} as typeof nativeBridge.window;
    nativeBridge.revealFile = async (path: string) => {
      nativeRevealCalls.push(path);
    };

    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: [], saved: [] })),
      revealPath: revealPathSpy,
    });

    try {
      const app = makeActiveApp({ app_id: "app-reveal" });
      const host = await renderNode(<WorkspaceAppView app={app} agentTabs={[]} />);
      const iframe = host.querySelector("iframe") as HTMLIFrameElement;
      const posted: Array<{ message: Record<string, unknown>; origin: string }> = [];
      const fakeFrameWindow = {
        postMessage: (message: Record<string, unknown>, origin: string) => {
          posted.push({ message, origin });
        },
      } as unknown as Window;
      Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeFrameWindow });

      // 1. Without transient user activation (even with a forged flag from the iframe), reveal is refused.
      Object.defineProperty(navigator, "userActivation", { configurable: true, value: { isActive: false } });
      iframe.focus();
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: { protocol: "domios.app/1", type: "domios:reveal", id: 1, path: "clip.mp4", gesture: true },
            source: fakeFrameWindow, origin: "http://127.0.0.1:45123",
          }),
        );
        await Promise.resolve();
      });
      expect(posted.find((p) => p.message.type === "domios:reveal-result" && p.message.id === 1)?.message).toEqual({
        protocol: "domios.app/1",
        type: "domios:reveal-result",
        id: 1,
        ok: false,
        error: "gesture_required",
        message: "Show in folder requires a direct user gesture in the app",
      });
      expect(revealPathSpy).not.toHaveBeenCalled();
      expect(nativeRevealCalls).toEqual([]);

      // 2. With fresh activation and focused iframe, reveal is admitted and dispatched to OS file manager.
      Object.defineProperty(navigator, "userActivation", { configurable: true, value: { isActive: true } });
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: { protocol: "domios.app/1", type: "domios:reveal", id: 2, path: "clip.mp4" },
            source: fakeFrameWindow, origin: "http://127.0.0.1:45123",
          }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(revealPathSpy).toHaveBeenCalledWith("app-reveal", "clip.mp4");
      expect(nativeRevealCalls).toEqual(["/tmp/sprite-studio/clip.mp4"]);
      expect(posted.find((p) => p.message.type === "domios:reveal-result" && p.message.id === 2)?.message).toEqual({
        protocol: "domios.app/1",
        type: "domios:reveal-result",
        id: 2,
        ok: true,
      });

      // 3. Over remote Mesh view, reveal is refused with reveal_local_only.
      setRelayTarget("peer-remote", "Mac");
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: { protocol: "domios.app/1", type: "domios:reveal", id: 3, path: "clip.mp4" },
            source: fakeFrameWindow, origin: "http://127.0.0.1:45123",
          }),
        );
        await Promise.resolve();
      });
      expect(posted.find((p) => p.message.type === "domios:reveal-result" && p.message.id === 3)?.message).toEqual({
        protocol: "domios.app/1",
        type: "domios:reveal-result",
        id: 3,
        ok: false,
        error: "reveal_local_only",
        message: "Show in folder is only available on the local machine",
      });
    } finally {
      delete (navigator as { userActivation?: unknown }).userActivation;
      nativeBridge.window = origWindow;
      nativeBridge.revealFile = origRevealFile;
    }
  });
});
