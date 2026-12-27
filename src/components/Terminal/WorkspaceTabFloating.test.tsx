import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiConfig, FontConfig, Tab, TerminalConfigSettings, ThemeConfig, Workspace } from "../../lib/types";
import { forwardTerminalFallback } from "../../lib/terminalFallbackInput";
import { WorkspaceAppHostLayer } from "../Apps/WorkspaceAppHostLayer";
import {
  DOCK_LAYOUT_STORAGE_KEY,
  surfaceWindowStore,
} from "../Apps/workspaceAppWindowStore";
import { getSurfaceEntry, tabSurface } from "../Apps/surfaceWindowModel";
import { WorkspaceTabLayer } from "./WorkspaceTabLayer";
import { FloatingTabCompactHeader, TabWindowControls, useTabWindowContext } from "./TabWindowChrome";
import { activateSidebarTab } from "./tabWindowActions";

const mountCounts = new Map<string, number>();

vi.mock("../../lib/bridge", () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
  listen: vi.fn().mockResolvedValue(() => {}),
  IS_WEB: false,
}));

vi.mock("../../lib/workspaceApps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/workspaceApps")>()),
  useAllApps: () => ({ active: [], loaded: true, loading: false }),
  useWorkspaceApps: () => ({ active: [], loaded: true, loading: false }),
  useWorkspaceAppsSelection: () => ({ activeAppId: null, activeAppWorkspaceId: null }),
  subscribeWorkspaceAppPlacement: () => () => {},
  workspaceAppsSelectionStore: {
    subscribeActivation: () => () => {},
    get: () => ({ activeAppId: null, activeAppWorkspaceId: null }),
    openApp: vi.fn(),
    closeApp: vi.fn(),
    close: vi.fn(),
    rememberAppPeer: vi.fn(),
    getAppPeer: () => null,
  },
  resolveAppScope: () => ({ kind: "general" }),
}));

vi.mock("../Apps/workspaceAppNativeWindows", () => ({
  isNativeDesktopAppWindowsSupported: () => false,
  closeWorkspaceAppWindow: vi.fn().mockResolvedValue(undefined),
  focusWorkspaceAppWindow: vi.fn().mockResolvedValue(false),
  getRememberedDetachedApp: () => null,
  markRememberedDetachedState: vi.fn(),
  openWorkspaceAppWindow: vi.fn().mockResolvedValue(null),
  restoreRememberedDetachedApps: vi.fn().mockResolvedValue(undefined),
  subscribeWorkspaceAppRedock: vi.fn().mockResolvedValue(() => {}),
  subscribeWorkspaceAppWindowBounds: vi.fn().mockResolvedValue(() => {}),
  subscribeWorkspaceAppWindowClosed: vi.fn().mockResolvedValue(() => {}),
  subscribeWorkspaceAppWindowDrag: vi.fn().mockResolvedValue(() => {}),
  updateRememberedDetachedBounds: vi.fn(),
  upsertRememberedDetachedApp: vi.fn(),
}));

const mockTabsMap: Record<string, Tab> = {};

vi.mock("../../store/multiplexer", () => ({
  useMuxSelector: (selector: (state: { tabs: Record<string, Tab> }) => unknown) =>
    selector({ tabs: mockTabsMap }),
}));

vi.mock("./useLiveTranscriptPanel", () => ({
  useLiveTranscriptHost: () => null,
}));

