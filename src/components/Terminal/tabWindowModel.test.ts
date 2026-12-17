import { describe, expect, it } from "vitest";
import {
  appSurface,
  createEmptyDockZones,
  createInitialWindowState,
  dockSurface,
  setSurfaceWindowMode,
  surfaceKey,
  tabSurface,
} from "../Apps/surfaceWindowModel";
import {
  computeDockedSurfaceSlots,
  resolveSidebarTabRowActive,
  resolveTabLayerVisibility,
  resolveTabSidebarClick,
  resolveTabSidebarDragOut,
} from "./tabWindowModel";
import { buildTabMenu, TAB_MENU_LABELS } from "./tabMenuModel";
import type { Tab } from "../../lib/types";

function makeTab(overrides: Partial<Tab> = {}): Tab {
  return {
    id: "tab-1",
    title: "Shell",
    tab_type: "Terminal",
    pty_id: "pty-1",
    cwd: "/repo",
    ...overrides,
  } as Tab;
}

describe("resolveTabLayerVisibility", () => {
  it("keeps floating tabs visible and non-inert even when inactive, canvas open, or covered by app overlay", () => {
    const vis = resolveTabLayerVisibility({
      mode: "floating",
      isActiveTab: false,
      workspaceViewActive: false,
      workspaceCanvasVisible: true,
      coveredByOverlay: true,
    });
    expect(vis).toEqual({
      isVisible: true,
      inert: false,
      dataLayerHidden: undefined,
      dataMotion: undefined,
    });
  });

  it("keeps right-docked tabs visible and non-inert in workspace view regardless of active tab or main overlay", () => {
    const visible = resolveTabLayerVisibility({
      mode: "docked",
      isActiveTab: false,
      workspaceViewActive: true,
      workspaceCanvasVisible: true,
      coveredByOverlay: true,
    });
    expect(visible).toEqual({
      isVisible: true,
      inert: false,
      dataLayerHidden: undefined,
      dataMotion: undefined,
    });

    const hidden = resolveTabLayerVisibility({
      mode: "docked",
      isActiveTab: true,
      workspaceViewActive: false,
      workspaceCanvasVisible: false,
      coveredByOverlay: false,
    });
    expect(hidden).toEqual({
      isVisible: false,
      inert: true,
      dataLayerHidden: "true",
      dataMotion: "paused",
    });
  });

  it("preserves full-mode visibility and inert semantics when covered by overlay", () => {
    expect(
      resolveTabLayerVisibility({
        mode: "full",
        isActiveTab: true,
        workspaceViewActive: true,
        workspaceCanvasVisible: false,
        coveredByOverlay: false,
      }),
    ).toEqual({
      isVisible: true,
      inert: false,
      dataLayerHidden: undefined,
      dataMotion: undefined,
    });

    expect(
      resolveTabLayerVisibility({
        mode: "full",
        isActiveTab: true,
        workspaceViewActive: true,
        workspaceCanvasVisible: false,
        coveredByOverlay: true,
      }),
    ).toEqual({
      isVisible: true,
      inert: true,
      dataLayerHidden: "true",
      dataMotion: "paused",
    });

    expect(
      resolveTabLayerVisibility({
        mode: "full",
        isActiveTab: true,
        workspaceViewActive: true,
        workspaceCanvasVisible: false,
        coveredByOverlay: false,
        mainCovered: true,
      }),
    ).toEqual({
      isVisible: true,
      inert: false,
      dataLayerHidden: "true",
      dataMotion: "paused",
    });

    expect(
      resolveTabLayerVisibility({
        mode: "full",
        isActiveTab: false,
        workspaceViewActive: true,
        workspaceCanvasVisible: false,
        coveredByOverlay: false,
      }),
    ).toEqual({
      isVisible: false,
      inert: true,
      dataLayerHidden: "true",
      dataMotion: "paused",
    });
  });
});

