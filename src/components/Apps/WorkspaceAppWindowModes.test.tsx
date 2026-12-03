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
import { DetachedAppWindow } from "./DetachedAppWindow";
import { WorkspaceAppAttachmentRow } from "./WorkspaceAppAttachmentRow";
import { WorkspaceAppHostLayer } from "./WorkspaceAppHostLayer";
import { WorkspaceAppView } from "./WorkspaceAppView";
import {
  __setNativeAppWindowsAdapterForTest,
  DETACHED_APPS_STORAGE_KEY,
  detachedAppMemoryKey,
  MAX_REMEMBERED_DETACHED_APPS,
  readRememberedDetachedApps,
  upsertRememberedDetachedApp,
  type DetachedAppRedockEvent,
  type DetachedAppWindowClosedEvent,
  type DetachedAppWindowInfo,
  type NativeAppWindowsAdapter,
  type OpenWorkspaceAppWindowParams,
} from "./workspaceAppNativeWindows";
import {
  appSurface,
  bringFloatingToFront,
  clampFloatingRect,
  clampSplitWidth,
  createInitialWindowState,
  DEFAULT_SPLIT_WIDTH,
  detachAppToOsWindow,
  dockApp,
  MAX_DOCKED_RIGHT_APPS,
  MIN_DOCKED_PANE_HEIGHT,
  MIN_FLOATING_HEIGHT,
  MIN_FLOATING_WIDTH,
  moveDockedSurfaceInZone,
  pruneClosedAppWindows,
  removeAppWindow,
  resizeZoneDivider,
  setAppWindowMode,
  shouldSnapToRightDock,
  undockAppToTab,
} from "./workspaceAppWindowModel";
import {
  DOCK_LAYOUT_STORAGE_KEY,
  workspaceAppWindowStore,
} from "./workspaceAppWindowStore";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeActiveApp(overrides: Partial<ActiveAppInstance> = {}): ActiveAppInstance {
  return {
    app_id: "app-pc-monitor",
    slug: "pc-monitor",
    workspace_id: "ws-1",
    title: "PC Monitor",
    description: "Live hardware telemetry",
    icon: "layout",
    open_handles: ["alert"],
    saved: true,
    source: { kind: "dir", path: "/tmp/pc-monitor" },
    serve_url: "http://127.0.0.1:45123/index.html",
    controller_tab_id: "tab-dante",
    controller_tab_title: "Dante",
    revision: 1,
    state: null,
    created_at: 1000,
    ...overrides,
  };
}

function makeWorkspace(id = "ws-1", name = "Atlas", tabIds = ["tab-dante"]): Workspace {
  return {
    id,
    name,
    tabs: tabIds,
  } as unknown as Workspace;
}

function makeAgentTab(id = "tab-dante", title = "Dante"): Tab {
  return {
    id,
    title,
    agent_type: "claude",
  } as unknown as Tab;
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

function createMockNativeAdapter(supported = true) {
  const boundsHandlers = new Set<(info: DetachedAppWindowInfo) => void>();
  const closedHandlers = new Set<(event: DetachedAppWindowClosedEvent) => void>();
  const redockHandlers = new Set<(event: DetachedAppRedockEvent) => void>();
  const openWindows = new Map<string, DetachedAppWindowInfo>();

  const openWindow = vi.fn(async (params: OpenWorkspaceAppWindowParams): Promise<DetachedAppWindowInfo | null> => {
    if (!supported) return null;
    const info: DetachedAppWindowInfo = {
      app_id: params.appId,
      x: params.x ?? 120,
      y: params.y ?? 80,
      width: params.width ?? 960,
      height: params.height ?? 700,
    };
    openWindows.set(params.appId, info);
    return info;
  });
  const focusWindow = vi.fn(async (appId: string) => supported && openWindows.has(appId));
  const closeWindow = vi.fn(async (appId: string) => {
    if (!supported) return false;
    return openWindows.delete(appId);
  });
  const listWindows = vi.fn(async () => (supported ? Array.from(openWindows.values()) : []));
  const emitRedock = vi.fn(async (payload: DetachedAppRedockEvent) => {
    for (const handler of redockHandlers) handler(payload);
  });

  const adapter: NativeAppWindowsAdapter = {
    supported,
    openWindow,
    focusWindow,
    closeWindow,
    listWindows,
    emitRedock,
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
    listenRedock: async (handler) => {
      redockHandlers.add(handler);
      return () => {
        redockHandlers.delete(handler);
      };
    },
  };

  return {
    adapter,
    openWindows,
    openWindow,
    focusWindow,
    closeWindow,
    listWindows,
    emitRedock,
    fireBounds: (info: DetachedAppWindowInfo) => {
      openWindows.set(info.app_id, info);
      for (const handler of boundsHandlers) handler(info);
    },
    fireClosed: (appId: string) => {
      openWindows.delete(appId);
      for (const handler of closedHandlers) handler({ app_id: appId });
    },
    fireRedock: (appId: string, workspaceId: string, targetMode?: "full" | "docked") => {
      for (const handler of redockHandlers) {
        handler({ app_id: appId, workspace_id: workspaceId, target_mode: targetMode });
      }
    },
  };
}

beforeEach(() => {
  __resetWorkspaceAppsStoreForTest();
  workspaceAppWindowStore.reset();
  localStorage.removeItem(DETACHED_APPS_STORAGE_KEY);
  __setNativeAppWindowsAdapterForTest(null);
  __setListenForTest(async () => () => {});
  __setInvokeForTest(async () => ({ ok: true }) as never);
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1280 });
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 800 });
});

afterEach(async () => {
  vi.useRealTimers();
  await unmountNode();
  __resetWorkspaceAppsStoreForTest();
  workspaceAppWindowStore.reset();
  localStorage.removeItem(DETACHED_APPS_STORAGE_KEY);
  __setNativeAppWindowsAdapterForTest(null);
  __setInvokeForTest(null);
  __setListenForTest(null);
});