vi.mock("./TabContent", () => ({
  TabContent: function MockTabContent({
    tab,
    isVisible,
    isFocused,
  }: {
    tab: Tab | undefined;
    isVisible: boolean;
    isFocused: boolean;
  }) {
    const tabWindow = useTabWindowContext();
    useEffect(() => {
      if (!tab) return;
      mountCounts.set(tab.id, (mountCounts.get(tab.id) ?? 0) + 1);
    }, [tab?.id]);
    if (!tab) return null;
    const isSurface = tab.backing?.kind === "surface";
    return (
      <div
        data-testid={`mock-tab-content-${tab.id}`}
        data-visible={String(isVisible)}
        data-focused={String(isFocused)}
        className="flex h-full flex-col"
      >
        {isSurface ? (
          tabWindow && tabWindow.mode !== "full" ? (
            <FloatingTabCompactHeader
              title={tab.title}
              icon={<span data-testid={`surface-icon-${tab.id}`} />}
              chrome={tabWindow}
            />
          ) : null
        ) : (
          <div
            data-testid={`tab-top-bar-${tab.id}`}
            data-window-header={tabWindow && tabWindow.mode !== "full" ? "true" : undefined}
            onPointerDown={
              tabWindow && tabWindow.mode !== "full" ? tabWindow.onHeaderPointerDown : undefined
            }
          >
            <span>{tab.title}</span>
            <button type="button" data-testid={`interactive-btn-${tab.id}`}>
              Action
            </button>
            {tabWindow && tabWindow.mode !== "full" && <TabWindowControls chrome={tabWindow} />}
          </div>
        )}
        <div data-testid={`tab-body-${tab.id}`} className="flex-1">
          {tab.title} body
        </div>
      </div>
    );
  },
}));

const THEME = { background: "#111111", foreground: "#eeeeee", name: "Default" } as ThemeConfig;
const FONT = { family: "monospace", size: 13 } as FontConfig;
const TERM_CFG = {} as TerminalConfigSettings;
const API = { host: "127.0.0.1", port: 7686, token: "t" } as ApiConfig;

function makeTab(id: string, overrides: Partial<Tab> = {}): Tab {
  return {
    id,
    title: id,
    tab_type: "Terminal",
    pty_id: `pty-${id}`,
    cwd: "/repo",
    ...overrides,
  } as Tab;
}

function pointerEvent(type: string, coords: { clientX: number; clientY: number; shiftKey?: boolean }): PointerEvent {
  return new PointerEvent(type, {
    shiftKey: coords.shiftKey ?? false,
    bubbles: true,
    cancelable: true,
    button: 0,
    pointerId: 1,
    clientX: coords.clientX,
    clientY: coords.clientY,
  });
}

