import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import type { Tab, Workspace } from "../../lib/types";
import {
  __resetWorkspaceAppsStoreForTest,
  __seedAllAppsForTest,
  __seedWorkspaceAppsForTest,
  __setWorkspaceAppsClientForTest,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
} from "../../lib/workspaceApps";
import { appSidebarDragOutStore } from "../Sidebar/appSidebarDragOut";
import { SidebarDnd, type ReorderHandlers } from "../Sidebar/sortable";
import { WorkspaceAppAttachmentRow } from "./WorkspaceAppAttachmentRow";
import { inWindowAppDragCardStore } from "./WorkspaceAppDragCardOverlay";
import { WorkspaceAppHostLayer } from "./WorkspaceAppHostLayer";
import { ScopedAppsSidebarSection } from "./WorkspaceAppsSidebarList";
import { detachedAppDragStore } from "./detachedAppDragStore";
import {
  __setMainWindowMetricsOverrideForTest,
  resetMainWindowMetricsForTest,
} from "./mainWindowMetrics";
import { useAppScopeDrop } from "./useAppScopeDrop";
import {
  __setNativeAppWindowsAdapterForTest,
  DETACHED_APPS_STORAGE_KEY,
  type DetachedAppRedockEvent,
  type DetachedAppWindowClosedEvent,
  type DetachedAppWindowInfo,
  type NativeAppWindowsAdapter,
  type OpenWorkspaceAppWindowParams,
} from "./workspaceAppNativeWindows";
import { workspaceAppWindowStore } from "./workspaceAppWindowStore";
import { MAIN_LEAF, splitKeys } from "./splitTreeModel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeApp(overrides: Partial<ActiveAppInstance> = {}): ActiveAppInstance {
  return {
    app_id: "app-1",
    slug: "app-one",
    workspace_id: "ws-1",
    title: "Telemetry",
    description: "Metrics",
    icon: "layout",
    open_handles: [],
    saved: true,
    source: { kind: "dir", path: "/tmp/app-1" },
    serve_url: "http://127.0.0.1:45123/index.html", frame_url: "http://127.0.0.1:45123/index.html",
    controller_tab_id: null,
    controller_tab_title: null,
    scope: { kind: "general" },
    revision: 1,
    state: null,
    created_at: 1000,
    ...overrides,
  };
}

function makeWorkspace(id = "ws-1", name = "Atlas"): Workspace {
  return { id, name, tabs: ["tab-1"] } as unknown as Workspace;
}

function makeTab(id = "tab-1", title = "Dante"): Tab {
  return { id, title, agent_type: "claude" } as unknown as Tab;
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

function dispatchPointer(
  target: EventTarget,
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  init: { clientX: number; clientY: number; screenX?: number; screenY?: number; button?: number; shiftKey?: boolean },
) {
  const EventCtor = typeof PointerEvent !== "undefined" ? PointerEvent : MouseEvent;
  target.dispatchEvent(
    new EventCtor(type, {
      shiftKey: init.shiftKey ?? false,
      bubbles: true,
      cancelable: true,
      clientX: init.clientX,
      clientY: init.clientY,
      screenX: init.screenX ?? init.clientX,
      screenY: init.screenY ?? init.clientY,
      button: init.button ?? 0,
    }),
  );
}

function dispatchMouse(
  target: EventTarget,
  type: "mousedown" | "mousemove" | "mouseup",
  init: { clientX: number; clientY: number; screenX?: number; screenY?: number; button?: number },
) {
  target.dispatchEvent(
    new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: init.clientX,
      clientY: init.clientY,
      screenX: init.screenX ?? init.clientX,
      screenY: init.screenY ?? init.clientY,
      button: init.button ?? 0,
    }),
  );
}

function mockElementRect(
  el: HTMLElement,
  rect: { left: number; top: number; width: number; height: number },
) {
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    ...rect,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    x: rect.left,
    y: rect.top,
    toJSON: () => rect,
  } as DOMRect);
}