describe("workspaceAppWindowModel pure unit tests", () => {
  it("clamps floating rects to minimum 320x240 and keeps the window reachable inside viewport", () => {
    const vp = { width: 1200, height: 800 };

    const tooSmall = clampFloatingRect({ x: -120, y: -40, width: 180, height: 120 }, vp);
    expect(tooSmall.width).toBe(MIN_FLOATING_WIDTH);
    expect(tooSmall.height).toBe(MIN_FLOATING_HEIGHT);
    expect(tooSmall.x).toBeGreaterThanOrEqual(0);
    expect(tooSmall.y).toBeGreaterThanOrEqual(0);

    const offscreen = clampFloatingRect({ x: 2500, y: 1800, width: 460, height: 400 }, vp);
    expect(offscreen.x + offscreen.width).toBeLessThanOrEqual(vp.width);
    expect(offscreen.y + offscreen.height).toBeLessThanOrEqual(vp.height);

    const huge = clampFloatingRect({ x: 20, y: 20, width: 5000, height: 3000 }, vp);
    expect(huge.width).toBeLessThanOrEqual(vp.width);
    expect(huge.height).toBeLessThanOrEqual(vp.height);
  });

  it("detects right-edge 72px snap zone accurately", () => {
    expect(shouldSnapToRightDock(1207, 1280)).toBe(false);
    expect(shouldSnapToRightDock(1208, 1280)).toBe(true);
    expect(shouldSnapToRightDock(1275, 1280)).toBe(true);
    expect(shouldSnapToRightDock(1320, 1280)).toBe(true);
    expect(shouldSnapToRightDock(500, 1280)).toBe(false);
    expect(shouldSnapToRightDock(100, 0)).toBe(false);
  });

  it("clamps docked split width to 320..min(720, viewportWidth*0.6) with 440px default", () => {
    expect(clampSplitWidth(Number.NaN, 1280)).toBe(DEFAULT_SPLIT_WIDTH);
    expect(clampSplitWidth(180, 1280)).toBe(320);
    expect(clampSplitWidth(900, 1400)).toBe(720);
    expect(clampSplitWidth(650, 900)).toBe(540);
    expect(clampSplitWidth(500, 480)).toBe(320);
  });

  it("stacks up to 3 docked apps in right zone with reorder, single undock/detach, max-3 cap, and clamped ratios", () => {
    const vp = { width: 1280, height: 800 };
    let state = createInitialWindowState();

    state = dockApp(state, "app-1", "ws-1", "right", { viewport: vp });
    expect(state.zones.right.order).toEqual(["app-1"]);
    expect(state.zones.right.ratios).toEqual([1]);

    state = dockApp(state, "app-2", "ws-1", "right", { viewport: vp });
    expect(state.zones.right.order).toEqual(["app-1", "app-2"]);
    expect(state.zones.right.ratios).toEqual([0.5, 0.5]);

    state = dockApp(state, "app-3", "ws-1", "right", { index: 0, viewport: vp });
    expect(state.zones.right.order).toEqual(["app-3", "app-1", "app-2"]);
    expect(state.zones.right.order).toHaveLength(MAX_DOCKED_RIGHT_APPS);
    expect(state.zones.right.ratios.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 5);

    // At capacity (3), docking a 4th app into right zone refuses without evicting.
    state = dockApp(state, "app-4", "ws-1", "right", { viewport: vp });
    expect(state.zones.right.order).toEqual(["app-3", "app-1", "app-2"]);
    expect(state.entries["app-2"].mode).toBe("docked");

    // Reordering swaps slot order and preserves per-app ratios.
    state = resizeZoneDivider(state, "right", state.zones.right.order, 0, 80, 800);
    const ratioTopBefore = state.zones.right.ratios[0];
    state = moveDockedSurfaceInZone(state, appSurface("app-3"), "down");
    expect(state.zones.right.order).toEqual(["app-1", "app-3", "app-2"]);
    expect(state.zones.right.ratios[1]).toBeCloseTo(ratioTopBefore, 5);

    state = moveDockedSurfaceInZone(state, appSurface("app-2"), "up");
    expect(state.zones.right.order).toEqual(["app-1", "app-2", "app-3"]);

    // Clamping prevents any stacked pane from shrinking below MIN_DOCKED_PANE_HEIGHT.
    state = resizeZoneDivider(state, "right", state.zones.right.order, 0, -2000, 800);
    expect(state.zones.right.ratios[0] * (800 - 10)).toBeGreaterThanOrEqual(MIN_DOCKED_PANE_HEIGHT - 1);

    // Undocking or detaching one app keeps the remaining stacked apps intact.
    state = undockAppToTab(state, "app-2", "ws-1", vp);
    expect(state.entries["app-2"].mode).toBe("full");
    expect(state.zones.right.order).toEqual(["app-1", "app-3"]);
    expect(state.zones.right.ratios.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 5);

    state = detachAppToOsWindow(state, "app-1", "ws-1", vp);
    expect(state.entries["app-1"].mode).toBe("detached");
    expect(state.zones.right.order).toEqual(["app-3"]);
    expect(state.zones.right.ratios).toEqual([1]);

    // Multiple floating apps coexist and clicking one brings it to front.
    state = setAppWindowMode(state, "app-5", "ws-1", "floating", vp);
    state = setAppWindowMode(state, "app-6", "ws-1", "floating", vp);
    expect(state.entries["app-6"].floating.zIndex).toBeGreaterThan(state.entries["app-5"].floating.zIndex);
    state = bringFloatingToFront(state, "app-5");
    expect(state.entries["app-5"].floating.zIndex).toBeGreaterThan(state.entries["app-6"].floating.zIndex);
  });

  it("removes window state on close and prunes closed workspace apps while keeping surviving stacked apps", () => {
    const vp = { width: 1280, height: 800 };
    let state = createInitialWindowState();
    state = dockApp(state, "app-1", "ws-1", "right", { viewport: vp });
    state = dockApp(state, "app-2", "ws-1", "right", { viewport: vp });
    state = dockApp(state, "app-3", "ws-2", "right", { viewport: vp });

    state = removeAppWindow(state, "app-1");
    expect(state.entries["app-1"]).toBeUndefined();
    expect(state.zones.right.order).toEqual(["app-2", "app-3"]);

    state = pruneClosedAppWindows(state, "ws-1", []);
    expect(state.entries["app-2"]).toBeUndefined();
    expect(state.entries["app-3"]).toBeDefined();
    expect(state.zones.right.order).toEqual(["app-3"]);
    expect(state.zones.right.ratios).toEqual([1]);
  });
});

