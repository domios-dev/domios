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
  useWorkspaceAppsSelection,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
} from "../../lib/workspaceApps";
import { WorkspaceAppAttachmentRow } from "./WorkspaceAppAttachmentRow";
import { WorkspaceAppHostLayer } from "./WorkspaceAppHostLayer";
import { ScopedAppsSidebarSection } from "./WorkspaceAppsSidebarList";
import { detachedAppDragStore } from "./detachedAppDragStore";
import { surfaceDragOverlayStore } from "./surfaceHostContext";
import { useAppScopeDrop } from "./useAppScopeDrop";
import { sameGroupCollision } from "../Sidebar/sortable";
import {
  __setNativeAppWindowsAdapterForTest,
  DETACHED_APPS_STORAGE_KEY,
  type DetachedAppRedockEvent,
  type DetachedAppWindowClosedEvent,
  type DetachedAppWindowDragEvent,
  type DetachedAppWindowInfo,
  type NativeAppWindowsAdapter,
  type OpenWorkspaceAppWindowParams,
} from "./workspaceAppNativeWindows";
import {
  DOCK_LAYOUT_STORAGE_KEY,
  workspaceAppWindowStore,
} from "./workspaceAppWindowStore";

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
    serve_url: "http://127.0.0.1:45123/index.html",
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
  init: { clientX: number; clientY: number; button?: number },
) {
  const EventCtor = typeof PointerEvent !== "undefined" ? PointerEvent : MouseEvent;
  target.dispatchEvent(
    new EventCtor(type, {
      bubbles: true,
      cancelable: true,
      clientX: init.clientX,
      clientY: init.clientY,
      button: init.button ?? 0,
    }),
  );
}

function mockShellRect(host: HTMLElement, rect: { left: number; top: number; width: number; height: number }) {
  const shell = host.querySelector<HTMLElement>('[data-testid="workspace-app-host-shell"]');
  if (!shell) throw new Error("missing shell");
  vi.spyOn(shell, "getBoundingClientRect").mockReturnValue({
    ...rect,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    x: rect.left,
    y: rect.top,
    toJSON: () => rect,
  } as DOMRect);
  return shell;
}

function createMockNativeDragAdapter() {
  const boundsHandlers = new Set<(info: DetachedAppWindowInfo) => void>();
  const dragHandlers = new Set<(event: DetachedAppWindowDragEvent) => void>();
  const closedHandlers = new Set<(event: DetachedAppWindowClosedEvent) => void>();
  const openWindows = new Map<string, DetachedAppWindowInfo>();

  const closeWindow = vi.fn(async (appId: string) => {
    const existed = openWindows.delete(appId);
    for (const handler of closedHandlers) handler({ app_id: appId });
    return existed;
  });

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
    closeWindow,
    listWindows: vi.fn(async () => Array.from(openWindows.values())),
    emitRedock: vi.fn(async (_payload: DetachedAppRedockEvent) => {}),
    listenBounds: async (handler) => {
      boundsHandlers.add(handler);
      return () => {
        boundsHandlers.delete(handler);
      };
    },
    listenClosed: async (handler) => {
      closedHandlers.add(handler);
      return () => {
        closedHandlers.delete(handler);
      };
    },
    listenRedock: async () => () => {},
    listenDrag: async (handler) => {
      dragHandlers.add(handler);
      return () => {
        dragHandlers.delete(handler);
      };
    },
  };

  return {
    adapter,
    openWindows,
    closeWindow,
    fireBounds: (info: DetachedAppWindowInfo) => {
      for (const handler of boundsHandlers) handler(info);
    },
    fireDrag: (event: DetachedAppWindowDragEvent) => {
      for (const handler of dragHandlers) handler(event);
    },
  };
}

beforeEach(() => {
  __resetWorkspaceAppsStoreForTest();
  workspaceAppWindowStore.reset();
  detachedAppDragStore.reset();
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
  localStorage.removeItem(DETACHED_APPS_STORAGE_KEY);
  __setNativeAppWindowsAdapterForTest(null);
  __setInvokeForTest(null);
  __setListenForTest(null);
});