describe("WorkspaceTabLayer floating and edge-snapping", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mountCounts.clear();
    for (const k of Object.keys(mockTabsMap)) delete mockTabsMap[k];
    surfaceWindowStore.reset();
    Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    surfaceWindowStore.reset();
  });

  function mockShellRect(el: HTMLElement | null) {
    if (!el) return;
    vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
      left: 240,
      top: 40,
      width: 1040,
      height: 760,
      right: 1280,
      bottom: 800,
      x: 240,
      y: 40,
      toJSON: () => ({}),
    } as DOMRect);
  }

  it("restyles the exact same keyed DOM node with zero remount across full, floating, stuck, docked, and return", async () => {
    const tabA = makeTab("tab-a", { title: "Terminal A" });
    const tabB = makeTab("tab-b", {
      title: "Browser B",
      pty_id: null,
      backing: { kind: "surface", plugin_id: "browser", view_id: "browser", state: {} } as never,
    });
    mockTabsMap[tabA.id] = tabA;
    mockTabsMap[tabB.id] = tabB;
    const workspaces: Workspace[] = [
      { id: "ws-1", name: "Main", tabs: [tabA.id, tabB.id], cwd: "/repo" } as Workspace,
    ];

    await act(async () => {
      root.render(
        <WorkspaceAppHostLayer
          mainView="workspace"
          navigationReady
          workspaces={workspaces}
          activeWorkspaceId="ws-1"
          tabs={mockTabsMap}
          onActivateWorkspace={() => {}}
          onClearOverlays={() => {}}
        >
          <WorkspaceTabLayer
            workspaces={workspaces}
            tabs={mockTabsMap}
            activeWorkspaceId="ws-1"
            activeTabIds={{ "ws-1": tabA.id }}
            focusedTabId={tabA.id}
            prewarmTabIds={new Set([tabA.id, tabB.id])}
            workspaceViewActive
            workspaceCanvasVisible={false}
            coveredByOverlay={false}
            onFocusTab={() => {}}
            onTabPty={() => {}}
            theme={THEME}
            fontConfig={FONT}
            terminalConfig={TERM_CFG}
            usageEnabledByProvider={{}}
            api={API}
            uiFontScale={1}
          />
        </WorkspaceAppHostLayer>,
      );
    });

    const nodeABefore = container.querySelector<HTMLDivElement>('[data-tab-surface="tab-a"]');
    const nodeBBefore = container.querySelector<HTMLDivElement>('[data-tab-surface="tab-b"]');
    expect(nodeABefore).not.toBeNull();
    expect(nodeBBefore).not.toBeNull();
    expect(mountCounts.get("tab-a")).toBe(1);
    expect(mountCounts.get("tab-b")).toBe(1);

    // Float both tabs (terminal + browser)
    await act(async () => {
      surfaceWindowStore.setSurfaceMode(tabSurface("tab-a"), "ws-1", "floating");
      surfaceWindowStore.setSurfaceMode(tabSurface("tab-b"), "ws-1", "floating");
    });

    expect(container.querySelector('[data-tab-surface="tab-a"]')).toBe(nodeABefore);
    expect(container.querySelector('[data-tab-surface="tab-b"]')).toBe(nodeBBefore);
    expect(mountCounts.get("tab-a")).toBe(1);
    expect(mountCounts.get("tab-b")).toBe(1);
    expect(nodeABefore?.dataset.windowMode).toBe("floating");
    expect(nodeBBefore?.dataset.windowMode).toBe("floating");
    // Terminal tab uses TabTopBar as its single header; browser tab renders the 34px compact header.
    expect(nodeABefore?.querySelector('[data-testid="tab-compact-window-header"]')).toBeNull();
    expect(nodeBBefore?.querySelector('[data-testid="tab-compact-window-header"]')).not.toBeNull();

    // Stick left -> Dock right -> Return to full
    await act(async () => {
      surfaceWindowStore.stickFloatingSurface(
        tabSurface("tab-a"),
        "ws-1",
        { x: 240, y: 80, width: 460, height: 400 },
        "left",
      );
    });
    expect(container.querySelector('[data-tab-surface="tab-a"]')).toBe(nodeABefore);
    expect(nodeABefore?.dataset.edgeAnchor).toBe("left");

    await act(async () => {
      surfaceWindowStore.dockSurface(tabSurface("tab-a"), "ws-1", "right");
    });
    expect(container.querySelector('[data-tab-surface="tab-a"]')).toBe(nodeABefore);
    expect(nodeABefore?.dataset.windowMode).toBe("docked");

    await act(async () => {
      surfaceWindowStore.undockSurfaceToFull(tabSurface("tab-a"), "ws-1");
    });
    expect(container.querySelector('[data-tab-surface="tab-a"]')).toBe(nodeABefore);
    expect(nodeABefore?.dataset.windowMode).toBe("full");
    expect(mountCounts.get("tab-a")).toBe(1);
    expect(mountCounts.get("tab-b")).toBe(1);
  });

  it("routes window-level keyboard fallback strictly to the clicked floating tab and never another tab", async () => {
    const tabA = makeTab("tab-a", { title: "Active Terminal" });
    const tabB = makeTab("tab-b", { title: "Floating Terminal" });
    const tabC = makeTab("tab-c", { title: "Floating Browser", pty_id: null });
    mockTabsMap[tabA.id] = tabA;
    mockTabsMap[tabB.id] = tabB;
    mockTabsMap[tabC.id] = tabC;
    const workspaces: Workspace[] = [
      { id: "ws-1", name: "Main", tabs: [tabA.id, tabB.id, tabC.id], cwd: "/repo" } as Workspace,
    ];

    surfaceWindowStore.setSurfaceMode(tabSurface("tab-b"), "ws-1", "floating");
    surfaceWindowStore.setSurfaceMode(tabSurface("tab-c"), "ws-1", "floating");

    const ptyWrites: Array<{ tabId: string; ptyId: string; data: string }> = [];

    function Harness() {
      const [focusedTabId, setFocusedTabId] = useState<string>(tabA.id);
      useEffect(() => {
        const onKeyDown = (e: KeyboardEvent) => {
          const tab = mockTabsMap[focusedTabId];
          if (tab?.pty_id) {
            forwardTerminalFallback(
              e,
              document.activeElement,
              (data) => ptyWrites.push({ tabId: tab.id, ptyId: tab.pty_id!, data }),
              "terminal",
            );
          }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
      }, [focusedTabId]);

      return (
        <WorkspaceAppHostLayer
          mainView="workspace"
          navigationReady
          workspaces={workspaces}
          activeWorkspaceId="ws-1"
          tabs={mockTabsMap}
          onActivateWorkspace={() => {}}
          onClearOverlays={() => {}}
        >
          <WorkspaceTabLayer
            workspaces={workspaces}
            tabs={mockTabsMap}
            activeWorkspaceId="ws-1"
            activeTabIds={{ "ws-1": tabA.id }}
            focusedTabId={focusedTabId}
            prewarmTabIds={new Set([tabA.id, tabB.id, tabC.id])}
            workspaceViewActive
            workspaceCanvasVisible={false}
            coveredByOverlay={false}
            onFocusTab={setFocusedTabId}
            onTabPty={() => {}}
            theme={THEME}
            fontConfig={FONT}
            terminalConfig={TERM_CFG}
            usageEnabledByProvider={{}}
            api={API}
            uiFontScale={1}
          />
        </WorkspaceAppHostLayer>
      );
    }

    await act(async () => {
      root.render(<Harness />);
    });

    // Click inside floating Terminal Tab B -> keydown goes ONLY to tab-b
    const bodyB = container.querySelector<HTMLElement>('[data-testid="tab-body-tab-b"]')!;
    await act(async () => {
      bodyB.dispatchEvent(pointerEvent("pointerdown", { clientX: 500, clientY: 200 }));
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "x", bubbles: true, cancelable: true }));
    });
    expect(ptyWrites).toEqual([{ tabId: "tab-b", ptyId: "pty-tab-b", data: "x" }]);

    // Click inside floating Browser Tab C (no PTY) -> keydown goes to NEITHER tab-a nor tab-b
    const bodyC = container.querySelector<HTMLElement>('[data-testid="tab-body-tab-c"]')!;
    await act(async () => {
      bodyC.dispatchEvent(pointerEvent("pointerdown", { clientX: 520, clientY: 220 }));
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "y", bubbles: true, cancelable: true }));
    });
    expect(ptyWrites).toHaveLength(1);

    // Click back into active Full Tab A -> keydown goes ONLY to tab-a
    const bodyA = container.querySelector<HTMLElement>('[data-testid="tab-body-tab-a"]')!;
    await act(async () => {
      bodyA.dispatchEvent(pointerEvent("pointerdown", { clientX: 300, clientY: 200 }));
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", bubbles: true, cancelable: true }));
    });
    expect(ptyWrites).toEqual([
      { tabId: "tab-b", ptyId: "pty-tab-b", data: "x" },
      { tabId: "tab-a", ptyId: "pty-tab-a", data: "z" },
    ]);
  });

  it("treats active-or-floating visibility and inert properly while main is covered by an app overlay", async () => {
    const tabA = makeTab("tab-a");
    const tabB = makeTab("tab-b");
    const tabC = makeTab("tab-c");
    mockTabsMap[tabA.id] = tabA;
    mockTabsMap[tabB.id] = tabB;
    mockTabsMap[tabC.id] = tabC;
    const workspaces: Workspace[] = [
      { id: "ws-1", name: "Main", tabs: [tabA.id, tabB.id, tabC.id], cwd: "/repo" } as Workspace,
    ];

    surfaceWindowStore.setSurfaceMode(tabSurface("tab-b"), "ws-1", "floating");
    surfaceWindowStore.dockSurface(tabSurface("tab-c"), "ws-1", "right");

    await act(async () => {
      root.render(
        <WorkspaceAppHostLayer
          mainView="workspace"
          navigationReady
          workspaces={workspaces}
          activeWorkspaceId="ws-1"
          tabs={mockTabsMap}
          onActivateWorkspace={() => {}}
          onClearOverlays={() => {}}
        >
          <WorkspaceTabLayer
            workspaces={workspaces}
            tabs={mockTabsMap}
            activeWorkspaceId="ws-1"
            activeTabIds={{ "ws-1": tabA.id }}
            focusedTabId={tabB.id}
            prewarmTabIds={new Set()}
            workspaceViewActive
            workspaceCanvasVisible={false}
            coveredByOverlay
            onFocusTab={() => {}}
            onTabPty={() => {}}
            theme={THEME}
            fontConfig={FONT}
            terminalConfig={TERM_CFG}
            usageEnabledByProvider={{}}
            api={API}
            uiFontScale={1}
          />
        </WorkspaceAppHostLayer>,
      );
    });

    const nodeA = container.querySelector<HTMLElement>('[data-tab-surface="tab-a"]')!;
    const nodeB = container.querySelector<HTMLElement>('[data-tab-surface="tab-b"]')!;
    const nodeC = container.querySelector<HTMLElement>('[data-tab-surface="tab-c"]')!;

    // Full Tab A is covered by overlay -> inert
    expect(nodeA.hasAttribute("inert")).toBe(true);
    // Floating Tab B and Docked Tab C remain visible and interactive (not inert, not layer-hidden)
    expect(nodeB.hasAttribute("inert")).toBe(false);
    expect(nodeB.getAttribute("data-layer-hidden")).toBeNull();
    expect(nodeB.querySelector('[data-testid="mock-tab-content-tab-b"]')?.getAttribute("data-visible")).toBe("true");
    expect(nodeC.hasAttribute("inert")).toBe(false);
    expect(nodeC.getAttribute("data-layer-hidden")).toBeNull();
    expect(nodeC.querySelector('[data-testid="mock-tab-content-tab-c"]')?.getAttribute("data-visible")).toBe("true");
  });

  it("shows snap ghost on drag, respects 8px unsnap threshold, persists on drag/resize end only, and plays focus ring on sidebar click", async () => {
    const tabA = makeTab("tab-a");
    const tabB = makeTab("tab-b");
    mockTabsMap[tabA.id] = tabA;
    mockTabsMap[tabB.id] = tabB;
    const workspaces: Workspace[] = [
      { id: "ws-1", name: "Main", tabs: [tabA.id, tabB.id], cwd: "/repo" } as Workspace,
    ];
    surfaceWindowStore.setSurfaceMode(tabSurface("tab-b"), "ws-1", "floating");

    const setActiveTab = vi.fn();
    const setFocusedTab = vi.fn();

    await act(async () => {
      root.render(
        <WorkspaceAppHostLayer
          mainView="workspace"
          navigationReady
          workspaces={workspaces}
          activeWorkspaceId="ws-1"
          tabs={mockTabsMap}
          onActivateWorkspace={() => {}}
          onClearOverlays={() => {}}
        >
          <WorkspaceTabLayer
            workspaces={workspaces}
            tabs={mockTabsMap}
            activeWorkspaceId="ws-1"
            activeTabIds={{ "ws-1": tabA.id }}
            focusedTabId={tabA.id}
            prewarmTabIds={new Set()}
            workspaceViewActive
            workspaceCanvasVisible={false}
            coveredByOverlay={false}
            onFocusTab={setFocusedTab}
            onTabPty={() => {}}
            theme={THEME}
            fontConfig={FONT}
            terminalConfig={TERM_CFG}
            usageEnabledByProvider={{}}
            api={API}
            uiFontScale={1}
          />
        </WorkspaceAppHostLayer>,
      );
    });

    const shell = container.querySelector<HTMLElement>('[data-testid="workspace-app-host-shell"]');
    mockShellRect(shell);

    const setItemSpy = vi.spyOn(window.localStorage, "setItem");
    const headerB = container.querySelector<HTMLElement>('[data-testid="tab-top-bar-tab-b"]')!;
    const interactiveBtnB = container.querySelector<HTMLElement>('[data-testid="interactive-btn-tab-b"]')!;

    // Clicking an interactive control inside TabTopBar must not start a drag
    await act(async () => {
      interactiveBtnB.dispatchEvent(pointerEvent("pointerdown", { clientX: 810, clientY: 100 }));
      window.dispatchEvent(pointerEvent("pointermove", { clientX: 600, clientY: 200 }));
      window.dispatchEvent(pointerEvent("pointerup", { clientX: 600, clientY: 200 }));
    });
    expect(container.querySelector('[data-testid="workspace-app-snap-preview"]')).toBeNull();

    // Drag floating tab toward left shell edge -> shows snap ghost, zero storage writes during move
    setItemSpy.mockClear();
    await act(async () => {
      headerB.dispatchEvent(pointerEvent("pointerdown", { clientX: 800, clientY: 100 }));
    });
    await act(async () => {
      window.dispatchEvent(pointerEvent("pointermove", { clientX: 250, clientY: 160 }));
    });
    expect(setItemSpy).not.toHaveBeenCalled();
    const ghost = container.querySelector<HTMLElement>('[data-testid="workspace-app-snap-preview"]');
    expect(ghost).not.toBeNull();
    expect(ghost?.dataset.snapKind).toBe("stick");
    expect(ghost?.dataset.snapEdge).toBe("left");

    // Release -> sticks flush to left edge and persists once on drag end
    await act(async () => {
      window.dispatchEvent(pointerEvent("pointerup", { clientX: 250, clientY: 160 }));
    });
    expect(setItemSpy).toHaveBeenCalled();
    const stuckEntry = getSurfaceEntry(surfaceWindowStore.get(), tabSurface("tab-b"));
    expect(stuckEntry?.edgeAnchor).toBe("left");
    expect(stuckEntry?.floating.x).toBe(240);

    // Resize writes only on pointerup, never during pointermove
    setItemSpy.mockClear();
    const resizeBtn = container.querySelector<HTMLElement>('[data-testid="tab-window-resize-tab-b"]')!;
    await act(async () => {
      resizeBtn.dispatchEvent(pointerEvent("pointerdown", { clientX: 700, clientY: 500 }));
    });
    await act(async () => {
      window.dispatchEvent(pointerEvent("pointermove", { clientX: 760, clientY: 540 }));
    });
    expect(setItemSpy).not.toHaveBeenCalled();
    await act(async () => {
      window.dispatchEvent(pointerEvent("pointerup", { clientX: 760, clientY: 540 }));
    });
    expect(setItemSpy).toHaveBeenCalledWith(DOCK_LAYOUT_STORAGE_KEY, expect.any(String));

    // Rehydrate restores persisted rect & anchor across restart
    const savedWidth = getSurfaceEntry(surfaceWindowStore.get(), tabSurface("tab-b"))!.floating.width;
    await act(async () => {
      surfaceWindowStore.rehydrateFromStorage(
        { width: 1280, height: 800 },
        { left: 240, top: 40, width: 1040, height: 760 },
      );
    });
    const restored = getSurfaceEntry(surfaceWindowStore.get(), tabSurface("tab-b"));
    expect(restored?.mode).toBe("floating");
    expect(restored?.edgeAnchor).toBe("left");
    expect(restored?.floating.width).toBe(savedWidth);

    // Sidebar row click keeps floating mode, updates focused_tab_id, and triggers one-shot focus highlight
    setActiveTab.mockClear();
    setFocusedTab.mockClear();
    const surfaceB = container.querySelector<HTMLElement>('[data-tab-surface="tab-b"]')!;
    await act(async () => {
      activateSidebarTab("ws-1", "tab-b", { setActiveTab, setFocusedTab });
    });
    expect(setActiveTab).not.toHaveBeenCalled();
    expect(setFocusedTab).toHaveBeenCalledWith("tab-b");
    expect(getSurfaceEntry(surfaceWindowStore.get(), tabSurface("tab-b"))?.mode).toBe("floating");
    expect(surfaceB.dataset.appFocusHighlight).toBe("true");
    await act(async () => {
      const animEnd = new Event("animationend");
      Object.defineProperty(animEnd, "animationName", { value: "app-surface-focus-ring" });
      surfaceB.dispatchEvent(animEnd);
    });
    expect(surfaceB.dataset.appFocusHighlight).toBeUndefined();

    // Dock right, verify <8px drag stays docked and >=8px unsnaps to floating
    await act(async () => {
      surfaceWindowStore.dockSurface(tabSurface("tab-b"), "ws-1", "right");
    });
    expect(getSurfaceEntry(surfaceWindowStore.get(), tabSurface("tab-b"))?.mode).toBe("docked");
    await act(async () => {
      headerB.dispatchEvent(pointerEvent("pointerdown", { clientX: 1000, clientY: 60 }));
      window.dispatchEvent(pointerEvent("pointermove", { clientX: 996, clientY: 60 }));
      window.dispatchEvent(pointerEvent("pointerup", { clientX: 996, clientY: 60 }));
    });
    expect(getSurfaceEntry(surfaceWindowStore.get(), tabSurface("tab-b"))?.mode).toBe("docked");

    await act(async () => {
      headerB.dispatchEvent(pointerEvent("pointerdown", { clientX: 1000, clientY: 60 }));
      window.dispatchEvent(pointerEvent("pointermove", { clientX: 900, clientY: 120, shiftKey: true }));
      window.dispatchEvent(pointerEvent("pointerup", { clientX: 900, clientY: 120, shiftKey: true }));
    });
    expect(getSurfaceEntry(surfaceWindowStore.get(), tabSurface("tab-b"))?.mode).toBe("floating");

    setItemSpy.mockRestore();
  });

  it("keeps a floating tab header drag alive across mid-drag lostpointercapture while primary button stays held, previews dock-right, and commits docked mode", async () => {
    const tabA = makeTab("tab-a");
    const tabB = makeTab("tab-b");
    mockTabsMap[tabA.id] = tabA;
    mockTabsMap[tabB.id] = tabB;
    const workspaces: Workspace[] = [
      { id: "ws-1", name: "Main", tabs: [tabA.id, tabB.id], cwd: "/repo" } as Workspace,
    ];
    surfaceWindowStore.setSurfaceMode(tabSurface("tab-b"), "ws-1", "floating");

    await act(async () => {
      root.render(
        <WorkspaceAppHostLayer
          mainView="workspace"
          navigationReady
          workspaces={workspaces}
          activeWorkspaceId="ws-1"
          tabs={mockTabsMap}
          onActivateWorkspace={() => {}}
          onClearOverlays={() => {}}
        >
          <WorkspaceTabLayer
            workspaces={workspaces}
            tabs={mockTabsMap}
            activeWorkspaceId="ws-1"
            activeTabIds={{ "ws-1": tabA.id }}
            focusedTabId={tabA.id}
            prewarmTabIds={new Set()}
            workspaceViewActive
            workspaceCanvasVisible={false}
            coveredByOverlay={false}
            onFocusTab={() => {}}
            onTabPty={() => {}}
            theme={THEME}
            fontConfig={FONT}
            terminalConfig={TERM_CFG}
            usageEnabledByProvider={{}}
            api={API}
            uiFontScale={1}
          />
        </WorkspaceAppHostLayer>,
      );
    });

    const shell = container.querySelector<HTMLElement>('[data-testid="workspace-app-host-shell"]');
    mockShellRect(shell);
    const headerB = container.querySelector<HTMLElement>('[data-testid="tab-top-bar-tab-b"]')!;
    const surfaceB = container.querySelector<HTMLElement>('[data-tab-surface="tab-b"]')!;

    await act(async () => {
      headerB.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 1,
          pointerType: "mouse",
          clientX: 800,
          clientY: 100,
        }),
      );
      headerB.dispatchEvent(
        new PointerEvent("lostpointercapture", {
          bubbles: true,
          buttons: 1,
          pointerId: 1,
          pointerType: "mouse",
          clientX: 820,
          clientY: 100,
        }),
      );
      window.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          buttons: 1,
          pointerId: 1,
          pointerType: "mouse",
          clientX: 1270,
          clientY: 320,
        }),
      );
    });

    expect(surfaceB.dataset.dragging).toBe("true");
    const ghost = container.querySelector<HTMLElement>('[data-testid="workspace-app-snap-preview"]');
    expect(ghost?.dataset.snapKind).toBe("dock");
    expect(ghost?.dataset.dockZone).toBe("right");
    expect(ghost?.dataset.state).toBe("active");

    await act(async () => {
      window.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          buttons: 0,
          pointerId: 1,
          pointerType: "mouse",
          clientX: 1270,
          clientY: 320,
        }),
      );
    });

    expect(getSurfaceEntry(surfaceWindowStore.get(), tabSurface("tab-b"))?.mode).toBe("docked");
    expect(document.documentElement.dataset.surfacePointerShield).toBeUndefined();
  });

  it("fills an emptied main pane with an offer to open or place a tab, and hands placement to the full-pane handler", async () => {
    const tabA = makeTab("tab-a", { title: "Docked A" });
    const tabB = makeTab("tab-b", { title: "Shell B" });
    mockTabsMap[tabA.id] = tabA;
    mockTabsMap[tabB.id] = tabB;
    const workspaces: Workspace[] = [{ id: "ws-1", name: "Main", tabs: [tabA.id, tabB.id], cwd: "/repo" } as Workspace];
    const onNewTab = vi.fn();
    const onReturnTabToFull = vi.fn();

    await act(async () => {
      root.render(
        <WorkspaceAppHostLayer
          mainView="workspace"
          navigationReady
          workspaces={workspaces}
          activeWorkspaceId="ws-1"
          tabs={mockTabsMap}
          onActivateWorkspace={() => {}}
          onClearOverlays={() => {}}
        >
          <WorkspaceTabLayer
            workspaces={workspaces}
            tabs={mockTabsMap}
            activeWorkspaceId="ws-1"
            activeTabIds={{ "ws-1": tabA.id }}
            focusedTabId={tabA.id}
            prewarmTabIds={new Set()}
            workspaceViewActive
            workspaceCanvasVisible={false}
            coveredByOverlay={false}
            onFocusTab={() => {}}
            onReturnTabToFull={onReturnTabToFull}
            onNewTab={onNewTab}
            onTabPty={() => {}}
            theme={THEME}
            fontConfig={FONT}
            terminalConfig={TERM_CFG}
            usageEnabledByProvider={{}}
            api={API}
            uiFontScale={1}
          />
        </WorkspaceAppHostLayer>,
      );
    });
    const emptyPane = () => container.querySelector<HTMLElement>('section[aria-label="No tab open"]');
    expect(emptyPane()).toBeNull();

    await act(async () => {
      surfaceWindowStore.dockSurface(tabSurface("tab-a"), "ws-1", "right");
    });
    const pane = emptyPane()!;
    expect(pane).not.toBeNull();
    const choices = Array.from(pane.querySelectorAll<HTMLButtonElement>("button"));
    expect(choices.map((button) => button.getAttribute("aria-label") ?? button.textContent?.trim())).toEqual(["Open a tab here", "Show Shell B here"]);

    await act(async () => choices[0].click());
    expect(onNewTab).toHaveBeenCalledTimes(1);
    await act(async () => choices[1].click());
    expect(onReturnTabToFull).toHaveBeenCalledWith("ws-1", "tab-b");

    await act(async () => {
      surfaceWindowStore.undockSurfaceToFull(tabSurface("tab-a"), "ws-1");
    });
    expect(emptyPane()).toBeNull();
  });
});