describe("computeDockedSurfaceSlots", () => {
  it("computes aligned pixel and CSS geometry for a mixed app + tab right-dock stack", () => {
    const shell = { left: 240, top: 40, width: 1000, height: 760 };
    const appKey = surfaceKey(appSurface("app-1"));
    const tabKey = surfaceKey(tabSurface("tab-1"));
    const metrics = computeDockedSurfaceSlots([appKey, tabKey], [0.5, 0.5], shell, 420);

    expect(metrics.dividerTops).toHaveLength(1);
    const first = metrics.slotsByKey.get(appKey);
    const second = metrics.slotsByKey.get(tabKey);
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(first?.leftPx).toBe(240 + 1000 - 420);
    expect(first?.widthPx).toBe(420);
    expect(first?.topPx).toBe(40);
    expect(second?.leftPx).toBe(240 + 1000 - 420);
    expect((second?.topPx ?? 0) + (second?.heightPx ?? 0)).toBe(40 + 760);
    expect(first?.index).toBe(0);
    expect(second?.index).toBe(1);
    expect(second?.count).toBe(2);
  });
});

describe("resolveTabSidebarClick and resolveSidebarTabRowActive", () => {
  it("keeps floating and docked tabs in their mode on sidebar click", () => {
    expect(resolveTabSidebarClick("floating")).toBe("focus-windowed");
    expect(resolveTabSidebarClick("docked")).toBe("focus-windowed");
    expect(resolveTabSidebarClick("full")).toBe("activate-full");
    expect(resolveTabSidebarClick(undefined)).toBe("activate-full");
  });

  it("highlights the focused floating/docked tab row and yields the background active row", () => {
    let state = createInitialWindowState();
    state = setSurfaceWindowMode(state, tabSurface("tab-float"), "ws-1", "floating");
    state = dockSurface(state, tabSurface("tab-dock"), "ws-1", "right");

    expect(
      resolveSidebarTabRowActive({
        propIsActive: false,
        tabId: "tab-float",
        focusedTabId: "tab-float",
        windowState: state,
      }),
    ).toBe(true);
    expect(
      resolveSidebarTabRowActive({
        propIsActive: true,
        tabId: "tab-full",
        focusedTabId: "tab-float",
        windowState: state,
      }),
    ).toBe(false);
    expect(
      resolveSidebarTabRowActive({
        propIsActive: true,
        tabId: "tab-full",
        focusedTabId: "tab-full",
        windowState: state,
      }),
    ).toBe(true);
    expect(
      resolveSidebarTabRowActive({
        propIsActive: true,
        tabId: "tab-dock",
        focusedTabId: "tab-full",
        windowState: state,
      }),
    ).toBe(false);
  });
});

describe("resolveTabSidebarDragOut", () => {
  const shellRect = { left: 260, top: 38, width: 1020, height: 762 };
  const viewport = { width: 1280, height: 800 };
  const dock = {
    zones: createEmptyDockZones(),
    liveKeys: new Set<string>(),
    sidebarWidth: 0,
    viewport,
    movingKey: surfaceKey(tabSurface("tab-drag")),
  };

  it("stays in sidebar reorder mode until pointer passes sidebar right edge by 8px", () => {
    expect(
      resolveTabSidebarDragOut({
        pointer: { x: 267, y: 200 },
        sidebarRight: 260,
        shellRect,
        viewport,
        overComposer: false,
        dock,
      }),
    ).toEqual({ stage: "sidebar" });

    const crossed = resolveTabSidebarDragOut({
      pointer: { x: 268, y: 200 },
      sidebarRight: 260,
      shellRect,
      viewport,
      overComposer: false,
      dock,
    });
    expect(crossed.stage).toBe("content");
  });

  it("yields to chat composer mention drops when pointer is over a composer", () => {
    expect(
      resolveTabSidebarDragOut({
        pointer: { x: 640, y: 700 },
        sidebarRight: 260,
        shellRect,
        viewport,
        overComposer: true,
        dock,
      }),
    ).toEqual({ stage: "composer" });
  });

  it("snaps to right dock and left/top/bottom edges with the shared edge-snap model", () => {
    const rightDock = resolveTabSidebarDragOut({
      pointer: { x: 1250, y: 300 },
      sidebarRight: 260,
      shellRect,
      viewport,
      overComposer: false,
      dock,
    });
    expect(rightDock.stage).toBe("content");
    if (rightDock.stage === "content") {
      expect(rightDock.snap.kind).toBe("dock");
      if (rightDock.snap.kind === "dock") {
        expect(rightDock.snap.zone).toBe("right");
      }
    }

    const leftStick = resolveTabSidebarDragOut({
      pointer: { x: 272, y: 300 },
      sidebarRight: 260,
      shellRect,
      viewport,
      overComposer: false,
      dock,
    });
    expect(leftStick.stage).toBe("content");
    if (leftStick.stage === "content") {
      expect(leftStick.snap.kind).toBe("stick");
      if (leftStick.snap.kind === "stick") {
        expect(leftStick.snap.anchor).toBe("left");
        expect(leftStick.snap.rect.x).toBe(260);
      }
    }

    const openContent = resolveTabSidebarDragOut({
      pointer: { x: 700, y: 360 },
      sidebarRight: 260,
      shellRect,
      viewport,
      overComposer: false,
      dock,
    });
    expect(openContent.stage).toBe("content");
    if (openContent.stage === "content") {
      expect(openContent.snap.kind).toBe("none");
      expect(openContent.floatingRect.width).toBe(460);
      expect(openContent.floatingRect.height).toBe(400);
    }
  });
});