describe("WorkspaceAppHostLayer magnetic edge snap, zero-write pointermove, focus highlight, persistence & detached snap-back", () => {
  it("shows a label-free flush ghost near the left shell edge, sticks flush on release without storage writes on pointermove, and stays flush on resize", async () => {
    const app = makeApp();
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
    mockShellRect(host, { left: 260, top: 38, width: 1020, height: 762 });

    const setItemSpy = vi.spyOn(localStorage, "setItem");
    const header = host.querySelector<HTMLElement>('[data-testid="workspace-app-header"]')!;

    await act(async () => {
      dispatchPointer(header, "pointerdown", { clientX: 820, clientY: 70 });
      dispatchPointer(window, "pointermove", { clientX: 500, clientY: 220 });
      dispatchPointer(window, "pointermove", { clientX: 270, clientY: 220 });
    });

    // Red line: ZERO localStorage writes on pointermove!
    expect(setItemSpy).not.toHaveBeenCalled();

    const ghost = host.querySelector<HTMLElement>('[data-testid="workspace-app-snap-preview"]');
    expect(ghost).not.toBeNull();
    expect(ghost?.textContent).toBe("");
    expect(ghost?.getAttribute("data-snap-kind")).toBe("stick");
    expect(ghost?.getAttribute("data-snap-edge")).toBe("left");
    expect(ghost?.style.left).toBe("260px");
    expect(ghost?.style.borderRadius).toBe("0px 12px 12px 0px");

    await act(async () => {
      dispatchPointer(window, "pointerup", { clientX: 270, clientY: 220 });
    });

    // Persists on drag end with exact flush rect and edge anchor.
    expect(setItemSpy).toHaveBeenCalled();
    const entry = workspaceAppWindowStore.get().entries[app.app_id];
    expect(entry.mode).toBe("floating");
    expect(entry.edgeAnchor).toBe("left");
    expect(entry.floating.x).toBe(260);
    expect(host.querySelector('[data-testid="workspace-app-snap-preview"]')).toBeNull();
    expect(
      host.querySelector(`[data-testid="workspace-app-surface-${app.app_id}"]`)?.getAttribute("data-edge-anchor"),
    ).toBe("left");

    // Viewport/shell resize keeps the window flush to the updated left edge.
    mockShellRect(host, { left: 220, top: 38, width: 1180, height: 862 });
    await act(async () => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(workspaceAppWindowStore.get().entries[app.app_id].floating.x).toBe(220);

    // Dragging away from the edge clears the anchor.
    await act(async () => {
      dispatchPointer(header, "pointerdown", { clientX: 320, clientY: 230 });
      dispatchPointer(window, "pointermove", { clientX: 680, clientY: 260 });
      dispatchPointer(window, "pointerup", { clientX: 680, clientY: 260 });
    });
    expect(workspaceAppWindowStore.get().entries[app.app_id].edgeAnchor).toBeNull();
  });

  it("focuses floating and docked panes from sidebar & Apps card without changing mode, clears one-shot highlight only on animationend, and ignores plain pane clicks", async () => {
    const appFloat = makeApp({ app_id: "app-float", title: "Float App" });
    const appFront = makeApp({ app_id: "app-front", title: "Front App" });
    __seedAllAppsForTest({ active: [appFloat, appFront], saved: [] });
    __seedWorkspaceAppsForTest("ws-1", { active: [appFloat, appFront], saved: [] });
    workspaceAppWindowStore.setMode(appFloat.app_id, "ws-1", "floating", { width: 1280, height: 800 });
    workspaceAppWindowStore.setMode(appFront.app_id, "ws-1", "floating", { width: 1280, height: 800 });
    expect(workspaceAppWindowStore.get().entries[appFront.app_id].floating.zIndex).toBeGreaterThan(
      workspaceAppWindowStore.get().entries[appFloat.app_id].floating.zIndex,
    );

    const Harness = ({ tick }: { tick: number }) => {
      useWorkspaceAppsSelection();
      return (
        <div data-tick={tick}>
          <ScopedAppsSidebarSection
            scope={{ kind: "general" }}
            workspaceId="ws-1"
            sectionLabel="General apps"
            active={[appFloat, appFront]}
            saved={[]}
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
        </div>
      );
    };

    const host = await renderNode(<Harness tick={0} />);
    const floatSurface = host.querySelector<HTMLElement>(`[data-testid="workspace-app-surface-${appFloat.app_id}"]`)!;

    // Plain click inside floating pane brings to front WITHOUT highlight ring.
    await act(async () => {
      dispatchPointer(floatSurface, "pointerdown", { clientX: 500, clientY: 200 });
    });
    expect(floatSurface.getAttribute("data-app-focus-highlight")).toBeNull();

    // Put appFront back on top, then activate appFloat from sidebar row.
    await act(async () => {
      workspaceAppWindowStore.bringToFront(appFront.app_id);
    });
    const rowBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Float App, running"]')!;
    await act(async () => {
      rowBtn.click();
    });

    expect(workspaceAppWindowStore.get().entries[appFloat.app_id].mode).toBe("floating");
    expect(workspaceAppWindowStore.get().entries[appFloat.app_id].floating.zIndex).toBeGreaterThan(
      workspaceAppWindowStore.get().entries[appFront.app_id].floating.zIndex,
    );
    // Focusing a floating app leaves the main page selection alone, so the row is not "current".
    expect(rowBtn.getAttribute("aria-current")).toBeNull();
    expect(floatSurface.getAttribute("data-app-focus-highlight")).toBe("true");

    // Plain re-render MUST NOT clear the highlight.
    await renderNode(<Harness tick={1} />);
    expect(floatSurface.getAttribute("data-app-focus-highlight")).toBe("true");

    // animationend clears the one-shot highlight cleanly.
    await act(async () => {
      floatSurface.dispatchEvent(new Event("animationend"));
    });
    expect(floatSurface.getAttribute("data-app-focus-highlight")).toBeNull();

    // Re-activating via Store Apps card / openApp also keeps mode floating and replays highlight.
    await act(async () => {
      workspaceAppsSelectionStore.openApp("ws-1", appFloat.app_id);
    });
    expect(workspaceAppWindowStore.get().entries[appFloat.app_id].mode).toBe("floating");
    expect(floatSurface.getAttribute("data-app-focus-highlight")).toBe("true");
  });

  it("restores persisted floating layout and never prunes against an initial empty feed", async () => {
    const restoredApp = makeApp({ app_id: "app-restored", title: "Restored" });
    localStorage.setItem(
      DOCK_LAYOUT_STORAGE_KEY,
      JSON.stringify({
        version: 3,
        byWorkspace: {},
        entries: [
          {
            appId: restoredApp.app_id,
            workspaceId: "ws-1",
            mode: "floating",
            floating: { x: 260, y: 120, width: 460, height: 380 },
            edgeAnchor: "left",
            updatedAt: 5000,
          },
          {
            appId: "app-gone",
            workspaceId: "ws-1",
            mode: "floating",
            floating: { x: 400, y: 120, width: 460, height: 380 },
            edgeAnchor: null,
            updatedAt: 4000,
          },
        ],
      }),
    );
    workspaceAppWindowStore.rehydrateFromStorage({ width: 1280, height: 800 });
    expect(workspaceAppWindowStore.get().entries[restoredApp.app_id]).toMatchObject({
      mode: "floating",
      edgeAnchor: "left",
    });

    // Seed an empty loaded feed first -> must NOT wipe restored layout!
    __seedAllAppsForTest({ active: [], saved: [] });
    __seedWorkspaceAppsForTest("ws-1", { active: [], saved: [] });

    await renderNode(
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
    expect(workspaceAppWindowStore.get().entries[restoredApp.app_id]).toBeDefined();
    expect(workspaceAppWindowStore.get().entries["app-gone"]).toBeDefined();

    // Once the feed including the restored app loads -> keeps restored app and prunes stale app-gone.
    await act(async () => {
      __seedAllAppsForTest({ active: [restoredApp], saved: [] });
      __seedWorkspaceAppsForTest("ws-1", { active: [restoredApp], saved: [] });
      await Promise.resolve();
    });
    expect(workspaceAppWindowStore.get().entries[restoredApp.app_id]).toMatchObject({
      mode: "floating",
      edgeAnchor: "left",
    });
    expect(workspaceAppWindowStore.get().entries["app-gone"]).toBeUndefined();
  });

  it("snaps native detached OS windows back into Domios edges with the same label-free ghost and keeps detached when dragged away", async () => {
    const mockNative = createMockNativeDragAdapter();
    __setNativeAppWindowsAdapterForTest(mockNative.adapter);
    const app = makeApp({ app_id: "app-detached", title: "Popped Out" });
    __seedAllAppsForTest({ active: [app], saved: [] });
    __seedWorkspaceAppsForTest("ws-1", { active: [app], saved: [] });
    mockNative.openWindows.set(app.app_id, { app_id: app.app_id, x: 1400, y: 100, width: 640, height: 480 });
    workspaceAppWindowStore.detachToOsWindow(app.app_id, "ws-1");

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
    mockShellRect(host, { left: 260, top: 38, width: 1020, height: 762 });

    // Dragging near right edge shows label-free dock-right ghost.
    await act(async () => {
      mockNative.fireDrag({
        app_id: app.app_id,
        phase: "move",
        cursor_x: 1250,
        cursor_y: 260,
        x: 900,
        y: 200,
        width: 560,
        height: 440,
        main_visible: true,
      });
    });
    const ghost = host.querySelector('[data-testid="workspace-app-snap-preview"]');
    expect(ghost).not.toBeNull();
    expect(ghost?.textContent).toBe("");
    expect(ghost?.getAttribute("data-snap-kind")).toBe("dock");
    expect(ghost?.getAttribute("data-dock-zone")).toBe("right");

    // Dragging away clears ghost and releasing keeps window detached.
    await act(async () => {
      mockNative.fireDrag({
        app_id: app.app_id,
        phase: "end",
        cursor_x: 1500,
        cursor_y: 260,
        x: 1350,
        y: 200,
        width: 560,
        height: 440,
        main_visible: true,
      });
    });
    expect(host.querySelector('[data-testid="workspace-app-snap-preview"]')).toBeNull();
    expect(workspaceAppWindowStore.isDetached(app.app_id)).toBe(true);
    expect(mockNative.closeWindow).not.toHaveBeenCalled();

    // Dragging onto the left edge and releasing snaps back in flush-left and closes OS window.
    await act(async () => {
      mockNative.fireDrag({
        app_id: app.app_id,
        phase: "move",
        cursor_x: 268,
        cursor_y: 240,
        x: 200,
        y: 220,
        width: 480,
        height: 380,
        main_visible: true,
      });
    });
    expect(host.querySelector('[data-testid="workspace-app-snap-preview"]')?.getAttribute("data-snap-edge")).toBe("left");

    await act(async () => {
      mockNative.fireDrag({
        app_id: app.app_id,
        phase: "end",
        cursor_x: 268,
        cursor_y: 240,
        x: 200,
        y: 220,
        width: 480,
        height: 380,
        main_visible: true,
      });
    });
    expect(mockNative.closeWindow).toHaveBeenCalledWith(app.app_id);
    expect(workspaceAppWindowStore.get().entries[app.app_id]).toMatchObject({
      mode: "floating",
      edgeAnchor: "left",
    });
    expect(workspaceAppWindowStore.get().entries[app.app_id].floating.x).toBe(260);
  });

  it("tears off a dragged floating app past window bounds into a detached OS window, shows Iris's calm detached row glyph and menu, and rebinds on drag-back over a sidebar owner", async () => {
    const mockNative = createMockNativeDragAdapter();
    __setNativeAppWindowsAdapterForTest(mockNative.adapter);
    const app = makeApp({ app_id: "app-roundtrip", title: "Roundtrip App", scope: { kind: "general" } });
    const reboundApp: ActiveAppInstance = { ...app, scope: { kind: "team", team_id: "team-1" } };
    const bindSpy = vi.fn(async () => reboundApp);
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: [app], saved: [] })),
      bind: bindSpy,
    });
    __seedAllAppsForTest({ active: [app], saved: [] });
    __seedWorkspaceAppsForTest("ws-1", { active: [app], saved: [] });
    workspaceAppWindowStore.setMode(app.app_id, "ws-1", "floating", { width: 1280, height: 800 });

    const TeamDropTarget = () => {
      const dropProps = useAppScopeDrop({ kind: "team", team_id: "team-1" }, "ws-1");
      return (
        <div {...dropProps} data-testid="team-drop-zone">
          Team One
        </div>
      );
    };

    const host = await renderNode(
      <>
        <TeamDropTarget />
        <WorkspaceAppAttachmentRow
          app={app}
          workspaceId="ws-1"
          isActive={false}
          insetPx={0}
          sortable={false}
          onOpen={(ws, id) => workspaceAppsSelectionStore.openApp(ws, id)}
          onClose={vi.fn()}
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
    mockShellRect(host, { left: 260, top: 38, width: 1020, height: 762 });
    const teamZone = host.querySelector<HTMLElement>('[data-testid="team-drop-zone"]')!;
    vi.spyOn(teamZone, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 100,
      width: 240,
      height: 80,
      right: 240,
      bottom: 180,
      x: 0,
      y: 100,
      toJSON: () => ({}),
    } as DOMRect);

    // 1. Drag floating app past the right window edge (> 1280 + 28) -> Chrome-style tear-off!
    const header = host.querySelector<HTMLElement>('[data-testid="workspace-app-header"]')!;
    await act(async () => {
      dispatchPointer(header, "pointerdown", { clientX: 900, clientY: 70 });
      dispatchPointer(window, "pointermove", { clientX: 1340, clientY: 160 });
      await Promise.resolve();
    });
    expect(mockNative.adapter.openWindow).toHaveBeenCalledWith(
      expect.objectContaining({ appId: app.app_id, workspaceId: "ws-1" }),
    );
    expect(workspaceAppWindowStore.isDetached(app.app_id)).toBe(true);

    // 2. Sidebar attachment row stays, shows calm detached ExternalLink glyph (no text label) and aria-description.
    const row = host.querySelector<HTMLElement>('[data-testid="workspace-app-attachment-row"]')!;
    expect(row.getAttribute("data-detached")).toBe("true");
    expect(row.getAttribute("aria-description")).toBe("Open in its own window");
    const glyph = row.querySelector<HTMLElement>('[data-testid="workspace-app-detached-glyph"]')!;
    expect(glyph.getAttribute("data-visible")).toBe("true");
    expect(glyph.getAttribute("aria-hidden")).toBe("true");
    expect(glyph.textContent).toBe("");

    // Row menu replaces "Pop out to window" with "Show window" and adds "Return to Domios".
    await act(async () => {
      const trigger = row.querySelector<HTMLButtonElement>('button[aria-label="App actions for Roundtrip App"]');
      trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    const menuLabels = Array.from(document.querySelectorAll('[role="menuitem"]')).map((el) => el.textContent?.trim());
    expect(menuLabels).toContain("Show window");
    expect(menuLabels).toContain("Return to Domios");
    expect(menuLabels).not.toContain("Pop out to window");

    // 3. Drag detached OS window back over the Team sidebar owner -> lights up data-app-card-target="over" & hides edge ghost!
    await act(async () => {
      mockNative.fireDrag({
        app_id: app.app_id,
        phase: "move",
        cursor_x: 120,
        cursor_y: 140,
        x: 20,
        y: 100,
        width: 480,
        height: 380,
        main_visible: true,
      });
    });
    expect(teamZone.getAttribute("data-app-card-target")).toBe("over");
    expect(host.querySelector('[data-testid="workspace-app-snap-preview"]')).toBeNull();

    // 4. Release on the Team owner -> rebinds via bindWorkspaceApp, closes OS window, returns app inside Domios!
    await act(async () => {
      mockNative.fireDrag({
        app_id: app.app_id,
        phase: "end",
        cursor_x: 120,
        cursor_y: 140,
        x: 20,
        y: 100,
        width: 480,
        height: 380,
        main_visible: true,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(bindSpy).toHaveBeenCalledWith(app.app_id, null, { kind: "team", team_id: "team-1" });
    expect(mockNative.closeWindow).toHaveBeenCalledWith(app.app_id);
    expect(workspaceAppWindowStore.isDetached(app.app_id)).toBe(false);
    expect(teamZone.hasAttribute("data-app-card-target")).toBe(false);
  });

  it("returns a detached app dragged back onto its own current owner, clears highlights outside main, and reveals docked apps from overlays", async () => {
    const mockNative = createMockNativeDragAdapter();
    __setNativeAppWindowsAdapterForTest(mockNative.adapter);
    const app = makeApp({
      app_id: "app-same-owner",
      title: "Beacon",
      controller_tab_id: "tab-1",
      scope: { kind: "tab", tab_id: "tab-1" },
    });
    const bindSpy = vi.fn(async () => app);
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: [app], saved: [] })),
      bind: bindSpy,
    });
    __seedAllAppsForTest({ active: [app], saved: [] });
    __seedWorkspaceAppsForTest("ws-1", { active: [app], saved: [] });
    workspaceAppWindowStore.detachToOsWindow(app.app_id, "ws-1");

    const onClearOverlays = vi.fn();
    const SameTabDropTarget = () => {
      const dropProps = useAppScopeDrop({ kind: "tab", tab_id: "tab-1" }, "ws-1");
      return (
        <div {...dropProps} data-testid="same-tab-drop-zone">
          Twain
        </div>
      );
    };

    const host = await renderNode(
      <>
        <SameTabDropTarget />
        <WorkspaceAppHostLayer
          mainView="store"
          navigationReady
          workspaces={[makeWorkspace()]}
          activeWorkspaceId="ws-1"
          tabs={{ "tab-1": makeTab("tab-1", "Twain") }}
          onActivateWorkspace={vi.fn()}
          onClearOverlays={onClearOverlays}
        >
          <div>Store</div>
        </WorkspaceAppHostLayer>
      </>,
    );
    mockShellRect(host, { left: 260, top: 38, width: 1020, height: 762 });
    const tabZone = host.querySelector<HTMLElement>('[data-testid="same-tab-drop-zone"]')!;
    vi.spyOn(tabZone, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 120,
      width: 240,
      height: 44,
      right: 240,
      bottom: 164,
      x: 0,
      y: 120,
      toJSON: () => ({}),
    } as DOMRect);

    // Moving outside main window keeps sidebar owners calm and snap preview absent.
    await act(async () => {
      mockNative.fireDrag({
        app_id: app.app_id,
        phase: "move",
        cursor_x: 1600,
        cursor_y: 200,
        x: 1480,
        y: 180,
        width: 480,
        height: 380,
        main_visible: true,
      });
    });
    expect(detachedAppDragStore.get().active).toBe(false);
    expect(tabZone.hasAttribute("data-app-card-target")).toBe(false);
    expect(host.querySelector('[data-testid="workspace-app-snap-preview"]')).toBeNull();

    // Moving over the detached app's own owner highlights it as "over".
    await act(async () => {
      mockNative.fireDrag({
        app_id: app.app_id,
        phase: "move",
        cursor_x: 90,
        cursor_y: 140,
        x: 20,
        y: 120,
        width: 480,
        height: 380,
        main_visible: true,
      });
    });
    expect(detachedAppDragStore.get().active).toBe(true);
    expect(tabZone.getAttribute("data-app-card-target")).toBe("over");

    // Cancel phase clears active drag state without closing the OS window.
    await act(async () => {
      mockNative.fireDrag({
        app_id: app.app_id,
        phase: "cancel",
        cursor_x: 90,
        cursor_y: 140,
        x: 20,
        y: 120,
        width: 480,
        height: 380,
        main_visible: true,
      });
    });
    expect(detachedAppDragStore.get().active).toBe(false);
    expect(tabZone.hasAttribute("data-app-card-target")).toBe(false);
    expect(mockNative.closeWindow).not.toHaveBeenCalled();

    // Releasing on its own owner returns it inside Domios, clears overlays, and closes the OS window.
    await act(async () => {
      mockNative.fireDrag({
        app_id: app.app_id,
        phase: "end",
        cursor_x: 90,
        cursor_y: 140,
        x: 20,
        y: 120,
        width: 480,
        height: 380,
        main_visible: true,
      });
    });
    expect(bindSpy).not.toHaveBeenCalled();
    expect(onClearOverlays).toHaveBeenCalled();
    expect(mockNative.closeWindow).toHaveBeenCalledWith(app.app_id);
    expect(workspaceAppWindowStore.isDetached(app.app_id)).toBe(false);
    expect(workspaceAppsSelectionStore.get().activeAppId).toBe(app.app_id);

    // Re-detach and drop onto the right edge while Store overlay is open -> docks right and clears overlays.
    onClearOverlays.mockClear();
    mockNative.closeWindow.mockClear();
    await act(async () => {
      workspaceAppWindowStore.detachToOsWindow(app.app_id, "ws-1");
      mockNative.fireDrag({
        app_id: app.app_id,
        phase: "end",
        cursor_x: 1276,
        cursor_y: 280,
        x: 900,
        y: 220,
        width: 480,
        height: 380,
        main_visible: true,
      });
    });
    expect(onClearOverlays).toHaveBeenCalled();
    expect(mockNative.closeWindow).toHaveBeenCalledWith(app.app_id);
    expect(workspaceAppWindowStore.get().entries[app.app_id]?.mode).toBe("docked");
  });

  it("moves floating surfaces via GPU transform with zero store emissions on pointermove, and keeps detachedBounds non-emitting with zero mid-drag storage writes", async () => {
    vi.useFakeTimers();
    try {
      const mockNative = createMockNativeDragAdapter();
      __setNativeAppWindowsAdapterForTest(mockNative.adapter);
      const app = makeApp({ app_id: "app-perf", title: "Smooth App" });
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
      mockShellRect(host, { left: 260, top: 38, width: 1020, height: 762 });

      const surface = host.querySelector<HTMLElement>(`[data-testid="workspace-app-surface-${app.app_id}"]`)!;
      const header = host.querySelector<HTMLElement>('[data-testid="workspace-app-header"]')!;
      const storeListener = vi.fn();
      const unsub = workspaceAppWindowStore.subscribe(storeListener);

      await act(async () => {
        dispatchPointer(header, "pointerdown", { clientX: 600, clientY: 90 });
      });
      storeListener.mockClear();

      await act(async () => {
        dispatchPointer(window, "pointermove", { clientX: 640, clientY: 130 });
        dispatchPointer(window, "pointermove", { clientX: 690, clientY: 170 });
        dispatchPointer(window, "pointermove", { clientX: 740, clientY: 210 });
      });
      expect(storeListener).not.toHaveBeenCalled();
      expect(surface.style.transform).toContain("translate3d(");

      await act(async () => {
        dispatchPointer(window, "pointerup", { clientX: 740, clientY: 210 });
      });
      expect(surface.style.transform).toBe("");
      expect(storeListener).toHaveBeenCalledTimes(1);

      // Detached bounds updates during an OS drag never emit React notifications or write localStorage mid-drag.
      workspaceAppWindowStore.detachToOsWindow(app.app_id, "ws-1");
      storeListener.mockClear();
      const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
      setItemSpy.mockClear();

      await act(async () => {
        mockNative.fireDrag({
          app_id: app.app_id,
          phase: "move",
          cursor_x: 700,
          cursor_y: 260,
          x: 500,
          y: 200,
          width: 480,
          height: 380,
          main_visible: true,
        });
        mockNative.fireBounds({ app_id: app.app_id, x: 510, y: 210, width: 480, height: 380 });
        mockNative.fireBounds({ app_id: app.app_id, x: 520, y: 220, width: 480, height: 380 });
        vi.advanceTimersByTime(500);
      });
      expect(storeListener).not.toHaveBeenCalled();
      expect(setItemSpy).not.toHaveBeenCalled();
      expect(workspaceAppWindowStore.getDetachedBounds(app.app_id)).toMatchObject({ x: 520, y: 220 });
      unsub();
    } finally {
      vi.useRealTimers();
    }
  });

  it("commits detached Live Transcript dock-right on release inside the shown ghost rect, hides invalid scope boxes, and clears overlays on blur/cancel/close/main-click", async () => {
    const mockNative = createMockNativeDragAdapter();
    __setNativeAppWindowsAdapterForTest(mockNative.adapter);
    const liveTranscript = makeApp({
      app_id: "app-lt",
      slug: "live-transcript",
      title: "Live Transcript",
      scope: { kind: "tab", tab_id: "tab-1" },
      controller_tab_id: "tab-1",
      source: { kind: "builtin", id: "live-transcript" },
    });
    __seedAllAppsForTest({ active: [liveTranscript], saved: [] });
    __seedWorkspaceAppsForTest("ws-1", { active: [liveTranscript], saved: [] });
    mockNative.openWindows.set(liveTranscript.app_id, {
      app_id: liveTranscript.app_id,
      x: 1300,
      y: 120,
      width: 500,
      height: 440,
    });
    workspaceAppWindowStore.detachToOsWindow(liveTranscript.app_id, "ws-1");

    const GeneralDrop = () => {
      const props = useAppScopeDrop({ kind: "general" }, "ws-1");
      return <div data-testid="general-drop" {...props}>General</div>;
    };

    const host = await renderNode(
      <div style={{ display: "flex" }}>
        <aside data-testid="sidebar">
          <GeneralDrop />
          <ScopedAppsSidebarSection
            scope={{ kind: "general" }}
            workspaceId="ws-1"
            sectionLabel="General apps"
            active={[]}
            saved={[]}
          />
        </aside>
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
      </div>,
    );
    mockShellRect(host, { left: 260, top: 38, width: 1020, height: 762 });

    // Arm dock-right near right edge (x = 1250), then move left into the middle of the shown 440px ghost (x = 980).
    await act(async () => {
      mockNative.fireDrag({
        app_id: liveTranscript.app_id,
        phase: "move",
        cursor_x: 1250,
        cursor_y: 300,
        x: 920,
        y: 260,
        width: 500,
        height: 440,
        main_visible: true,
      });
      mockNative.fireDrag({
        app_id: liveTranscript.app_id,
        phase: "move",
        cursor_x: 980,
        cursor_y: 320,
        x: 860,
        y: 280,
        width: 500,
        height: 440,
        main_visible: true,
      });
    });

    // Live Transcript is tab-only: General drop target must NOT light up and no empty ScopedAppsSidebarSection box appears.
    expect(host.querySelector('[data-testid="general-drop"]')?.getAttribute("data-app-card-target")).toBeNull();
    expect(host.querySelector('[data-app-scope="general"]')).toBeNull();
    // Ghost remains active inside its preview rect (x = 840..1280).
    const ghost = host.querySelector('[data-testid="workspace-app-snap-preview"]');
    expect(ghost?.getAttribute("data-snap-kind")).toBe("dock");
    expect(ghost?.getAttribute("data-dock-zone")).toBe("right");
    expect(ghost?.getAttribute("data-state")).toBe("active");

    // Releasing inside the shown ghost rect commits dock-right and closes the OS window.
    await act(async () => {
      mockNative.fireDrag({
        app_id: liveTranscript.app_id,
        phase: "end",
        cursor_x: 980,
        cursor_y: 320,
        x: 860,
        y: 280,
        width: 500,
        height: 440,
        main_visible: true,
      });
    });
    expect(workspaceAppWindowStore.get().entries[liveTranscript.app_id]?.mode).toBe("docked");
    expect(mockNative.closeWindow).toHaveBeenCalledWith(liveTranscript.app_id);
    expect(host.querySelector('[data-testid="workspace-app-snap-preview"]')).toBeNull();

    // Clicking back into main window clears any stale detached overlay if End was missed.
    workspaceAppWindowStore.detachToOsWindow(liveTranscript.app_id, "ws-1");
    await act(async () => {
      mockNative.fireDrag({
        app_id: liveTranscript.app_id,
        phase: "move",
        cursor_x: 268,
        cursor_y: 785,
        x: 200,
        y: 360,
        width: 500,
        height: 440,
        main_visible: true,
      });
    });
    expect(host.querySelector('[data-testid="workspace-app-snap-preview"]')).not.toBeNull();
    expect(detachedAppDragStore.get().active).toBe(true);
    await act(async () => {
      dispatchPointer(window, "pointerdown", { clientX: 500, clientY: 200 });
    });
    expect(host.querySelector('[data-testid="workspace-app-snap-preview"]')).toBeNull();
    expect(detachedAppDragStore.get().active).toBe(false);

    // Floating drag clears ghost and dragging state on window blur; dnd-kit drag activates iframe pointer shield.
    await act(async () => {
      workspaceAppWindowStore.setMode(liveTranscript.app_id, "ws-1", "floating", { width: 1280, height: 800 });
    });
    const header = host.querySelector<HTMLElement>('[data-testid="workspace-app-header"]')!;
    await act(async () => {
      dispatchPointer(header, "pointerdown", { clientX: 600, clientY: 90 });
      dispatchPointer(window, "pointermove", { clientX: 270, clientY: 220 });
    });
    expect(host.querySelector('[data-testid="workspace-app-snap-preview"]')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(host.querySelector('[data-testid="workspace-app-snap-preview"]')).toBeNull();

    await act(async () => {
      surfaceDragOverlayStore.setDndActive(true);
    });
    const shieldedIframe = host.querySelector<HTMLIFrameElement>("iframe.workspace-app-iframe");
    expect(shieldedIframe?.classList.contains("is-pointer-shielded")).toBe(true);
    await act(async () => {
      surfaceDragOverlayStore.setDndActive(false);
    });

    // Horizontal guard in sameGroupCollision refuses sidebar matches when pointer is past sidebar right edge.
    const sidebarEl = host.querySelector<HTMLElement>('[data-testid="sidebar"]')!;
    vi.spyOn(sidebarEl, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 260,
      bottom: 800,
      width: 260,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const hits = sameGroupCollision({
      active: {
        id: "app:app-lt",
        data: { current: { group: "app", groupKey: "general", workspaceId: "ws-1" } },
        rect: { current: { initial: null, translated: null } },
      } as never,
      collisionRect: { left: 320, top: 100, right: 420, bottom: 130, width: 100, height: 30 },
      droppableRects: new Map([
        ["tab:tab-1", { left: 0, top: 90, right: 250, bottom: 130, width: 250, height: 40 }],
      ]),
      droppableContainers: [
        {
          id: "tab:tab-1",
          disabled: false,
          data: { current: { group: "tab", groupKey: "ws-1", workspaceId: "ws-1" } },
        } as never,
      ],
      pointerCoordinates: { x: 340, y: 110 },
    });
    expect(hits).toEqual([]);
  });
});
