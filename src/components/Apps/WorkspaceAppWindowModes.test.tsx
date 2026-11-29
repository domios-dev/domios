import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import type { Tab, Workspace } from "../../lib/types";
import {
  __resetWorkspaceAppsStoreForTest,
  __seedWorkspaceAppsForTest,
  __setWorkspaceAppsClientForTest,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
} from "../../lib/workspaceApps";
import { WorkspaceAppHostLayer } from "./WorkspaceAppHostLayer";
import { WorkspaceAppView } from "./WorkspaceAppView";
import {
  bringFloatingToFront,
  clampFloatingRect,
  clampSplitWidth,
  createInitialWindowState,
  DEFAULT_SPLIT_WIDTH,
  MIN_FLOATING_HEIGHT,
  MIN_FLOATING_WIDTH,
  pruneClosedAppWindows,
  removeAppWindow,
  setAppWindowMode,
  setFloatingCollapsed,
  shouldSnapToRightDock,
} from "./workspaceAppWindowModel";
import {
  SPLIT_WIDTH_STORAGE_KEY,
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

beforeEach(() => {
  __resetWorkspaceAppsStoreForTest();
  workspaceAppWindowStore.reset();
  __setListenForTest(async () => () => {});
  __setInvokeForTest(async () => ({ ok: true }) as never);
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1280 });
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 800 });
});

afterEach(async () => {
  await unmountNode();
  __resetWorkspaceAppsStoreForTest();
  workspaceAppWindowStore.reset();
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

  it("swaps previous docked app cleanly when docking a second app and supports multiple floating z-order", () => {
    const vp = { width: 1280, height: 800 };
    let state = createInitialWindowState();

    state = setAppWindowMode(state, "app-1", "ws-1", "docked", vp);
    expect(state.dockedAppId).toBe("app-1");
    expect(state.entries["app-1"].mode).toBe("docked");

    // Docking app-2 cleanly swaps app-1 out of docked into floating.
    state = setAppWindowMode(state, "app-2", "ws-1", "docked", vp);
    expect(state.dockedAppId).toBe("app-2");
    expect(state.entries["app-2"].mode).toBe("docked");
    expect(state.entries["app-1"].mode).toBe("floating");

    // Multiple floating apps coexist and clicking one brings it to front.
    state = setAppWindowMode(state, "app-3", "ws-1", "floating", vp);
    expect(state.entries["app-3"].floating.zIndex).toBeGreaterThan(state.entries["app-1"].floating.zIndex);

    state = bringFloatingToFront(state, "app-1");
    expect(state.entries["app-1"].floating.zIndex).toBeGreaterThan(state.entries["app-3"].floating.zIndex);

    // Collapsing and expanding floating window preserves mode.
    state = setFloatingCollapsed(state, "app-1", true);
    expect(state.entries["app-1"].floating.collapsed).toBe(true);
    state = setFloatingCollapsed(state, "app-1", false);
    expect(state.entries["app-1"].floating.collapsed).toBe(false);
  });

  it("removes window state on close and prunes closed workspace apps", () => {
    const vp = { width: 1280, height: 800 };
    let state = createInitialWindowState();
    state = setAppWindowMode(state, "app-1", "ws-1", "docked", vp);
    state = setAppWindowMode(state, "app-2", "ws-1", "floating", vp);
    state = setAppWindowMode(state, "app-3", "ws-2", "floating", vp);

    state = removeAppWindow(state, "app-1");
    expect(state.entries["app-1"]).toBeUndefined();
    expect(state.dockedAppId).toBeNull();

    state = pruneClosedAppWindows(state, "ws-1", []);
    expect(state.entries["app-2"]).toBeUndefined();
    expect(state.entries["app-3"]).toBeDefined();
  });
});

describe("WorkspaceAppView clean icon-only header & WorkspaceAppHostLayer 3-mode windowing", () => {
  it("renders a clean quiet icon-only header with quiet owner selector and no red bordered Close button", async () => {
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
    const closeBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Close app"]');

    expect(dockBtn).not.toBeNull();
    expect(floatBtn).not.toBeNull();
    expect(reloadBtn).not.toBeNull();
    expect(moreBtn).not.toBeNull();
    expect(closeBtn).not.toBeNull();

    // All action buttons are quiet icon-only ghosts (no visible text labels, no red is-danger close border).
    for (const btn of [dockBtn, floatBtn, reloadBtn, moreBtn, closeBtn]) {
      expect(btn?.classList.contains("workspace-app-ico-btn")).toBe(true);
      expect(btn?.classList.contains("is-danger")).toBe(false);
      expect(btn?.textContent?.trim()).toBe("");
    }

    // More menu opens with Copy URL and Open handles.
    await act(async () => {
      moreBtn?.click();
    });
    const menuItems = Array.from(host.querySelectorAll('[role="menuitem"]')).map((el) => el.textContent?.trim());
    expect(menuItems.some((text) => text?.includes("Copy URL"))).toBe(true);
    expect(menuItems.some((text) => text?.includes("Open handles"))).toBe(true);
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

    // 3. Docked -> Full Tab
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-full-btn"]')?.click();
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
    expect(snapPreview?.textContent).toContain("Drop here to dock right");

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

  it("keeps the exact iframe mounted when collapsing to floating pill and expanding back", async () => {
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

    const iframeBefore = host.querySelector<HTMLIFrameElement>("iframe");
    expect(iframeBefore).not.toBeNull();

    // Collapse to floating pill.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-collapse-btn"]')?.click();
    });
    const pill = host.querySelector('[data-testid="workspace-app-float-pill"]');
    expect(pill).not.toBeNull();
    expect(pill?.textContent).toContain("Agent Office 3D");
    const iframeWhileCollapsed = host.querySelector<HTMLIFrameElement>("iframe");
    expect(iframeWhileCollapsed).toBe(iframeBefore);
    expect(iframeWhileCollapsed?.parentElement?.classList.contains("is-collapsed-hidden")).toBe(true);

    // Expand back to full floating window.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-expand-btn"]')?.click();
    });
    expect(host.querySelector('[data-testid="workspace-app-float-pill"]')).toBeNull();
    const iframeAfterExpand = host.querySelector<HTMLIFrameElement>("iframe");
    expect(iframeAfterExpand).toBe(iframeBefore);
    expect(iframeAfterExpand?.parentElement?.classList.contains("is-collapsed-hidden")).toBe(false);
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

    // Drag divider 80px left -> increases split width from 440 to 520.
    await act(async () => {
      dispatchPointer(divider!, "pointerdown", { clientX: 840, clientY: 300 });
    });
    expect(iframe?.style.pointerEvents).toBe("none");

    await act(async () => {
      dispatchPointer(window, "pointermove", { clientX: 760, clientY: 300 });
      dispatchPointer(window, "pointerup", { clientX: 760, clientY: 300 });
    });
    expect(workspaceAppWindowStore.get().splitWidth).toBe(520);
    expect(localStorage.getItem(SPLIT_WIDTH_STORAGE_KEY)).toBe("520");
    expect(iframe?.style.pointerEvents).toBe("");

    // Closing the app cleans up its window state cleanly.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-close-btn"]')?.click();
    });
    expect(closeSpy).toHaveBeenCalledWith(app.app_id);
    expect(workspaceAppWindowStore.get().entries[app.app_id]).toBeUndefined();
    expect(workspaceAppWindowStore.get().dockedAppId).toBeNull();
  });
});