describe("buildTabMenu window and narrow panel items", () => {
  const baseInput = {
    tab: makeTab(),
    surface: "header" as const,
    status: null,
    descriptor: undefined,
    descriptors: [],
    activity: null,
    orchestrators: [],
    canRename: true,
    canClose: true,
    pluginTabMenu: { items: [], bindings: {}, receiverTargets: {} },
    telegramThread: null,
  };

  // Placement lives in the Move submenu; read its entries in place of the root.
  const moveEntries = (entries: ReturnType<typeof buildTabMenu>) => {
    const move = entries.find((e) => e.id === "move");
    return move?.kind === "submenu" ? move.entries : [];
  };

  it("keeps placement inside one Move submenu", () => {
    const entries = buildTabMenu({ ...baseInput, window: { mode: "full" } });
    expect(entries.find((e) => e.id === "move")).toMatchObject({ kind: "submenu", label: TAB_MENU_LABELS.move });
    expect(entries.some((e) => e.id === "float-tab" || e.id === "dock-right")).toBe(false);
  });

  it("shows Iris-specified labels for full, floating, and stacked docked modes", () => {
    const fullIds = moveEntries(buildTabMenu({ ...baseInput, window: { mode: "full" } })).map((e) =>
      e.kind === "item" ? `${e.id}:${e.label}` : e.id,
    );
    expect(fullIds).toContain(`float-tab:${TAB_MENU_LABELS.floatTab}`);
    expect(fullIds).toContain(`dock-right:${TAB_MENU_LABELS.dockRight}`);
    expect(fullIds.some((id) => id.startsWith("return-to-full"))).toBe(false);

    const floatingIds = moveEntries(buildTabMenu({ ...baseInput, window: { mode: "floating" } })).map((e) =>
      e.kind === "item" ? `${e.id}:${e.label}` : e.id,
    );
    expect(floatingIds).toContain(`dock-right:${TAB_MENU_LABELS.dockRight}`);
    expect(floatingIds).toContain(`return-to-full:${TAB_MENU_LABELS.returnToFull}`);
    expect(floatingIds.some((id) => id.startsWith("float-tab"))).toBe(false);

    const dockedStacked = moveEntries(buildTabMenu({
      ...baseInput,
      window: { mode: "docked", dockedIndex: 0, dockedCount: 2 },
    }));
    const up = dockedStacked.find((e) => e.id === "move-dock-up");
    const down = dockedStacked.find((e) => e.id === "move-dock-down");
    expect(up?.kind === "item" && up.label).toBe(TAB_MENU_LABELS.moveUpInDock);
    expect(up?.kind === "item" && up.disabled).toBe(true);
    expect(down?.kind === "item" && down.label).toBe(TAB_MENU_LABELS.moveDownInDock);
    expect(down?.kind === "item" && down.disabled).toBe(false);
  });

  it("includes Documents and Changes entries when narrowPanels are provided", () => {
    const entries = buildTabMenu({
      ...baseInput,
      window: { mode: "floating" },
      narrowPanels: { documentsLabel: "Documents (3)", changesLabel: "Changes (+12 -4)" },
    });
    expect(entries.find((e) => e.id === "narrow-documents")).toMatchObject({
      kind: "item",
      label: "Documents (3)",
      action: { type: "openDocuments" },
    });
    expect(entries.find((e) => e.id === "narrow-changes")).toMatchObject({
      kind: "item",
      label: "Changes (+12 -4)",
      action: { type: "openChanges" },
    });
  });
});