describe("WorkspaceAppView clean icon-only header & WorkspaceAppHostLayer 3-mode windowing", () => {
  it("renders a clean quiet icon-only header with quiet owner selector and hides close X in full/detached modes only", async () => {
    const app = makeActiveApp({ saved: true });
    const host = await renderNode(
      <WorkspaceAppView
        app={app}
        workspaceName="Atlas"
        agentTabs={[{ id: "tab-dante", title: "Dante" }]}
        mode="full"
      />,
    );

    const ownerBtn = host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-bind-trigger"]');
    expect(ownerBtn).not.toBeNull();
    expect(ownerBtn?.className).toContain("workspace-app-owner-btn");
    expect(ownerBtn?.className).not.toContain("workspace-app-btn");
    expect(ownerBtn?.textContent).toContain("Dante");

    const dockBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Dock right (Split)"]');
    const floatBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Float window"]');
    const reloadBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Reload app"]');
    const moreBtn = host.querySelector<HTMLButtonElement>('button[aria-label="More actions"]');
    const closeBtn = host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-close-btn"]');

    expect(dockBtn).not.toBeNull();
    expect(floatBtn).not.toBeNull();
    expect(reloadBtn).not.toBeNull();
    expect(moreBtn).not.toBeNull();
    expect(closeBtn).toBeNull();

    // All action buttons are quiet icon-only ghosts (no visible text labels, no red is-danger close border).
    for (const btn of [dockBtn, floatBtn, reloadBtn, moreBtn]) {
      expect(btn?.classList.contains("workspace-app-ico-btn")).toBe(true);
      expect(btn?.classList.contains("is-danger")).toBe(false);
      expect(btn?.textContent?.trim()).toBe("");
    }

    // More menu opens with Copy URL, Open handles, and explicit destructive Stop app.
    await act(async () => {
      moreBtn?.click();
    });
    const menuItems = Array.from(document.querySelectorAll('[role="menuitem"]')).map((el) => el.textContent?.trim());
    expect(menuItems.some((text) => text?.includes("Copy URL"))).toBe(true);
    expect(menuItems.some((text) => text?.includes("Open handles"))).toBe(true);
    expect(menuItems.some((text) => text?.includes("Stop app"))).toBe(true);

    // Floating preserves X return button; docked uses Hide + unified More menu (Iris §4); detached omits X.
    for (const [mode, expectClose] of [
      ["docked", false],
      ["floating", true],
      ["detached", false],
    ] as const) {
      await renderNode(
        <WorkspaceAppView
          app={app}
          workspaceName="Atlas"
          agentTabs={[{ id: "tab-dante", title: "Dante" }]}
          mode={mode}
        />,
      );
      const btn = host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-close-btn"]');
      expect(btn !== null).toBe(expectClose);
      if (mode === "docked") {
        expect(host.querySelector('[data-testid="workspace-app-hide-btn"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="workspace-app-more-trigger"]')).not.toBeNull();
      }
    }
  });

  it("preserves the exact same HTMLIFrameElement DOM node across full -> floating -> docked -> full (zero reload)", async () => {
    const app = makeActiveApp();
    __seedWorkspaceAppsForTest("ws-1", { active: [app], saved: [] });
    workspaceAppsSelectionStore.openApp("ws-1", app.app_id);

    const host = await renderNode(
      <WorkspaceAppHostLayer
        mainView="workspace"
        navigationReady
        workspaces={[makeWorkspace()]}
        activeWorkspaceId="ws-1"
        tabs={{ "tab-dante": makeAgentTab() }}
        onActivateWorkspace={vi.fn()}
        onClearOverlays={vi.fn()}
      >
        <div data-testid="chat-pane">Active chat</div>
      </WorkspaceAppHostLayer>,
    );

    const surface = () => host.querySelector<HTMLElement>(`[data-testid="workspace-app-surface-${app.app_id}"]`);
    const iframeBefore = host.querySelector<HTMLIFrameElement>("iframe");
    expect(iframeBefore).not.toBeNull();
    expect(surface()?.getAttribute("data-window-mode")).toBe("full");

    // 1. Full -> Floating
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-float-btn"]')?.click();
    });
    expect(surface()?.getAttribute("data-window-mode")).toBe("floating");
    expect(workspaceAppsSelectionStore.get().activeAppId).toBeNull();
    expect(host.querySelector<HTMLIFrameElement>("iframe")).toBe(iframeBefore);

    // 2. Floating -> Docked Right Split
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-dock-btn"]')?.click();
    });
    expect(surface()?.getAttribute("data-window-mode")).toBe("docked");
    expect(host.querySelector('[data-testid="workspace-app-split-divider"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="workspace-app-docked-slot"]')).not.toBeNull();
    expect(host.querySelector<HTMLIFrameElement>("iframe")).toBe(iframeBefore);

    // 3. Docked -> Full Tab (via docked More menu -> Open as tab)
    await act(async () => {
      const moreBtn = host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-more-trigger"]')!;
      dispatchPointer(moreBtn, "pointerdown", { clientX: 1000, clientY: 50 });
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>(`[data-testid="dock-menu-tab-${app.app_id}"]`)?.click();
    });
    expect(surface()?.getAttribute("data-window-mode")).toBe("full");
    expect(workspaceAppsSelectionStore.get().activeAppId).toBe(app.app_id);
    expect(host.querySelector('[data-testid="workspace-app-split-divider"]')).toBeNull();
    expect(host.querySelector<HTMLIFrameElement>("iframe")).toBe(iframeBefore);
  });

  it("shows right-edge snap preview + iframe pointer shield while dragging floating header and docks on pointerup", async () => {
    const app = makeActiveApp();
    __seedWorkspaceAppsForTest("ws-1", { active: [app], saved: [] });
    workspaceAppWindowStore.setMode(app.app_id, "ws-1", "floating", { width: 1280, height: 800 });

    const host = await renderNode(
      <WorkspaceAppHostLayer
        mainView="workspace"
        navigationReady
        workspaces={[makeWorkspace()]}
        activeWorkspaceId="ws-1"
        tabs={{ "tab-dante": makeAgentTab() }}
        onActivateWorkspace={vi.fn()}
        onClearOverlays={vi.fn()}
      >
        <div>Chat</div>
      </WorkspaceAppHostLayer>,
    );

    const iframeBefore = host.querySelector<HTMLIFrameElement>("iframe");
    const header = host.querySelector<HTMLElement>('[data-testid="workspace-app-header"]');
    expect(iframeBefore).not.toBeNull();
    expect(header).not.toBeNull();

    // Start drag on floating header -> activates iframe pointer shield.
    await act(async () => {
      dispatchPointer(header!, "pointerdown", { clientX: 800, clientY: 70 });
    });
    expect(iframeBefore?.style.pointerEvents).toBe("none");
    expect(host.querySelector('[data-testid="workspace-app-snap-preview"]')).toBeNull();

    // Drag into right 72px strip (1280 - 72 = 1208) -> snap preview appears!
    await act(async () => {
      dispatchPointer(window, "pointermove", { clientX: 1240, clientY: 140 });
    });
    const snapPreview = host.querySelector('[data-testid="workspace-app-snap-preview"]');
    expect(snapPreview).not.toBeNull();
    expect(snapPreview?.textContent).toBe("");
    expect(snapPreview?.getAttribute("data-snap-kind")).toBe("dock");
    expect(snapPreview?.getAttribute("data-dock-zone")).toBe("right");

    // Release inside snap zone -> immediately transitions to docked with same iframe & clears shield!
    await act(async () => {
      dispatchPointer(window, "pointerup", { clientX: 1240, clientY: 140 });
    });
    expect(host.querySelector('[data-testid="workspace-app-snap-preview"]')).toBeNull();
    expect(
      host.querySelector(`[data-testid="workspace-app-surface-${app.app_id}"]`)?.getAttribute("data-window-mode"),
    ).toBe("docked");
    expect(host.querySelector('[data-testid="workspace-app-split-divider"]')).not.toBeNull();
    expect(host.querySelector<HTMLIFrameElement>("iframe")).toBe(iframeBefore);
    expect(iframeBefore?.style.pointerEvents).toBe("");
  });

  it("does not render collapse-to-floating-pill controls on floating Workspace Apps", async () => {
    const app = makeActiveApp({ title: "Agent Office 3D" });
    __seedWorkspaceAppsForTest("ws-1", { active: [app], saved: [] });
    workspaceAppWindowStore.setMode(app.app_id, "ws-1", "floating", { width: 1280, height: 800 });

    const host = await renderNode(
      <WorkspaceAppHostLayer
        mainView="workspace"
        navigationReady
        workspaces={[makeWorkspace()]}
        activeWorkspaceId="ws-1"
        tabs={{ "tab-dante": makeAgentTab() }}
        onActivateWorkspace={vi.fn()}
        onClearOverlays={vi.fn()}
      >
        <div>Chat</div>
      </WorkspaceAppHostLayer>,
    );

    expect(host.querySelector('[data-testid="workspace-app-collapse-btn"]')).toBeNull();
    expect(host.querySelector('[data-testid="workspace-app-float-pill"]')).toBeNull();
  });

  it("resizes docked split divider with pointer shield, persists split width, and cleans up state on close", async () => {
    const closeSpy = vi.fn(async () => undefined);
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: [], saved: [] })),
      close: closeSpy,
    });

    const app = makeActiveApp();
    __seedWorkspaceAppsForTest("ws-1", { active: [app], saved: [] });
    workspaceAppWindowStore.setMode(app.app_id, "ws-1", "docked", { width: 1280, height: 800 });

    const host = await renderNode(
      <WorkspaceAppHostLayer
        mainView="workspace"
        navigationReady
        workspaces={[makeWorkspace()]}
        activeWorkspaceId="ws-1"
        tabs={{ "tab-dante": makeAgentTab() }}
        onActivateWorkspace={vi.fn()}
        onClearOverlays={vi.fn()}
      >
        <div>Chat</div>
      </WorkspaceAppHostLayer>,
    );

    const divider = host.querySelector<HTMLElement>('[data-testid="workspace-app-split-divider"]');
    const iframe = host.querySelector<HTMLIFrameElement>("iframe");
    expect(divider).not.toBeNull();

    // Drag divider 80px left -> increases right column width from 400 (1280w default) to 480.
    await act(async () => {
      dispatchPointer(divider!, "pointerdown", { clientX: 840, clientY: 300 });
    });
    expect(iframe?.style.pointerEvents).toBe("none");

    await act(async () => {
      dispatchPointer(window, "pointermove", { clientX: 760, clientY: 300 });
      dispatchPointer(window, "pointerup", { clientX: 760, clientY: 300 });
    });
    expect(workspaceAppWindowStore.get().zones.right.size).toBe(480);
    expect(localStorage.getItem(DOCK_LAYOUT_STORAGE_KEY)).toContain("480");
    expect(iframe?.style.pointerEvents).toBe("");

    // Clicking Close in the docked menu dismisses the dock view WITHOUT stopping the running backend app.
    await act(async () => {
      const moreBtn = host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-more-trigger"]')!;
      dispatchPointer(moreBtn, "pointerdown", { clientX: 1000, clientY: 50 });
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>(`[data-testid="dock-menu-close-${app.app_id}"]`)?.click();
    });
    expect(closeSpy).not.toHaveBeenCalled();
    expect(workspaceAppWindowStore.get().entries[app.app_id]).toBeUndefined();
    expect(workspaceAppWindowStore.get().zones.right.order).toEqual([]);

    // Explicit More > Stop app sends DELETE /api/apps/{id}.
    await act(async () => {
      workspaceAppsSelectionStore.openApp("ws-1", app.app_id);
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-more-trigger"]')?.click();
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="workspace-app-stop-item"]')?.click();
    });
    expect(closeSpy).toHaveBeenCalledWith(app.app_id);
    expect(workspaceAppsSelectionStore.get().activeAppId).toBeNull();
  });
});