function createMockNativeAdapter() {
  const closedHandlers = new Set<(event: DetachedAppWindowClosedEvent) => void>();
  const openWindows = new Map<string, DetachedAppWindowInfo>();

  const adapter: NativeAppWindowsAdapter = {
    supported: true,
    openWindow: vi.fn(async (params: OpenWorkspaceAppWindowParams) => {
      const info: DetachedAppWindowInfo = {
        app_id: params.appId,
        x: params.x ?? 100,
        y: params.y ?? 100,
        width: params.width ?? 640,
        height: params.height ?? 480,
      };
      openWindows.set(params.appId, info);
      return info;
    }),
    focusWindow: vi.fn(async (appId: string) => openWindows.has(appId)),
    closeWindow: vi.fn(async (appId: string) => {
      const existed = openWindows.delete(appId);
      for (const handler of closedHandlers) handler({ app_id: appId });
      return existed;
    }),
    listWindows: vi.fn(async () => Array.from(openWindows.values())),
    emitRedock: vi.fn(async (_payload: DetachedAppRedockEvent) => {}),
    listenBounds: async () => () => {},
    listenClosed: async (handler) => {
      closedHandlers.add(handler);
      return () => closedHandlers.delete(handler);
    },
    listenRedock: async () => () => {},
    listenDrag: async () => () => {},
  };

  return { adapter, openWindows };
}

function makeReorderHandlers(overrides: Partial<ReorderHandlers> = {}): ReorderHandlers {
  return {
    reorderWorkspaces: vi.fn(),
    reorderTabs: vi.fn(),
    reorderDisplay: vi.fn(),
    reorderApps: vi.fn(),
    onBindApp: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  __resetWorkspaceAppsStoreForTest();
  workspaceAppWindowStore.reset();
  detachedAppDragStore.reset();
  inWindowAppDragCardStore.clear();
  appSidebarDragOutStore.clear();
  resetMainWindowMetricsForTest();
  localStorage.removeItem(DETACHED_APPS_STORAGE_KEY);
  __setNativeAppWindowsAdapterForTest(null);
  __setListenForTest(async () => () => {});
  __setInvokeForTest(async () => ({ ok: true }) as never);
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1280 });
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 800 });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await unmountNode();
  __resetWorkspaceAppsStoreForTest();
  workspaceAppWindowStore.reset();
  detachedAppDragStore.reset();
  inWindowAppDragCardStore.clear();
  appSidebarDragOutStore.clear();
  resetMainWindowMetricsForTest();
  localStorage.removeItem(DETACHED_APPS_STORAGE_KEY);
  __setNativeAppWindowsAdapterForTest(null);
  __setInvokeForTest(null);
  __setListenForTest(null);
});

describe("Chrome-style tear-off (maximized, full header, sidebar rows) and in-window sidebar morph", () => {
  it("arms at the screen edge when maximized, hides dock ghost, disarms on back-off, and commits tear-off on release", async () => {
    const mockNative = createMockNativeAdapter();
    __setNativeAppWindowsAdapterForTest(mockNative.adapter);
    __setMainWindowMetricsOverrideForTest(() => ({
      windowRect: { left: 0, top: 0, width: 1280, height: 800 },
      screenRect: { left: 0, top: 0, width: 1280, height: 800 },
      maximized: true,
    }));

    const app = makeApp({ app_id: "app-max", title: "Telemetry" });
    __seedAllAppsForTest({ active: [app], saved: [] });
    __seedWorkspaceAppsForTest("ws-1", { active: [app], saved: [] });
    workspaceAppWindowStore.setMode(app.app_id, "ws-1", "floating", { width: 1280, height: 800 });

    const host = await renderNode(
      <WorkspaceAppHostLayer
        mainView="workspace"
        navigationReady
        workspaces={[makeWorkspace()]}
        activeWorkspaceId="ws-1"
        tabs={{ "tab-1": makeTab() }}
        onActivateWorkspace={vi.fn()}
        onClearOverlays={vi.fn()}
      >
        <div>Chat</div>
      </WorkspaceAppHostLayer>,
    );
    const shell = host.querySelector<HTMLElement>('[data-testid="workspace-app-host-shell"]')!;
    mockElementRect(shell, { left: 260, top: 38, width: 1020, height: 762 });

    const surface = host.querySelector<HTMLElement>(`[data-testid="workspace-app-surface-${app.app_id}"]`)!;
    const header = host.querySelector<HTMLElement>('[data-testid="workspace-app-header"]')!;

    // Drag into right dock zone first -> dock ghost shows, not armed.
    await act(async () => {
      dispatchPointer(header, "pointerdown", { clientX: 820, clientY: 70 });
      dispatchPointer(window, "pointermove", { clientX: 1260, clientY: 220 });
    });
    expect(host.querySelector('[data-testid="workspace-app-snap-preview"]')?.getAttribute("data-snap-kind")).toBe(
      "dock",
    );
    expect(host.querySelector('[data-testid="workspace-app-snap-preview"]')?.getAttribute("data-dock-zone")).toBe(
      "right",
    );
    expect(surface.getAttribute("data-tear-off-armed")).toBeNull();
    expect(mockNative.adapter.openWindow).not.toHaveBeenCalled();

    // Push into <=4px right screen edge -> arms tear-off, hides dock ghost, does not detach until release.
    await act(async () => {
      dispatchPointer(window, "pointermove", { clientX: 1278, clientY: 220 });
    });
    expect(surface.getAttribute("data-tear-off-armed")).toBe("true");
    expect(host.querySelector('[data-testid="workspace-app-snap-preview"]')?.getAttribute("data-state")).toBe(
      "exiting",
    );
    expect(mockNative.adapter.openWindow).not.toHaveBeenCalled();

    // Back off out of 4px zone -> disarms and dock ghost returns.
    await act(async () => {
      dispatchPointer(window, "pointermove", { clientX: 1262, clientY: 220 });
    });
    expect(surface.getAttribute("data-tear-off-armed")).toBeNull();
    expect(host.querySelector('[data-testid="workspace-app-snap-preview"]')?.getAttribute("data-state")).toBe(
      "active",
    );

    // Push back to screen edge and release -> commits tear-off into detached OS window (no dragHandoff since released).
    await act(async () => {
      dispatchPointer(window, "pointermove", { clientX: 1279, clientY: 220 });
      dispatchPointer(window, "pointerup", { clientX: 1279, clientY: 220 });
      await Promise.resolve();
    });
    expect(mockNative.adapter.openWindow).toHaveBeenCalledWith(
      expect.objectContaining({ appId: app.app_id, workspaceId: "ws-1" }),
    );
    const armedCall = vi.mocked(mockNative.adapter.openWindow).mock.calls[0]?.[0];
    expect(armedCall?.dragHandoff).toBeUndefined();
    expect(workspaceAppWindowStore.isDetached(app.app_id)).toBe(true);
  });

  it("drags a full-mode app header past 8px to unsnap without storage writes and tears off past window bounds", async () => {
    const mockNative = createMockNativeAdapter();
    __setNativeAppWindowsAdapterForTest(mockNative.adapter);

    const app = makeApp({ app_id: "app-full", title: "Full App" });
    __seedAllAppsForTest({ active: [app], saved: [] });
    __seedWorkspaceAppsForTest("ws-1", { active: [app], saved: [] });
    workspaceAppsSelectionStore.openApp("ws-1", app.app_id);

    const host = await renderNode(
      <WorkspaceAppHostLayer
        mainView="workspace"
        navigationReady
        workspaces={[makeWorkspace()]}
        activeWorkspaceId="ws-1"
        tabs={{ "tab-1": makeTab() }}
        onActivateWorkspace={vi.fn()}
        onClearOverlays={vi.fn()}
      >
        <div>Chat</div>
      </WorkspaceAppHostLayer>,
    );
    const shell = host.querySelector<HTMLElement>('[data-testid="workspace-app-host-shell"]')!;
    mockElementRect(shell, { left: 260, top: 38, width: 1020, height: 762 });
    const surface = host.querySelector<HTMLElement>(`[data-testid="workspace-app-surface-${app.app_id}"]`)!;
    mockElementRect(surface, { left: 260, top: 38, width: 1020, height: 762 });

    const setItemSpy = vi.spyOn(localStorage, "setItem");
    const header = host.querySelector<HTMLElement>('[data-testid="workspace-app-header"]')!;

    // Small movement (< 8px) keeps full mode intact.
    await act(async () => {
      dispatchPointer(header, "pointerdown", { clientX: 500, clientY: 56 });
      dispatchPointer(window, "pointermove", { clientX: 504, clientY: 58 });
      dispatchPointer(window, "pointerup", { clientX: 504, clientY: 58 });
    });
    expect(workspaceAppWindowStore.get().entries[app.app_id]?.mode ?? "full").toBe("full");
    expect(setItemSpy).not.toHaveBeenCalled();

    // Dragging >= 8px unsnaps to floating (no storage write on move), then dragging past window tears off.
    await act(async () => {
      dispatchPointer(header, "pointerdown", { clientX: 500, clientY: 56 });
      dispatchPointer(window, "pointermove", { clientX: 640, clientY: 160 });
    });
    expect(workspaceAppWindowStore.get().entries[app.app_id]?.mode).toBe("floating");
    expect(header.getAttribute("data-dragging")).toBe("true");
    expect(setItemSpy).not.toHaveBeenCalled();

    await act(async () => {
      dispatchPointer(window, "pointermove", { clientX: 1340, clientY: 160 });
      await Promise.resolve();
    });
    expect(mockNative.adapter.openWindow).toHaveBeenCalledWith(
      expect.objectContaining({
        appId: app.app_id,
        workspaceId: "ws-1",
        dragHandoff: {
          grabOffsetX: expect.any(Number),
          grabOffsetY: 18,
        },
      }),
    );
    expect(workspaceAppWindowStore.isDetached(app.app_id)).toBe(true);
  });

  it("tears off sidebar General APPS rows and agent attachment rows when dragged past the sidebar and window/screen edge, while keeping normal reorder intact", async () => {
    const mockNative = createMockNativeAdapter();
    __setNativeAppWindowsAdapterForTest(mockNative.adapter);
    __setMainWindowMetricsOverrideForTest(() => ({
      windowRect: { left: 0, top: 0, width: 1280, height: 800 },
      screenRect: { left: 0, top: 0, width: 1280, height: 800 },
      maximized: true,
    }));

    const appGeneral1 = makeApp({ app_id: "app-gen-1", title: "Alpha" });
    const appGeneral2 = makeApp({ app_id: "app-gen-2", title: "Beta" });
    const appBound = makeApp({
      app_id: "app-bound-1",
      title: "Bound Tool",
      controller_tab_id: "tab-1",
      scope: { kind: "tab", tab_id: "tab-1" },
    });
    __seedAllAppsForTest({ active: [appGeneral1, appGeneral2, appBound], saved: [] });
    __seedWorkspaceAppsForTest("ws-1", { active: [appGeneral1, appGeneral2, appBound], saved: [] });
    const handlers = makeReorderHandlers();

    const host = await renderNode(
      <SidebarDnd handlers={handlers}>
        <div data-testid="sidebar">
          <ScopedAppsSidebarSection
            scope={{ kind: "general" }}
            workspaceId="ws-1"
            sectionLabel="General apps"
            active={[appGeneral1, appGeneral2]}
            saved={[]}
          />
          <WorkspaceAppAttachmentRow
            app={appBound}
            workspaceId="ws-1"
            isActive={false}
            insetPx={12}
            onOpen={vi.fn()}
            onClose={vi.fn()}
          />
        </div>
        <WorkspaceAppHostLayer
          mainView="workspace"
          navigationReady
          workspaces={[makeWorkspace()]}
          activeWorkspaceId="ws-1"
          tabs={{ "tab-1": makeTab() }}
          onActivateWorkspace={vi.fn()}
          onClearOverlays={vi.fn()}
        >
          <div>Chat</div>
        </WorkspaceAppHostLayer>
      </SidebarDnd>,
    );

    const sidebar = host.querySelector<HTMLElement>('[data-testid="sidebar"]')!;
    mockElementRect(sidebar, { left: 0, top: 0, width: 260, height: 800 });
    const shell = host.querySelector<HTMLElement>('[data-testid="workspace-app-host-shell"]')!;
    mockElementRect(shell, { left: 260, top: 38, width: 1020, height: 762 });

    const rowGen1 = host.querySelector<HTMLElement>('[data-dnd-id="app:app-gen-1"]')!;
    const rowGen2 = host.querySelector<HTMLElement>('[data-dnd-id="app:app-gen-2"]')!;
    const rowBound = host.querySelector<HTMLElement>('[data-dnd-id="app:app-bound-1"]')!;
    mockElementRect(rowGen1, { left: 12, top: 80, width: 236, height: 28 });
    mockElementRect(rowGen2, { left: 12, top: 112, width: 236, height: 28 });
    mockElementRect(rowBound, { left: 12, top: 180, width: 236, height: 28 });

    // 1. Normal vertical reorder inside sidebar still calls reorderApps and does NOT tear off.
    await act(async () => {
      dispatchMouse(rowGen1, "mousedown", { clientX: 80, clientY: 94 });
      dispatchMouse(document, "mousemove", { clientX: 80, clientY: 108 });
    });
    await act(async () => {
      dispatchMouse(document, "mousemove", { clientX: 80, clientY: 126 });
    });
    await act(async () => {
      dispatchMouse(document, "mouseup", { clientX: 80, clientY: 126 });
    });
    expect(handlers.reorderApps).toHaveBeenCalledWith(
      expect.objectContaining({ orderedAppIds: ["app-gen-2", "app-gen-1"] }),
    );
    expect(mockNative.adapter.openWindow).not.toHaveBeenCalled();

    // 2. Drag General APPS row past sidebar -> crossfades preview, arms at maximized right edge, tears off on release.
    await act(async () => {
      dispatchMouse(rowGen1, "mousedown", { clientX: 80, clientY: 94 });
      dispatchMouse(document, "mousemove", { clientX: 110, clientY: 94 });
    });
    await act(async () => {
      dispatchMouse(document, "mousemove", { clientX: 320, clientY: 200 });
    });
    const preview = document.querySelector<HTMLElement>('[data-testid="app-drag-crossfade-preview"]');
    expect(preview).not.toBeNull();
    expect(preview?.getAttribute("data-detached")).toBe("true");
    expect(preview?.getAttribute("data-tear-off-armed")).toBeNull();

    await act(async () => {
      dispatchMouse(document, "mousemove", { clientX: 1278, clientY: 200 });
    });
    expect(preview?.getAttribute("data-tear-off-armed")).toBe("true");
    expect(mockNative.adapter.openWindow).not.toHaveBeenCalled();

    await act(async () => {
      dispatchMouse(document, "mouseup", { clientX: 1278, clientY: 200 });
      await Promise.resolve();
    });
    expect(mockNative.adapter.openWindow).toHaveBeenCalledWith(
      expect.objectContaining({ appId: appGeneral1.app_id, workspaceId: "ws-1" }),
    );
    expect(workspaceAppWindowStore.isDetached(appGeneral1.app_id)).toBe(true);

    // 3. Drag agent attachment row past sidebar and past window bounds -> immediate tear-off.
    await act(async () => {
      dispatchMouse(rowBound, "mousedown", { clientX: 80, clientY: 194 });
      dispatchMouse(document, "mousemove", { clientX: 110, clientY: 194 });
    });
    await act(async () => {
      dispatchMouse(document, "mousemove", { clientX: 360, clientY: 220 });
      dispatchMouse(document, "mousemove", { clientX: 1330, clientY: 220 });
    });
    await act(async () => {
      dispatchMouse(document, "mouseup", { clientX: 1330, clientY: 220 });
      await Promise.resolve();
    });
    expect(mockNative.adapter.openWindow).toHaveBeenCalledWith(
      expect.objectContaining({ appId: appBound.app_id, workspaceId: "ws-1" }),
    );
    expect(workspaceAppWindowStore.isDetached(appBound.app_id)).toBe(true);
  });

  it("morphs an in-window floating app into a drag card over sidebar owners, ignores same-scope, binds on drop, restores pre-drag rect, and marks row arrival", async () => {
    const app = makeApp({
      app_id: "app-morph",
      title: "Inspector",
      scope: { kind: "general" },
    });
    const reboundApp: ActiveAppInstance = {
      ...app,
      scope: { kind: "team", team_id: "team-1" },
    };
    let liveApps: ActiveAppInstance[] = [app];
    const bindSpy = vi.fn(async () => {
      liveApps = [reboundApp];
      return reboundApp;
    });
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: liveApps, saved: [] })),
      bind: bindSpy,
    });
    __seedAllAppsForTest({ active: [app], saved: [] });
    __seedWorkspaceAppsForTest("ws-1", { active: [app], saved: [] });
    workspaceAppWindowStore.setMode(app.app_id, "ws-1", "floating", { width: 1280, height: 800 });
    workspaceAppWindowStore.updateFloatingRect(
      app.app_id,
      { x: 520, y: 140, width: 460, height: 400 },
      { width: 1280, height: 800 },
      { persist: false },
    );

    const GeneralDropZone = () => {
      const dropProps = useAppScopeDrop({ kind: "general" }, "ws-1");
      return (
        <div {...dropProps} data-testid="general-drop-zone">
          General
        </div>
      );
    };
    const TeamDropZone = () => {
      const dropProps = useAppScopeDrop({ kind: "team", team_id: "team-1" }, "ws-1");
      return (
        <div {...dropProps} data-testid="team-drop-zone">
          Team One
        </div>
      );
    };

    const host = await renderNode(
      <>
        <GeneralDropZone />
        <TeamDropZone />
        <ScopedAppsSidebarSection
          scope={{ kind: "team", team_id: "team-1" }}
          workspaceId="ws-1"
          sectionLabel="Team One apps"
        />
        <WorkspaceAppHostLayer
          mainView="workspace"
          navigationReady
          workspaces={[makeWorkspace()]}
          activeWorkspaceId="ws-1"
          tabs={{ "tab-1": makeTab() }}
          onActivateWorkspace={vi.fn()}
          onClearOverlays={vi.fn()}
        >
          <div>Chat</div>
        </WorkspaceAppHostLayer>
      </>,
    );

    const shell = host.querySelector<HTMLElement>('[data-testid="workspace-app-host-shell"]')!;
    mockElementRect(shell, { left: 260, top: 38, width: 1020, height: 762 });
    const generalZone = host.querySelector<HTMLElement>('[data-testid="general-drop-zone"]')!;
    mockElementRect(generalZone, { left: 0, top: 40, width: 240, height: 60 });
    const teamZone = host.querySelector<HTMLElement>('[data-testid="team-drop-zone"]')!;
    mockElementRect(teamZone, { left: 0, top: 120, width: 240, height: 60 });

    const surface = host.querySelector<HTMLElement>(`[data-testid="workspace-app-surface-${app.app_id}"]`)!;
    const header = host.querySelector<HTMLElement>('[data-testid="workspace-app-header"]')!;

    // Drag into sidebar over same-scope (General): foreign Team lights "ready", same-scope General stays quiet, surface morphs into card.
    await act(async () => {
      dispatchPointer(header, "pointerdown", { clientX: 600, clientY: 156 });
      dispatchPointer(window, "pointermove", { clientX: 120, clientY: 70 });
    });
    expect(surface.getAttribute("data-morph-card")).toBe("true");
    expect(host.querySelector('[data-testid="workspace-app-drag-card-overlay"]')).not.toBeNull();
    expect(generalZone.hasAttribute("data-app-card-target")).toBe(false);
    expect(teamZone.getAttribute("data-app-card-target")).toBe("ready");

    // Drag back out into content area: card hides and surface restores without resizing.
    await act(async () => {
      dispatchPointer(window, "pointermove", { clientX: 620, clientY: 200 });
    });
    expect(surface.getAttribute("data-morph-card")).toBeNull();
    expect(teamZone.hasAttribute("data-app-card-target")).toBe(false);

    // Drag over Team owner -> Team lights "over", card reappears.
    await act(async () => {
      dispatchPointer(window, "pointermove", { clientX: 120, clientY: 150 });
    });
    expect(surface.getAttribute("data-morph-card")).toBe("true");
    expect(teamZone.getAttribute("data-app-card-target")).toBe("over");

    // Release on Team owner -> binds to Team, restores pre-drag floating rect inside shell, plays arrival marker.
    await act(async () => {
      dispatchPointer(window, "pointerup", { clientX: 120, clientY: 150 });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(bindSpy).toHaveBeenCalledWith(app.app_id, null, { kind: "team", team_id: "team-1" });
    expect(workspaceAppWindowStore.get().entries[app.app_id]?.floating).toMatchObject({
      x: 520,
      y: 140,
      width: 460,
      height: 400,
    });
    expect(surface.getAttribute("data-morph-restore")).toBe("true");
    expect(teamZone.hasAttribute("data-app-card-target")).toBe(false);
    const arrivedRow = host.querySelector<HTMLElement>(`.scoped-app-row[data-app-id="${app.app_id}"]`);
    expect(arrivedRow?.getAttribute("data-app-arrived")).toBe(app.app_id);
  });

  it("shields iframes immediately on full-mode title press, arms at the maximized screen edge, and tears off on release", async () => {
    const mockNative = createMockNativeAdapter();
    __setNativeAppWindowsAdapterForTest(mockNative.adapter);
    __setMainWindowMetricsOverrideForTest(() => ({
      windowRect: { left: 0, top: 0, width: 1280, height: 800 },
      screenRect: { left: 0, top: 0, width: 1280, height: 800 },
      maximized: true,
    }));

    const app = makeApp({ app_id: "app-full-max", title: "Full R3" });
    __seedAllAppsForTest({ active: [app], saved: [] });
    __seedWorkspaceAppsForTest("ws-1", { active: [app], saved: [] });
    workspaceAppsSelectionStore.openApp("ws-1", app.app_id);

    const host = await renderNode(
      <WorkspaceAppHostLayer
        mainView="workspace"
        navigationReady
        workspaces={[makeWorkspace()]}
        activeWorkspaceId="ws-1"
        tabs={{ "tab-1": makeTab() }}
        onActivateWorkspace={vi.fn()}
        onClearOverlays={vi.fn()}
      >
        <div>Chat</div>
      </WorkspaceAppHostLayer>,
    );
    const shell = host.querySelector<HTMLElement>('[data-testid="workspace-app-host-shell"]')!;
    mockElementRect(shell, { left: 260, top: 38, width: 1020, height: 762 });
    const surface = host.querySelector<HTMLElement>(`[data-testid="workspace-app-surface-${app.app_id}"]`)!;
    mockElementRect(surface, { left: 260, top: 38, width: 1020, height: 762 });
    const title = host.querySelector<HTMLElement>(".workspace-app-header-title")!;
    const iframe = host.querySelector<HTMLIFrameElement>("iframe.workspace-app-iframe")!;

    // Plain click on title activates shield immediately on pointerdown and clears it on pointerup without unsnapping.
    await act(async () => {
      dispatchPointer(title, "pointerdown", { clientX: 330, clientY: 52 });
      expect(document.documentElement.dataset.surfacePointerShield).toBe("true");
    });
    expect(iframe.classList.contains("is-pointer-shielded")).toBe(true);
    await act(async () => {
      dispatchPointer(window, "pointerup", { clientX: 332, clientY: 53 });
    });
    expect(document.documentElement.dataset.surfacePointerShield).toBeUndefined();
    expect(iframe.classList.contains("is-pointer-shielded")).toBe(false);
    expect(workspaceAppWindowStore.get().entries[app.app_id]?.mode ?? "full").toBe("full");

    // Dragging from title straight down/right past 8px unsnaps (surviving mid-drag lostpointercapture while held), arms at maximized screen edge, and tears off on release.
    const header = host.querySelector<HTMLElement>('[data-testid="workspace-app-header"]')!;
    await act(async () => {
      dispatchPointer(title, "pointerdown", { clientX: 330, clientY: 52 });
      expect(document.documentElement.dataset.surfacePointerShield).toBe("true");
      header.dispatchEvent(
        new PointerEvent("lostpointercapture", {
          bubbles: true,
          buttons: 1,
          pointerType: "mouse",
          clientX: 360,
          clientY: 60,
        }),
      );
      dispatchPointer(window, "pointermove", { clientX: 435, clientY: 85 });
    });
    expect(workspaceAppWindowStore.get().entries[app.app_id]?.mode).toBe("floating");
    expect(surface.getAttribute("data-dragging")).toBe("true");

    await act(async () => {
      dispatchPointer(window, "pointermove", { clientX: 1262, clientY: 320 });
      dispatchPointer(window, "pointermove", { clientX: 1279, clientY: 320 });
    });
    expect(surface.getAttribute("data-tear-off-armed")).toBe("true");
    expect(host.querySelector('[data-testid="workspace-app-snap-preview"]')?.getAttribute("data-state")).not.toBe(
      "active",
    );
    expect(mockNative.adapter.openWindow).not.toHaveBeenCalled();

    await act(async () => {
      dispatchPointer(window, "pointerup", { clientX: 1279, clientY: 320 });
      await Promise.resolve();
    });
    expect(mockNative.adapter.openWindow).toHaveBeenCalledWith(
      expect.objectContaining({ appId: app.app_id, workspaceId: "ws-1" }),
    );
    expect(workspaceAppWindowStore.isDetached(app.app_id)).toBe(true);
    expect(document.documentElement.dataset.surfacePointerShield).toBeUndefined();
  });

  it("previews a split while an app is dragged over the main area and splits it on drop", async () => {
    const app = makeApp({ app_id: "app-split", title: "Split Me" });
    __seedAllAppsForTest({ active: [app], saved: [] });
    __seedWorkspaceAppsForTest("ws-1", { active: [app], saved: [] });
    workspaceAppWindowStore.dockApp(app.app_id, "ws-1", "right", { viewport: { width: 1280, height: 800 } });

    const host = await renderNode(
      <WorkspaceAppHostLayer
        mainView="workspace"
        navigationReady
        workspaces={[makeWorkspace()]}
        activeWorkspaceId="ws-1"
        tabs={{ "tab-1": makeTab() }}
        onActivateWorkspace={vi.fn()}
        onClearOverlays={vi.fn()}
      >
        <div>Chat</div>
      </WorkspaceAppHostLayer>,
    );
    mockElementRect(host.querySelector<HTMLElement>('[data-testid="workspace-app-host-shell"]')!, {
      left: 260, top: 38, width: 1020, height: 762,
    });
    const title = host.querySelector<HTMLElement>(".workspace-app-header-title")!;

    await act(async () => {
      dispatchPointer(title, "pointerdown", { clientX: 890, clientY: 54 });
      dispatchPointer(window, "pointermove", { clientX: 700, clientY: 220 });
      dispatchPointer(window, "pointermove", { clientX: 400, clientY: 420 });
    });
    const preview = host.querySelector('[data-testid="workspace-app-snap-preview"]');
    expect(preview?.getAttribute("data-snap-kind")).toBe("split");

    await act(async () => {
      dispatchPointer(window, "pointerup", { clientX: 400, clientY: 420 });
    });
    expect(splitKeys(workspaceAppWindowStore.get().zones.split)).toEqual([app.app_id, MAIN_LEAF]);
    expect(host.querySelector('[role="separator"][aria-label="Resize split panes 1"]')).not.toBeNull();
  });

  it("shields iframes on docked header press and reliably unsnaps docked apps to floating even when grabbed near the right edge", async () => {
    const app = makeApp({ app_id: "app-dock-unsnap", title: "Float R3" });
    __seedAllAppsForTest({ active: [app], saved: [] });
    __seedWorkspaceAppsForTest("ws-1", { active: [app], saved: [] });
    workspaceAppWindowStore.dockApp(app.app_id, "ws-1", "right", { viewport: { width: 1280, height: 800 } });

    const host = await renderNode(
      <WorkspaceAppHostLayer
        mainView="workspace"
        navigationReady
        workspaces={[makeWorkspace()]}
        activeWorkspaceId="ws-1"
        tabs={{ "tab-1": makeTab() }}
        onActivateWorkspace={vi.fn()}
        onClearOverlays={vi.fn()}
      >
        <div>Chat</div>
      </WorkspaceAppHostLayer>,
    );
    const shell = host.querySelector<HTMLElement>('[data-testid="workspace-app-host-shell"]')!;
    mockElementRect(shell, { left: 260, top: 38, width: 1020, height: 762 });
    const surface = host.querySelector<HTMLElement>(`[data-testid="workspace-app-surface-${app.app_id}"]`)!;
    mockElementRect(surface, { left: 840, top: 38, width: 440, height: 762 });
    const header = host.querySelector<HTMLElement>('[data-testid="workspace-app-header"]')!;
    const title = host.querySelector<HTMLElement>(".workspace-app-header-title")!;
    const iframe = host.querySelector<HTMLIFrameElement>("iframe.workspace-app-iframe")!;

    // 1. Grab title and Shift-drag diagonally down-left over iframe -> unsnaps to floating and clears shield on release.
    await act(async () => {
      dispatchPointer(title, "pointerdown", { clientX: 890, clientY: 54 });
      expect(document.documentElement.dataset.surfacePointerShield).toBe("true");
      dispatchPointer(window, "pointermove", { clientX: 870, clientY: 94, shiftKey: true });
      dispatchPointer(window, "pointermove", { clientX: 700, clientY: 220, shiftKey: true });
    });
    expect(iframe.classList.contains("is-pointer-shielded")).toBe(true);
    expect(workspaceAppWindowStore.get().entries[app.app_id]?.mode).toBe("floating");
    await act(async () => {
      dispatchPointer(window, "pointerup", { clientX: 700, clientY: 220, shiftKey: true });
    });
    expect(workspaceAppWindowStore.get().entries[app.app_id]?.mode).toBe("floating");
    expect(document.documentElement.dataset.surfacePointerShield).toBeUndefined();

    // 2. Re-dock, grab near the right edge, Shift-drag left out of the dock band (still inside the column) -> stays floating.
    await act(async () => {
      workspaceAppWindowStore.dockApp(app.app_id, "ws-1", "right", { viewport: { width: 1280, height: 800 } });
    });
    expect(workspaceAppWindowStore.get().entries[app.app_id]?.mode).toBe("docked");
    await act(async () => {
      dispatchPointer(header, "pointerdown", { clientX: 1240, clientY: 54 });
      dispatchPointer(window, "pointermove", { clientX: 1226, clientY: 60, shiftKey: true });
      dispatchPointer(window, "pointermove", { clientX: 1020, clientY: 200, shiftKey: true });
      dispatchPointer(window, "pointerup", { clientX: 1020, clientY: 200, shiftKey: true });
    });
    expect(workspaceAppWindowStore.get().entries[app.app_id]?.mode).toBe("floating");
    expect(document.documentElement.dataset.surfacePointerShield).toBeUndefined();
  });
});