describe("Native detached OS windows, sidebar focus-to-raise, bounds persistence & startup auto-restore", () => {
  it("pops out to a native OS window, hides in-window iframe, focuses on sidebar click, and restores on close without stopping backend app", async () => {
    vi.useFakeTimers();
    const mockNative = createMockNativeAdapter(true);
    __setNativeAppWindowsAdapterForTest(mockNative.adapter);
    const stopSpy = vi.fn(async () => undefined);
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: [], saved: [] })),
      close: stopSpy,
    });

    const app = makeActiveApp();
    __seedAllAppsForTest({ active: [app], saved: [] });
    __seedWorkspaceAppsForTest("ws-1", { active: [app], saved: [] });
    workspaceAppsSelectionStore.openApp("ws-1", app.app_id);

    const host = await renderNode(
      <WorkspaceAppHostLayer
        mainView="workspace"
        navigationReady
        workspaces={[makeWorkspace()]}
        activeWorkspaceId="ws-1"
        tabs={{ "tab-dante": makeAgentTab() }}
        onActivateWorkspace={vi.fn()}
        onClearOverlays={vi.fn()}
      >
        <div data-testid="chat-pane">Chat</div>
      </WorkspaceAppHostLayer>,
    );

    const popOutBtn = host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-popout-btn"]');
    expect(popOutBtn).not.toBeNull();
    expect(host.querySelector("iframe")).not.toBeNull();

    // Pop out to native OS window -> unmounts in-window iframe (zero duplicate iframe) & persists detached: true.
    await act(async () => {
      popOutBtn?.click();
      await Promise.resolve();
    });
    expect(mockNative.openWindow).toHaveBeenCalledWith(
      expect.objectContaining({
        appId: app.app_id,
        workspaceId: "ws-1",
        title: "PC Monitor",
      }),
    );
    expect(workspaceAppWindowStore.isDetached(app.app_id)).toBe(true);
    expect(workspaceAppsSelectionStore.get().activeAppId).toBeNull();
    expect(host.querySelector("iframe")).toBeNull();

    const storedAfterPopOut = readRememberedDetachedApps();
    expect(storedAfterPopOut).toHaveLength(1);
    expect(storedAfterPopOut[0]).toMatchObject({
      key: detachedAppMemoryKey({ appId: app.app_id, slug: "pc-monitor", scope: { kind: "tab", tab_id: "tab-dante" } }),
      detached: true,
    });

    // Bounds event updates store & debounces write to localStorage.
    await act(async () => {
      mockNative.fireBounds({ app_id: app.app_id, x: 420, y: 160, width: 1080, height: 740 });
      vi.advanceTimersByTime(300);
    });
    expect(workspaceAppWindowStore.getDetachedBounds(app.app_id)).toEqual({
      x: 420,
      y: 160,
      width: 1080,
      height: 740,
    });
    expect(readRememberedDetachedApps()[0]).toMatchObject({
      x: 420,
      y: 160,
      width: 1080,
      height: 740,
      detached: true,
    });

    // Clicking the detached app in the sidebar raises & focuses its OS window instead of mounting a duplicate tab.
    await act(async () => {
      workspaceAppsSelectionStore.openApp("ws-1", app.app_id);
      await Promise.resolve();
    });
    expect(mockNative.focusWindow).toHaveBeenCalledWith(app.app_id);
    expect(workspaceAppsSelectionStore.get().activeAppId).toBeNull();
    expect(host.querySelector("iframe")).toBeNull();

    // Closing the OS window emits workspace-app-window-closed: returns to tab state, keeps remembered bounds, NEVER stops app!
    await act(async () => {
      mockNative.fireClosed(app.app_id);
    });
    expect(stopSpy).not.toHaveBeenCalled();
    expect(workspaceAppWindowStore.isDetached(app.app_id)).toBe(false);
    expect(readRememberedDetachedApps()[0]).toMatchObject({
      detached: false,
      x: 420,
      y: 160,
      width: 1080,
      height: 740,
    });

    // Popping out the same app again re-uses its remembered bounds!
    mockNative.openWindow.mockClear();
    await act(async () => {
      workspaceAppsSelectionStore.openApp("ws-1", app.app_id);
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-popout-btn"]')?.click();
      await Promise.resolve();
    });
    expect(mockNative.openWindow).toHaveBeenCalledWith(
      expect.objectContaining({
        appId: app.app_id,
        x: 420,
        y: 160,
        width: 1080,
        height: 740,
      }),
    );

    // If OS window vanished externally and user clicks sidebar row, focus returns false -> falls back cleanly to full tab inside Domios.
    mockNative.openWindows.delete(app.app_id);
    await act(async () => {
      workspaceAppsSelectionStore.openApp("ws-1", app.app_id);
      await Promise.resolve();
    });
    expect(workspaceAppWindowStore.isDetached(app.app_id)).toBe(false);
    expect(workspaceAppsSelectionStore.get().activeAppId).toBe(app.app_id);
    expect(host.querySelector("iframe")).not.toBeNull();
  });

  it("hides pop-out button in non-Tauri web browser and closes detached OS window when app stops externally", async () => {
    const webAdapter = createMockNativeAdapter(false);
    __setNativeAppWindowsAdapterForTest(webAdapter.adapter);

    const app = makeActiveApp();
    __seedAllAppsForTest({ active: [app], saved: [] });
    __seedWorkspaceAppsForTest("ws-1", { active: [app], saved: [] });
    workspaceAppsSelectionStore.openApp("ws-1", app.app_id);

    const host = await renderNode(
      <WorkspaceAppHostLayer
        mainView="workspace"
        navigationReady
        workspaces={[makeWorkspace()]}
        activeWorkspaceId="ws-1"
        tabs={{ "tab-dante": makeAgentTab() }}
        onActivateWorkspace={vi.fn()}
        onClearOverlays={vi.fn()}
      >
        <div>Chat</div>
      </WorkspaceAppHostLayer>,
    );
    expect(host.querySelector('[data-testid="workspace-app-popout-btn"]')).toBeNull();
    await unmountNode();

    // Desktop external stop test.
    const desktopAdapter = createMockNativeAdapter(true);
    __setNativeAppWindowsAdapterForTest(desktopAdapter.adapter);
    desktopAdapter.openWindows.set(app.app_id, {
      app_id: app.app_id,
      x: 100,
      y: 100,
      width: 960,
      height: 700,
    });
    workspaceAppWindowStore.setMode(app.app_id, "ws-1", "detached");
    upsertRememberedDetachedApp({
      appId: app.app_id,
      slug: "pc-monitor",
      scope: { kind: "tab", tab_id: "tab-dante" },
      workspaceId: "ws-1",
      title: "PC Monitor",
      detached: true,
      x: 100,
      y: 100,
      width: 960,
      height: 700,
    });

    await renderNode(
      <WorkspaceAppHostLayer
        mainView="workspace"
        navigationReady
        workspaces={[makeWorkspace()]}
        activeWorkspaceId="ws-1"
        tabs={{ "tab-dante": makeAgentTab() }}
        onActivateWorkspace={vi.fn()}
        onClearOverlays={vi.fn()}
      >
        <div>Chat</div>
      </WorkspaceAppHostLayer>,
    );

    // App disappears from active list (stopped externally via CLI / Apps panel).
    await act(async () => {
      __seedAllAppsForTest({ active: [], saved: [] });
      __seedWorkspaceAppsForTest("ws-1", { active: [], saved: [] });
      await Promise.resolve();
    });
    expect(desktopAdapter.closeWindow).toHaveBeenCalledWith(app.app_id);
    expect(workspaceAppWindowStore.isDetached(app.app_id)).toBe(false);
    expect(readRememberedDetachedApps()[0]?.detached).toBe(false);
  });

  it("reopens OS windows only for daemon-reported running app_ids without duplicating open windows or launching by slug", async () => {
    const mockNative = createMockNativeAdapter(true);
    __setNativeAppWindowsAdapterForTest(mockNative.adapter);

    const alreadyOpenApp = makeActiveApp({
      app_id: "app-already-open",
      slug: "already-open",
      title: "Already Open",
      scope: { kind: "general" },
      controller_tab_id: null,
    });
    const runningNeedsWindow = makeActiveApp({
      app_id: "app-running-restore",
      slug: "running-restore",
      title: "Running Restore",
      scope: { kind: "general" },
      controller_tab_id: null,
    });

    mockNative.openWindows.set(alreadyOpenApp.app_id, {
      app_id: alreadyOpenApp.app_id,
      x: 50,
      y: 60,
      width: 900,
      height: 650,
    });

    upsertRememberedDetachedApp({
      appId: alreadyOpenApp.app_id,
      slug: "already-open",
      scope: { kind: "general" },
      workspaceId: "ws-1",
      title: "Already Open",
      detached: true,
      x: 50,
      y: 60,
      width: 900,
      height: 650,
    });
    upsertRememberedDetachedApp({
      appId: runningNeedsWindow.app_id,
      slug: "running-restore",
      scope: { kind: "general" },
      workspaceId: "ws-1",
      title: "Running Restore",
      detached: true,
      x: 300,
      y: 120,
      width: 1020,
      height: 720,
    });
    upsertRememberedDetachedApp({
      appId: "old-id-before-restart",
      slug: "saved-dashboard",
      scope: { kind: "general" },
      workspaceId: "ws-1",
      title: "Saved Dashboard",
      detached: true,
      x: 500,
      y: 200,
      width: 880,
      height: 640,
    });

    const launchSpy = vi.fn(async () => {
      throw new Error("frontend must never launch apps on startup");
    });
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: [alreadyOpenApp, runningNeedsWindow], saved: [] })),
      launch: launchSpy,
    });
    __seedAllAppsForTest({ active: [alreadyOpenApp, runningNeedsWindow], saved: [] });

    await renderNode(
      <WorkspaceAppHostLayer
        mainView="workspace"
        navigationReady
        workspaces={[makeWorkspace()]}
        activeWorkspaceId="ws-1"
        tabs={{ "tab-dante": makeAgentTab() }}
        onActivateWorkspace={vi.fn()}
        onClearOverlays={vi.fn()}
      >
        <div>Chat</div>
      </WorkspaceAppHostLayer>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockNative.listWindows).toHaveBeenCalledTimes(1);
    expect(launchSpy).not.toHaveBeenCalled();
    expect(mockNative.openWindow).toHaveBeenCalledTimes(1);
    expect(mockNative.openWindow).not.toHaveBeenCalledWith(
      expect.objectContaining({ appId: alreadyOpenApp.app_id }),
    );
    expect(mockNative.openWindow).toHaveBeenCalledWith(
      expect.objectContaining({
        appId: runningNeedsWindow.app_id,
        x: 300,
        y: 120,
        width: 1020,
        height: 720,
      }),
    );
    expect(workspaceAppWindowStore.isDetached(alreadyOpenApp.app_id)).toBe(true);
    expect(workspaceAppWindowStore.isDetached(runningNeedsWindow.app_id)).toBe(true);
    expect(workspaceAppWindowStore.isDetached("old-id-before-restart")).toBe(false);
  });

  it("renders DetachedAppWindow standalone shell with Return to Domios redock handoff and closes when app disappears", async () => {
    const mockNative = createMockNativeAdapter(true);
    __setNativeAppWindowsAdapterForTest(mockNative.adapter);
    const app = makeActiveApp();
    mockNative.openWindows.set(app.app_id, {
      app_id: app.app_id,
      x: 100,
      y: 100,
      width: 960,
      height: 700,
    });
    __seedAllAppsForTest({ active: [app], saved: [] });

    const host = await renderNode(<DetachedAppWindow appId={app.app_id} workspaceId="ws-1" />);

    expect(host.querySelector('[data-testid="detached-app-window"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="workspace-app-view"]')?.getAttribute("data-window-mode")).toBe("detached");
    expect(host.querySelector('[data-testid="workspace-app-close-btn"]')).toBeNull();
    expect(host.querySelector('[data-testid="workspace-app-popout-btn"]')).toBeNull();
    const redockBtn = host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-redock-btn"]');
    expect(redockBtn?.getAttribute("aria-label")).toBe("Return to Domios");

    await act(async () => {
      redockBtn?.click();
      await Promise.resolve();
    });
    expect(mockNative.emitRedock).toHaveBeenCalledWith({
      app_id: app.app_id,
      workspace_id: "ws-1",
      target_mode: "full",
    });
    expect(mockNative.closeWindow).toHaveBeenCalledWith(app.app_id);

    // Dock right in Domios emits docked redock target and closes detached OS window.
    await unmountNode();
    mockNative.emitRedock.mockClear();
    mockNative.closeWindow.mockClear();
    mockNative.openWindows.set(app.app_id, {
      app_id: app.app_id,
      x: 100,
      y: 100,
      width: 960,
      height: 700,
    });
    __seedAllAppsForTest({ active: [app], saved: [] });
    const hostRight = await renderNode(<DetachedAppWindow appId={app.app_id} workspaceId="ws-1" />);
    await act(async () => {
      hostRight.querySelector<HTMLButtonElement>('[data-testid="workspace-app-redock-right-btn"]')?.click();
      await Promise.resolve();
    });
    expect(mockNative.emitRedock).toHaveBeenCalledWith({
      app_id: app.app_id,
      workspace_id: "ws-1",
      target_mode: "docked",
    });
    expect(mockNative.closeWindow).toHaveBeenCalledWith(app.app_id);

    // Remount and simulate remote stop -> automatically closes own window.
    await unmountNode();
    mockNative.closeWindow.mockClear();
    mockNative.openWindows.set(app.app_id, {
      app_id: app.app_id,
      x: 100,
      y: 100,
      width: 960,
      height: 700,
    });
    __seedAllAppsForTest({ active: [app], saved: [] });
    await renderNode(<DetachedAppWindow appId={app.app_id} workspaceId="ws-1" />);

    await act(async () => {
      __seedAllAppsForTest({ active: [], saved: [] });
      await Promise.resolve();
    });
    expect(mockNative.closeWindow).toHaveBeenCalledWith(app.app_id);
  });

  it("caps persisted detached app entries to 32 most recent records", () => {
    for (let i = 0; i < 40; i += 1) {
      upsertRememberedDetachedApp({
        appId: `app-${i}`,
        slug: `slug-${i}`,
        scope: { kind: "general" },
        workspaceId: "ws-1",
        title: `App ${i}`,
        detached: true,
        x: i * 10,
        y: i * 10,
        width: 960,
        height: 700,
        updatedAt: 1000 + i,
      });
    }
    const stored = readRememberedDetachedApps();
    expect(stored).toHaveLength(MAX_REMEMBERED_DETACHED_APPS);
    expect(stored[0].appId).toBe("app-39");
    expect(stored[stored.length - 1].appId).toBe("app-8");
  });

  it("stacks up to 3 apps vertically in right dock with resize splitters, reorder, single undock/popout, and external stop cleanup", async () => {
    const mockNative = createMockNativeAdapter(true);
    __setNativeAppWindowsAdapterForTest(mockNative.adapter);
    const app1 = makeActiveApp({ app_id: "app-one", slug: "one", title: "App One" });
    const app2 = makeActiveApp({ app_id: "app-two", slug: "two", title: "App Two" });
    const app3 = makeActiveApp({ app_id: "app-three", slug: "three", title: "App Three" });
    __seedAllAppsForTest({ active: [app1, app2, app3], saved: [] });
    __seedWorkspaceAppsForTest("ws-1", { active: [app1, app2, app3], saved: [] });
    workspaceAppsSelectionStore.openApp("ws-1", app1.app_id);

    const host = await renderNode(
      <WorkspaceAppHostLayer
        mainView="workspace"
        navigationReady
        workspaces={[makeWorkspace()]}
        activeWorkspaceId="ws-1"
        tabs={{ "tab-dante": makeAgentTab() }}
        onActivateWorkspace={vi.fn()}
        onClearOverlays={vi.fn()}
      >
        <div>Chat</div>
      </WorkspaceAppHostLayer>,
    );

    const surface = (id: string) => host.querySelector<HTMLElement>(`[data-testid="workspace-app-surface-${id}"]`);
    const iframe1 = surface(app1.app_id)?.querySelector("iframe");
    expect(iframe1).not.toBeNull();
    // Single detach button only on desktop (popout only, never float).
    expect(surface(app1.app_id)?.querySelectorAll('[data-testid="workspace-app-popout-btn"]')).toHaveLength(1);
    expect(surface(app1.app_id)?.querySelectorAll('[data-testid="workspace-app-float-btn"]')).toHaveLength(0);

    // Dock app1 -> 1 docked app, 0 stack dividers.
    await act(async () => {
      surface(app1.app_id)?.querySelector<HTMLButtonElement>('[data-testid="workspace-app-dock-btn"]')?.click();
    });
    expect(workspaceAppWindowStore.get().zones.right.order).toEqual(["app-one"]);
    expect(host.querySelector('[data-testid="workspace-app-dock-stack-divider-0"]')).toBeNull();

    // Open app2 and dock right -> 2 stacked apps, 1 horizontal splitter, zero iframe reload on app1.
    await act(async () => {
      workspaceAppsSelectionStore.openApp("ws-1", app2.app_id);
    });
    await act(async () => {
      surface(app2.app_id)?.querySelector<HTMLButtonElement>('[data-testid="workspace-app-dock-btn"]')?.click();
    });
    expect(workspaceAppWindowStore.get().zones.right.order).toEqual(["app-one", "app-two"]);
    expect(surface(app1.app_id)?.querySelector("iframe")).toBe(iframe1);
    expect(host.querySelector('[data-testid="workspace-app-dock-stack-divider-0"]')).not.toBeNull();

    // Open app3 and dock at top of right zone -> 3 stacked apps, 2 splitters.
    await act(async () => {
      workspaceAppWindowStore.dockApp(app3.app_id, "ws-1", "right", { index: 0, viewport: { width: 1280, height: 800 } });
    });
    expect(workspaceAppWindowStore.get().zones.right.order).toEqual(["app-three", "app-one", "app-two"]);
    expect(host.querySelector('[data-testid="workspace-app-dock-stack-divider-0"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="workspace-app-dock-stack-divider-1"]')).not.toBeNull();

    // Drag first stack divider down 60px -> pointer shield active during drag & persisted ratio updates.
    const divider0 = host.querySelector<HTMLElement>('[data-testid="workspace-app-dock-stack-divider-0"]')!;
    const ratioBefore = workspaceAppWindowStore.get().zones.right.ratios[0];
    await act(async () => {
      dispatchPointer(divider0, "pointerdown", { clientX: 1000, clientY: 260 });
    });
    expect(iframe1?.style.pointerEvents).toBe("none");
    await act(async () => {
      dispatchPointer(window, "pointermove", { clientX: 1000, clientY: 320 });
      dispatchPointer(window, "pointerup", { clientX: 1000, clientY: 320 });
    });
    expect(workspaceAppWindowStore.get().zones.right.ratios[0]).toBeGreaterThan(ratioBefore);
    expect(localStorage.getItem(DOCK_LAYOUT_STORAGE_KEY)).toContain("app-three");
    expect(iframe1?.style.pointerEvents).toBe("");

    // Reorder app-one up in zone -> app-one becomes slot 0 without reloading iframe1.
    await act(async () => {
      workspaceAppWindowStore.moveDockedSurfaceInZone(appSurface(app1.app_id), "up");
    });
    expect(workspaceAppWindowStore.get().zones.right.order).toEqual(["app-one", "app-three", "app-two"]);
    expect(surface(app1.app_id)?.getAttribute("data-dock-index")).toBe("0");
    expect(surface(app1.app_id)?.querySelector("iframe")).toBe(iframe1);

    // Undocking app-two to full tab via docked More menu preserves app-one and app-three in the right stack!
    await act(async () => {
      const moreBtn = surface(app2.app_id)!.querySelector<HTMLButtonElement>('[data-testid="workspace-app-more-trigger"]')!;
      dispatchPointer(moreBtn, "pointerdown", { clientX: 1000, clientY: 50 });
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>(`[data-testid="dock-menu-tab-${app2.app_id}"]`)?.click();
    });
    expect(workspaceAppsSelectionStore.get().activeAppId).toBe("app-two");
    expect(workspaceAppWindowStore.get().zones.right.order).toEqual(["app-one", "app-three"]);

    // Pop out app-two from full tab -> opens OS window while keeping right stack intact!
    await act(async () => {
      surface(app2.app_id)?.querySelector<HTMLButtonElement>('[data-testid="workspace-app-popout-btn"]')?.click();
      await Promise.resolve();
    });
    expect(mockNative.openWindow).toHaveBeenCalledWith(expect.objectContaining({ appId: "app-two" }));
    expect(workspaceAppWindowStore.get().zones.right.order).toEqual(["app-one", "app-three"]);

    // Redocking app-two from OS window with target_mode="docked" puts it back in the right stack!
    await act(async () => {
      mockNative.fireRedock("app-two", "ws-1", "docked");
    });
    expect(workspaceAppsSelectionStore.get().activeAppId).toBeNull();
    expect(workspaceAppWindowStore.get().zones.right.order).toEqual(["app-one", "app-three", "app-two"]);

    // Undocking app-two to full tab again leaves app-one and app-three in the right stack!
    await act(async () => {
      workspaceAppWindowStore.undockToTab(app2.app_id, "ws-1", { width: 1280, height: 800 });
      workspaceAppsSelectionStore.openApp("ws-1", app2.app_id);
    });
    expect(workspaceAppsSelectionStore.get().activeAppId).toBe("app-two");
    expect(workspaceAppWindowStore.get().zones.right.order).toEqual(["app-one", "app-three"]);

    // External stop of app-three removes it from the stack cleanly, leaving app-one full-height docked.
    await act(async () => {
      __seedAllAppsForTest({ active: [app1, app2], saved: [] });
      __seedWorkspaceAppsForTest("ws-1", { active: [app1, app2], saved: [] });
      await Promise.resolve();
    });
    expect(workspaceAppWindowStore.get().zones.right.order).toEqual(["app-one"]);
    expect(host.querySelector('[data-testid="workspace-app-dock-stack-divider-0"]')).toBeNull();
  });

  it("keeps docked mode with aria-current on sidebar click, opens full apps full, and unsnaps docked header on drag past threshold", async () => {
    const dockedApp = makeActiveApp({ app_id: "app-docked", title: "Docked App" });
    const fullApp = makeActiveApp({ app_id: "app-full", title: "Full App" });
    __seedAllAppsForTest({ active: [dockedApp, fullApp], saved: [] });
    __seedWorkspaceAppsForTest("ws-1", { active: [dockedApp, fullApp], saved: [] });
    workspaceAppWindowStore.dockApp(dockedApp.app_id, "ws-1", "right", { viewport: { width: 1280, height: 800 } });

    const Harness = () => {
      const activeId = workspaceAppsSelectionStore.get().activeAppId;
      return (
        <>
          <WorkspaceAppAttachmentRow app={dockedApp} workspaceId="ws-1" isActive={activeId === dockedApp.app_id} insetPx={0} sortable={false} onOpen={(ws, id) => workspaceAppsSelectionStore.openApp(ws, id)} onClose={vi.fn()} />
          <WorkspaceAppAttachmentRow app={fullApp} workspaceId="ws-1" isActive={activeId === fullApp.app_id} insetPx={0} sortable={false} onOpen={(ws, id) => workspaceAppsSelectionStore.openApp(ws, id)} onClose={vi.fn()} />
          <WorkspaceAppHostLayer mainView="workspace" navigationReady workspaces={[makeWorkspace()]} activeWorkspaceId="ws-1" tabs={{ "tab-dante": makeAgentTab() }} onActivateWorkspace={vi.fn()} onClearOverlays={vi.fn()}><div>Chat</div></WorkspaceAppHostLayer>
        </>
      );
    };
    const host = await renderNode(<Harness />);
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Docked App"]')?.click(); });
    await renderNode(<Harness />);
    expect(workspaceAppWindowStore.get().entries[dockedApp.app_id]?.mode).toBe("docked");
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="Docked App"]')?.getAttribute("aria-current")).toBe("page");
    expect(host.querySelector(`[data-testid="workspace-app-surface-${dockedApp.app_id}"]`)?.getAttribute("data-app-focus-highlight")).toBe("true");
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Full App"]')?.click(); });
    await renderNode(<Harness />);
    expect(host.querySelector(`[data-testid="workspace-app-surface-${fullApp.app_id}"]`)?.getAttribute("data-window-mode")).toBe("full");

    // Docked header click (<8px) does nothing; drag >= 8px unsnaps to floating at previous floating size.
    const dockedHeader = host.querySelector<HTMLElement>(`[data-testid="workspace-app-surface-${dockedApp.app_id}"] [data-testid="workspace-app-header"]`)!;
    await act(async () => { dispatchPointer(dockedHeader, "pointerdown", { clientX: 1000, clientY: 20 }); dispatchPointer(window, "pointermove", { clientX: 1003, clientY: 22 }); dispatchPointer(window, "pointerup", { clientX: 1003, clientY: 22 }); });
    expect(workspaceAppWindowStore.get().entries[dockedApp.app_id]?.mode).toBe("docked");
    await act(async () => { dispatchPointer(dockedHeader, "pointerdown", { clientX: 1000, clientY: 20 }); dispatchPointer(window, "pointermove", { clientX: 900, clientY: 160 }); dispatchPointer(window, "pointerup", { clientX: 900, clientY: 160 }); });
    expect(workspaceAppWindowStore.get().entries[dockedApp.app_id]?.mode).toBe("floating");
  });
});
