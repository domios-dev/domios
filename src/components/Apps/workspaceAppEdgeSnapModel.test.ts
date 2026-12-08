import { describe, expect, it } from "vitest";
import {
  chooseDragOverlaySnap,
  type EdgeSnapResult,
  computeTearOffDetachedBounds,
  computeTearOffDragHandoff,
  computeUnsnapFloatingRect,
  resolveAppSidebarDragOut,
  resolveEdgeSnap,
  resolveTearOffDecision,
  resolveWindowScreenEdgeContact,
  shouldTearOffToDetachedWindow,
  type DockSnapContext,
  type ShellBounds,
} from "./workspaceAppEdgeSnapModel";
import { detachedOwnerTarget, resolveDetachedOwnerHit } from "./detachedAppDragStore";
import {
  appSurface,
  bringSurfaceFloatingToFront,
  canPruneWorkspaceApps,
  clampAllWindowGeometry,
  computeZoneDropPreview,
  createEmptyDockZones,
  createInitialWindowState,
  detachSurfaceToOsWindow,
  DOCK_DIVIDER_SIZE,
  dockSurface,
  FLOATING_HEADER_HEIGHT,
  getSurfaceEntry,
  MAX_DOCKED_RIGHT_SURFACES,
  MAX_PERSISTED_APP_LAYOUTS,
  moveDockedSurfaceInZone,
  parsePersistedDockLayout,
  pruneClosedAppWindows,
  pruneClosedSurfaceWindows,
  serializePersistedDockLayout,
  setDetachedSurfaceBounds,
  setSurfaceWindowMode,
  stickFloatingApp,
  stickFloatingSurface,
  surfaceKey,
  surfaceSupportsDetachedWindow,
  tabSurface,
  unsnapDockedAppToFloating,
  unsnapDockedSurfaceToFloating,
  updateFloatingRect,
  updateSurfaceFloatingRect,
  type FloatingAppRect,
} from "./workspaceAppWindowModel";

const OFFSET_SHELL: ShellBounds = { left: 260, top: 38, width: 1020, height: 762 };
const CENTER_WINDOW: FloatingAppRect = { x: 520, y: 200, width: 460, height: 400 };
const DEFAULT_VP = { width: 1280, height: 800 };
const EMPTY_DOCK: DockSnapContext = {
  zones: createEmptyDockZones(),
  liveKeys: new Set<string>(),
  sidebarWidth: 0,
  viewport: DEFAULT_VP,
  movingKey: "app-drag",
};

function dockContextFromState(
  state: ReturnType<typeof createInitialWindowState>,
  movingKey = "app-drag",
  viewport = DEFAULT_VP,
): DockSnapContext {
  const liveKeys = new Set<string>();
  for (const key of Object.keys(state.entries)) {
    if (state.entries[key]?.mode === "docked") liveKeys.add(key);
  }
  return {
    zones: state.zones,
    liveKeys,
    sidebarWidth: 0,
    viewport,
    movingKey,
  };
}

describe("workspaceAppEdgeSnapModel", () => {
  it("resolves dock zones using the host shell rect (not window width) and computes exact slot preview rects", () => {
    // Shell right edge is 260 + 1020 = 1280, right zone starts at 1280 - 32 = 1248.
    const justOutside = resolveEdgeSnap({
      pointer: { x: 1247, y: 300 },
      windowRect: CENTER_WINDOW,
      shellRect: OFFSET_SHELL,
      dock: EMPTY_DOCK,
    });
    expect(justOutside.kind).toBe("none");

    // Empty right dock -> full shell height at default rightColWidth (400 at 1280w).
    const emptySnap = resolveEdgeSnap({
      pointer: { x: 1260, y: 200 },
      windowRect: CENTER_WINDOW,
      shellRect: OFFSET_SHELL,
      dock: EMPTY_DOCK,
    });
    expect(emptySnap).toEqual({
      kind: "dock",
      zone: "right",
      insertIndex: 0,
      full: false,
      previewRect: {
        left: 260 + 1020 - 400,
        top: 38,
        width: 400,
        height: 762,
      },
    });

    // With 1 existing docked app, pointer in upper half previews exact top slot, lower half previews exact bottom slot.
    let oneState = createInitialWindowState();
    oneState = dockSurface(oneState, appSurface("existing-1"), "ws-1", "right", { viewport: DEFAULT_VP });
    const oneDocked = dockContextFromState(oneState);
    const expectedSlotHeight = Math.round((762 - DOCK_DIVIDER_SIZE) * 0.5);

    const topSnap = resolveEdgeSnap({
      pointer: { x: 1260, y: 160 },
      windowRect: CENTER_WINDOW,
      shellRect: OFFSET_SHELL,
      dock: oneDocked,
    });
    expect(topSnap).toEqual({
      kind: "dock",
      zone: "right",
      insertIndex: 0,
      full: false,
      previewRect: {
        left: 260 + 1020 - 400,
        top: 38,
        width: 400,
        height: expectedSlotHeight,
      },
    });

    const bottomSnap = resolveEdgeSnap({
      pointer: { x: 1260, y: 620 },
      windowRect: CENTER_WINDOW,
      shellRect: OFFSET_SHELL,
      dock: oneDocked,
    });
    expect(bottomSnap.kind).toBe("dock");
    if (bottomSnap.kind === "dock") {
      expect(bottomSnap.zone).toBe("right");
      expect(bottomSnap.insertIndex).toBe(1);
      expect(bottomSnap.previewRect.width).toBe(400);
      expect(bottomSnap.previewRect.top + bottomSnap.previewRect.height).toBe(800);
    }
  });

  it("respects a narrower shell offset from the right edge of the window", () => {
    // Shell ends at x = 1000 even if window.innerWidth were 1400.
    const narrowShell: ShellBounds = { left: 200, top: 40, width: 800, height: 700 };
    const snap = resolveEdgeSnap({
      pointer: { x: 980, y: 300 },
      windowRect: { x: 400, y: 180, width: 420, height: 340 },
      shellRect: narrowShell,
      dock: EMPTY_DOCK,
    });
    expect(snap.kind).toBe("dock");
    if (snap.kind === "dock") {
      expect(snap.zone).toBe("right");
      expect(snap.previewRect.left + snap.previewRect.width).toBe(1000);
      expect(snap.previewRect.top).toBe(40);
      expect(snap.previewRect.height).toBe(700);
    }
  });

  it("resolves sticky left plus top, bottom, and bottom-right corner dock zones (corner wins overlap)", () => {
    const leftSnap = resolveEdgeSnap({
      pointer: { x: 274, y: 240 },
      windowRect: { x: 266, y: 220, width: 460, height: 380 },
      shellRect: OFFSET_SHELL,
      dock: EMPTY_DOCK,
    });
    expect(leftSnap).toEqual({
      kind: "stick",
      anchor: "left",
      rect: { x: 260, y: 220, width: 460, height: 380 },
      previewRect: { left: 260, top: 220, width: 460, height: 380 },
    });

    const topDock = resolveEdgeSnap({
      pointer: { x: 640, y: 50 },
      windowRect: { x: 520, y: 44, width: 460, height: 380 },
      shellRect: OFFSET_SHELL,
      dock: EMPTY_DOCK,
    });
    expect(topDock.kind).toBe("dock");
    if (topDock.kind === "dock") {
      expect(topDock.zone).toBe("top");
      expect(topDock.previewRect.top).toBe(38);
    }

    const bottomDock = resolveEdgeSnap({
      pointer: { x: 640, y: 780 },
      windowRect: { x: 520, y: 410, width: 460, height: 380 },
      shellRect: OFFSET_SHELL,
      dock: EMPTY_DOCK,
    });
    expect(bottomDock.kind).toBe("dock");
    if (bottomDock.kind === "dock") {
      expect(bottomDock.zone).toBe("bottom");
      expect(bottomDock.previewRect.top + bottomDock.previewRect.height).toBe(800);
    }

    const cornerDock = resolveEdgeSnap({
      pointer: { x: 1220, y: 750 },
      windowRect: { x: 800, y: 400, width: 460, height: 380 },
      shellRect: OFFSET_SHELL,
      dock: EMPTY_DOCK,
    });
    expect(cornerDock.kind).toBe("dock");
    if (cornerDock.kind === "dock") {
      expect(cornerDock.zone).toBe("bottom-right");
    }
  });

  it("handles native detached OS window drag snap and returns none when dragged away", () => {
    const away = resolveEdgeSnap({
      pointer: { x: -120, y: 300 },
      windowRect: { x: -300, y: 200, width: 640, height: 480 },
      shellRect: OFFSET_SHELL,
      dock: EMPTY_DOCK,
      source: "detached",
    });
    expect(away.kind).toBe("none");

    const center = resolveEdgeSnap({
      pointer: { x: 700, y: 400 },
      windowRect: { x: 450, y: 220, width: 520, height: 420 },
      shellRect: OFFSET_SHELL,
      dock: EMPTY_DOCK,
      source: "detached",
    });
    expect(center.kind).toBe("none");

    const rightDock = resolveEdgeSnap({
      pointer: { x: 1250, y: 300 },
      windowRect: { x: 950, y: 180, width: 520, height: 420 },
      shellRect: OFFSET_SHELL,
      dock: EMPTY_DOCK,
      source: "detached",
    });
    expect(rightDock.kind).toBe("dock");
    if (rightDock.kind === "dock") {
      expect(rightDock.zone).toBe("right");
    }

    // Outer left edge of Domios main window snaps flush to shell left.
    const outerLeft = resolveEdgeSnap({
      pointer: { x: 10, y: 300 },
      windowRect: { x: -200, y: 220, width: 460, height: 380 },
      shellRect: OFFSET_SHELL,
      dock: EMPTY_DOCK,
      source: "detached",
    });
    expect(outerLeft).toEqual({
      kind: "stick",
      anchor: "left",
      rect: { x: 260, y: 220, width: 460, height: 380 },
      previewRect: { left: 260, top: 220, width: 460, height: 380 },
    });
  });

  it("keeps grab point relative x/y when un-snapping a docked pane to its previous floating size", () => {
    const rect = computeUnsnapFloatingRect(
      { x: 1000, y: 120 },
      0.25,
      14,
      { width: 480, height: 360 },
      OFFSET_SHELL,
    );
    expect(rect).toEqual({ x: 880, y: 106, width: 480, height: 360 });
  });

  it("targets an occupied docked zone anywhere over its panel, stacking by pointer half", () => {
    let state = createInitialWindowState();
    state = dockSurface(state, appSurface("browser"), "ws-1", "right", { viewport: DEFAULT_VP });
    const dock = dockContextFromState(state, "a2");
    const snapAt = (x: number, y: number) =>
      resolveEdgeSnap({ pointer: { x, y }, windowRect: CENTER_WINDOW, shellRect: OFFSET_SHELL, dock });

    expect(snapAt(950, 650)).toMatchObject({ kind: "dock", zone: "right", insertIndex: 1 });
    expect(snapAt(950, 200)).toMatchObject({ kind: "dock", zone: "right", insertIndex: 0 });
    expect(snapAt(600, 650)).not.toMatchObject({ kind: "dock", zone: "right" });
  });

  it("marks preview as full when a 3-app right zone is already at capacity", () => {
    let state = createInitialWindowState();
    state = dockSurface(state, appSurface("a1"), "ws-1", "right", { viewport: DEFAULT_VP });
    state = dockSurface(state, appSurface("a2"), "ws-1", "right", { viewport: DEFAULT_VP });
    state = dockSurface(state, appSurface("a3"), "ws-1", "right", { viewport: DEFAULT_VP });
    const ctx = dockContextFromState(state, "a4");
    const preview = computeZoneDropPreview({
      shell: OFFSET_SHELL,
      sidebarWidth: 0,
      zones: ctx.zones,
      liveKeys: ctx.liveKeys,
      viewport: DEFAULT_VP,
      zone: "right",
      movingKey: "a4",
    });
    expect(preview.full).toBe(true);
    expect(preview.previewRect.width).toBe(400);
    expect(preview.previewRect.height).toBe(762);
  });

  it("detects Chrome-style tear-off only past Domios window bounds when native desktop windows are supported", () => {
    const vp = { width: 1280, height: 800 };
    expect(shouldTearOffToDetachedWindow({ pointer: { x: 1260, y: 200 }, viewport: vp, nativeWindowsSupported: true })).toBe(false);
    expect(shouldTearOffToDetachedWindow({ pointer: { x: 1320, y: 200 }, viewport: vp, nativeWindowsSupported: true })).toBe(true);
    expect(shouldTearOffToDetachedWindow({ pointer: { x: -40, y: 200 }, viewport: vp, nativeWindowsSupported: true })).toBe(true);
    expect(shouldTearOffToDetachedWindow({ pointer: { x: 400, y: -40 }, viewport: vp, nativeWindowsSupported: true })).toBe(true);
    expect(shouldTearOffToDetachedWindow({ pointer: { x: 400, y: 840 }, viewport: vp, nativeWindowsSupported: true })).toBe(true);
    expect(shouldTearOffToDetachedWindow({ pointer: { x: 1400, y: 200 }, viewport: vp, nativeWindowsSupported: false })).toBe(false);

    expect(
      computeTearOffDetachedBounds({
        pointerScreen: { x: 1500, y: 300 },
        grabOffsetX: 180,
        grabOffsetY: 16,
        floatingSize: { width: 460, height: 400 },
      }),
    ).toEqual({ x: 1320, y: 284, width: 460, height: 400 });
  });

  it("arms tear-off at screen-touching edges when maximized or snapped, disarms on back-off, keeps non-touching edges on outside-bounds, and refuses tabs", () => {
    const vp = { width: 1280, height: 800 };
    const fullScreenMetrics = {
      windowRect: { left: 0, top: 0, width: 1280, height: 800 },
      screenRect: { left: 0, top: 0, width: 1280, height: 800 },
      maximized: false,
    };
    expect(resolveWindowScreenEdgeContact(fullScreenMetrics)).toEqual({
      left: true,
      right: true,
      top: true,
      bottom: true,
    });
    expect(resolveWindowScreenEdgeContact({ maximized: true })).toEqual({
      left: true,
      right: true,
      top: true,
      bottom: true,
    });

    // Moving outward into the <=4px right screen edge arms tear-off.
    expect(
      resolveTearOffDecision({
        pointer: { x: 1277, y: 240 },
        prevPointer: { x: 1250, y: 240 },
        viewport: vp,
        nativeWindowsSupported: true,
        windowMetrics: fullScreenMetrics,
      }),
    ).toEqual({ kind: "armed", edge: "right" });

    // Staying pinned in the 4px zone while sliding vertically keeps it armed.
    expect(
      resolveTearOffDecision({
        pointer: { x: 1278, y: 260 },
        prevPointer: { x: 1278, y: 240 },
        viewport: vp,
        nativeWindowsSupported: true,
        windowMetrics: fullScreenMetrics,
        wasArmed: true,
      }),
    ).toEqual({ kind: "armed", edge: "right" });

    // Backing out past 4px disarms so the right-dock ghost can return.
    expect(
      resolveTearOffDecision({
        pointer: { x: 1270, y: 260 },
        prevPointer: { x: 1278, y: 260 },
        viewport: vp,
        nativeWindowsSupported: true,
        windowMetrics: fullScreenMetrics,
        wasArmed: true,
      }),
    ).toEqual({ kind: "none" });

    // Top, left, and bottom screen edges arm with outward motion too.
    expect(
      resolveTearOffDecision({
        pointer: { x: 400, y: 2 },
        prevPointer: { x: 400, y: 24 },
        viewport: vp,
        nativeWindowsSupported: true,
        windowMetrics: { maximized: true },
      }),
    ).toEqual({ kind: "armed", edge: "top" });
    expect(
      resolveTearOffDecision({
        pointer: { x: 2, y: 300 },
        prevPointer: { x: 30, y: 300 },
        viewport: vp,
        nativeWindowsSupported: true,
        windowMetrics: { maximized: true },
      }),
    ).toEqual({ kind: "armed", edge: "left" });
    expect(
      resolveTearOffDecision({
        pointer: { x: 400, y: 798 },
        prevPointer: { x: 400, y: 760 },
        viewport: vp,
        nativeWindowsSupported: true,
        windowMetrics: { maximized: true },
      }),
    ).toEqual({ kind: "armed", edge: "bottom" });

    // Half-screen left-snapped window: left/top/bottom touch screen, right does NOT.
    const leftSnapped = {
      windowRect: { left: 0, top: 0, width: 960, height: 1040 },
      screenRect: { left: 0, top: 0, width: 1920, height: 1040 },
      maximized: false,
    };
    expect(resolveWindowScreenEdgeContact(leftSnapped)).toEqual({
      left: true,
      right: false,
      top: true,
      bottom: true,
    });
    expect(
      resolveTearOffDecision({
        pointer: { x: 958, y: 300 },
        prevPointer: { x: 900, y: 300 },
        viewport: { width: 960, height: 1040 },
        nativeWindowsSupported: true,
        windowMetrics: leftSnapped,
      }),
    ).toEqual({ kind: "none" });
    expect(
      resolveTearOffDecision({
        pointer: { x: 995, y: 300 },
        prevPointer: { x: 958, y: 300 },
        viewport: { width: 960, height: 1040 },
        nativeWindowsSupported: true,
        windowMetrics: leftSnapped,
      }),
    ).toEqual({ kind: "immediate", edge: "right" });

    // Multi-monitor while maximized: dragging past viewport+28 onto an adjacent monitor commits immediately.
    expect(
      resolveTearOffDecision({
        pointer: { x: 1320, y: 240 },
        prevPointer: { x: 1278, y: 240 },
        viewport: vp,
        nativeWindowsSupported: true,
        windowMetrics: { maximized: true },
      }),
    ).toEqual({ kind: "immediate", edge: "right" });

    // Tabs NEVER tear off even when maximized at the screen edge.
    expect(
      resolveTearOffDecision({
        pointer: { x: 1279, y: 240 },
        prevPointer: { x: 1250, y: 240 },
        viewport: vp,
        nativeWindowsSupported: true,
        surfaceKind: "tab",
        windowMetrics: { maximized: true },
      }),
    ).toEqual({ kind: "none" });
    expect(
      shouldTearOffToDetachedWindow({
        pointer: { x: 1279, y: 240 },
        viewport: vp,
        nativeWindowsSupported: true,
        surfaceKind: "tab",
        windowMetrics: { maximized: true },
      }),
    ).toBe(false);
  });

  it("resolves sidebar app row drag-out stages across sidebar, content snap, armed edge, and immediate tear-off", () => {
    const vp = { width: 1280, height: 800 };
    const sidebarRight = 260;

    // Inside sidebar stays in sidebar stage (keeps normal reorder/bind working).
    expect(
      resolveAppSidebarDragOut({
        pointer: { x: 120, y: 200 },
        sidebarRight,
        shellRect: OFFSET_SHELL,
        viewport: vp,
        dock: EMPTY_DOCK,
        nativeWindowsSupported: true,
      }),
    ).toEqual({ stage: "sidebar" });

    // Past sidebarRight + 8px enters content stage with snap preview.
    const inContent = resolveAppSidebarDragOut({
      pointer: { x: 1260, y: 240 },
      prevPointer: { x: 900, y: 240 },
      sidebarRight,
      shellRect: OFFSET_SHELL,
      viewport: vp,
      dock: EMPTY_DOCK,
      nativeWindowsSupported: true,
      windowMetrics: { maximized: true },
    });
    expect(inContent.stage).toBe("content");
    if (inContent.stage === "content") {
      expect(inContent.snap.kind).toBe("dock");
      if (inContent.snap.kind === "dock") {
        expect(inContent.snap.zone).toBe("right");
      }
    }

    // Maximized at right screen edge arms tear-off.
    const armed = resolveAppSidebarDragOut({
      pointer: { x: 1278, y: 240 },
      prevPointer: { x: 1260, y: 240 },
      sidebarRight,
      shellRect: OFFSET_SHELL,
      viewport: vp,
      dock: EMPTY_DOCK,
      nativeWindowsSupported: true,
      windowMetrics: { maximized: true },
      wasDetachedFromSidebar: true,
    });
    expect(armed.stage).toBe("tear-off-armed");

    // Windowed past viewport + 28 triggers immediate tear-off.
    expect(
      resolveAppSidebarDragOut({
        pointer: { x: 1320, y: 240 },
        prevPointer: { x: 1260, y: 240 },
        sidebarRight,
        shellRect: OFFSET_SHELL,
        viewport: vp,
        dock: EMPTY_DOCK,
        nativeWindowsSupported: true,
        wasDetachedFromSidebar: true,
      }),
    ).toEqual({ stage: "tear-off-immediate", edge: "right" });
  });

  it("resolves detached owner drop hits via appCardTarget, preferring the most specific target and ignoring same scope or unbindable tabs", () => {
    const running = {
      app_id: "app-1",
      workspace_id: "ws-1",
      title: "Telemetry",
      scope: { kind: "general" as const },
      controller_tab_id: null,
    } as never;
    const source = { kind: "running" as const, app: running };
    const hit = resolveDetachedOwnerHit({ x: 100, y: 120 }, source, [
      {
        targetId: "app-card-scope:general",
        data: { group: "app-scope-drop", groupKey: "general", targetScope: { kind: "general" }, workspaceId: "ws-1" },
        rect: { left: 0, top: 0, width: 240, height: 400 },
      },
      {
        targetId: "app-card-scope:team:t-1",
        data: { group: "app-scope-drop", groupKey: "team:t-1", targetScope: { kind: "team", team_id: "t-1" }, workspaceId: "ws-1" },
        rect: { left: 0, top: 80, width: 240, height: 200 },
      },
      {
        targetId: "tab:agent-2",
        data: { group: "tab", groupKey: "ws-1", workspaceId: "ws-1", canBindApp: true },
        rect: { left: 12, top: 105, width: 210, height: 32 },
      },
      {
        targetId: "tab:browser-1",
        data: { group: "tab", groupKey: "ws-1", workspaceId: "ws-1", canBindApp: false },
        rect: { left: 12, top: 105, width: 100, height: 28 },
      },
    ]);
    expect(hit).toEqual({
      targetId: "tab:agent-2",
      scope: { kind: "tab", tab_id: "agent-2" },
      workspaceId: "ws-1",
      rect: { left: 12, top: 105, width: 210, height: 32 },
      onDropCallback: undefined,
    });

    // When allowSameScope is false (in-window header drag), same-scope target does not wake.
    const sameScopeOnly = resolveDetachedOwnerHit(
      { x: 100, y: 40 },
      source,
      [
        {
          targetId: "app-card-scope:general",
          data: { group: "app-scope-drop", groupKey: "general", targetScope: { kind: "general" }, workspaceId: "ws-1" },
          rect: { left: 0, top: 0, width: 240, height: 80 },
        },
      ],
      { allowSameScope: false },
    );
    expect(sameScopeOnly).toBeNull();
  });
});

describe("workspaceAppWindowModel sticky anchors & persistence", () => {
  it("keeps anchored floating windows flush across shell resizes and clears anchor when dragged away", () => {
    let state = createInitialWindowState();
    state = stickFloatingApp(
      state,
      "app-bottom-left",
      "ws-1",
      { x: 300, y: 300, width: 460, height: 380 },
      "bottom-left",
      { width: 1280, height: 800 },
      OFFSET_SHELL,
    );
    expect(state.entries["app-bottom-left"].edgeAnchor).toBe("bottom-left");
    expect(state.entries["app-bottom-left"].floating).toMatchObject({
      x: 260,
      y: 420,
      width: 460,
      height: 380,
    });

    // Resize viewport/shell -> stays flush against new left and bottom edges.
    const resizedShell: ShellBounds = { left: 220, top: 38, width: 1180, height: 862 };
    state = clampAllWindowGeometry(state, { width: 1400, height: 900 }, resizedShell);
    expect(state.entries["app-bottom-left"].floating).toMatchObject({
      x: 220,
      y: 520, // 38 + 862 - 380 = 520
      width: 460,
      height: 380,
    });

    // Dragging away clears the edge anchor.
    state = updateFloatingRect(
      state,
      "app-bottom-left",
      { x: 500, y: 200, width: 460, height: 380 },
      { width: 1400, height: 900 },
      { edgeAnchor: null, shellRect: resizedShell },
    );
    expect(state.entries["app-bottom-left"].edgeAnchor).toBeNull();
  });

  it("unsnaps a docked app into floating mode while normalizing remaining docked ratios", () => {
    let state = createInitialWindowState();
    state = stickFloatingApp(
      state,
      "app-1",
      "ws-1",
      { x: 300, y: 120, width: 500, height: 360 },
      "left",
      { width: 1280, height: 800 },
      OFFSET_SHELL,
    );
    state = unsnapDockedAppToFloating(
      state,
      "app-1",
      "ws-1",
      { x: 600, y: 140, width: 500, height: 360 },
      { width: 1280, height: 800 },
    );
    expect(state.entries["app-1"].mode).toBe("floating");
    expect(state.entries["app-1"].edgeAnchor).toBeNull();
    expect(state.entries["app-1"].floating).toMatchObject({ x: 600, y: 140, width: 500, height: 360 });
  });

  it("persists and restores bounded per-app mode, floating rect, and edge anchor (capped at 32 most recent)", () => {
    let state = createInitialWindowState();
    for (let i = 0; i < MAX_PERSISTED_APP_LAYOUTS + 8; i += 1) {
      state = stickFloatingApp(
        state,
        `app-${i}`,
        "ws-1",
        { x: 260, y: 100 + i, width: 420, height: 320 },
        i % 2 === 0 ? "left" : "top",
        { width: 1280, height: 800 },
        OFFSET_SHELL,
        1000 + i,
      );
    }

    const serialized = serializePersistedDockLayout(state);
    expect(serialized.entries).toHaveLength(MAX_PERSISTED_APP_LAYOUTS);
    expect(serialized.entries[0].appId).toBe(`app-${MAX_PERSISTED_APP_LAYOUTS + 7}`);
    expect(serialized.entries[MAX_PERSISTED_APP_LAYOUTS - 1].appId).toBe("app-8");

    const parsed = parsePersistedDockLayout(JSON.parse(JSON.stringify(serialized)));
    expect(parsed?.entries).toHaveLength(MAX_PERSISTED_APP_LAYOUTS);

    const restored = createInitialWindowState(parsed, { width: 1280, height: 800 }, OFFSET_SHELL);
    const newestId = `app-${MAX_PERSISTED_APP_LAYOUTS + 7}`;
    expect(restored.entries[newestId]).toMatchObject({
      appId: newestId,
      mode: "floating",
      edgeAnchor: "top",
    });
    expect(restored.entries["app-0"]).toBeUndefined();
  });

  it("gates pruning until a loaded feed including restored apps has arrived, never pruning on empty or loading feeds", () => {
    const restoredIds = new Set(["app-restored"]);

    // Loading feed -> never prune.
    expect(
      canPruneWorkspaceApps({
        loaded: false,
        loading: true,
        activeAppIds: [],
        restoredAppIds: restoredIds,
        hasPruneGateOpened: false,
      }),
    ).toEqual({ allowed: false, nextGateOpen: false });

    // Loaded but empty initial feed -> never prune restored entries.
    expect(
      canPruneWorkspaceApps({
        loaded: true,
        loading: false,
        activeAppIds: [],
        restoredAppIds: restoredIds,
        hasPruneGateOpened: false,
      }),
    ).toEqual({ allowed: false, nextGateOpen: false });

    // Loaded feed without any restored app yet -> do not prune yet.
    expect(
      canPruneWorkspaceApps({
        loaded: true,
        loading: false,
        activeAppIds: ["app-other"],
        restoredAppIds: restoredIds,
        hasPruneGateOpened: false,
      }),
    ).toEqual({ allowed: false, nextGateOpen: false });

    // First feed including a restored app -> opens prune gate.
    expect(
      canPruneWorkspaceApps({
        loaded: true,
        loading: false,
        activeAppIds: ["app-restored"],
        restoredAppIds: restoredIds,
        hasPruneGateOpened: false,
      }),
    ).toEqual({ allowed: true, nextGateOpen: true });

    // Once gate opened, stopping the last app (empty feed) is allowed to prune.
    expect(
      canPruneWorkspaceApps({
        loaded: true,
        loading: false,
        activeAppIds: [],
        restoredAppIds: restoredIds,
        hasPruneGateOpened: true,
      }),
    ).toEqual({ allowed: true, nextGateOpen: true });
  });
});

describe("surfaceWindowModel tab surfaces (unified app | tab model)", () => {
  it("applies identical sticky edge geometry, resize flushness, and drag-away un-anchor to tab surfaces", () => {
    const vp = { width: 1280, height: 800 };
    const initialRect: FloatingAppRect = { x: 300, y: 300, width: 460, height: 380 };
    const tab = tabSurface("tab-chat-1");
    const app = appSurface("app-1");

    let state = createInitialWindowState();
    state = stickFloatingSurface(state, app, "ws-1", initialRect, "bottom-left", vp, OFFSET_SHELL, 100);
    state = stickFloatingSurface(state, tab, "ws-1", initialRect, "bottom-left", vp, OFFSET_SHELL, 101);

    const appEntry = getSurfaceEntry(state, app);
    const tabEntry = getSurfaceEntry(state, tab);
    expect(tabEntry).toMatchObject({
      surfaceKind: "tab",
      surfaceId: "tab-chat-1",
      workspaceId: "ws-1",
      mode: "floating",
      edgeAnchor: "bottom-left",
    });
    expect(tabEntry?.appId).toBeUndefined();
    expect({
      x: tabEntry?.floating.x,
      y: tabEntry?.floating.y,
      width: tabEntry?.floating.width,
      height: tabEntry?.floating.height,
    }).toEqual({
      x: appEntry?.floating.x,
      y: appEntry?.floating.y,
      width: appEntry?.floating.width,
      height: appEntry?.floating.height,
    });

    const resizedShell: ShellBounds = { left: 220, top: 38, width: 1180, height: 862 };
    state = clampAllWindowGeometry(state, { width: 1400, height: 900 }, resizedShell);
    expect(getSurfaceEntry(state, tab)?.floating).toMatchObject({
      x: 220,
      y: 520,
      width: 460,
      height: 380,
    });

    state = updateSurfaceFloatingRect(
      state,
      tab,
      { x: 520, y: 210, width: 460, height: 380 },
      { width: 1400, height: 900 },
      { edgeAnchor: null, shellRect: resizedShell, now: 102 },
    );
    expect(getSurfaceEntry(state, tab)?.edgeAnchor).toBeNull();
    expect(getSurfaceEntry(state, tab)?.floating).toMatchObject({ x: 520, y: 210 });
  });

  it("shares one right-dock stack, un-snap flow, and floating z-order across app and tab surfaces", () => {
    const vp = { width: 1280, height: 800 };
    const app1 = appSurface("app-1");
    const tab1 = tabSurface("tab-1");
    const tab2 = tabSurface("tab-2");
    const app2 = appSurface("app-2");

    let state = createInitialWindowState();
    state = dockSurface(state, app1, "ws-1", "right", { viewport: vp });
    state = dockSurface(state, tab1, "ws-1", "right", { viewport: vp });
    state = dockSurface(state, tab2, "ws-1", "right", { index: 0, viewport: vp });

    expect(state.zones.right.order).toEqual([surfaceKey(tab2), surfaceKey(app1), surfaceKey(tab1)]);
    expect(state.zones.right.order).toHaveLength(MAX_DOCKED_RIGHT_SURFACES);
    expect(state.zones.right.ratios.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 5);

    state = moveDockedSurfaceInZone(state, tab2, "down");
    expect(state.zones.right.order).toEqual([surfaceKey(app1), surfaceKey(tab2), surfaceKey(tab1)]);

    // At capacity (3), docking a 4th surface into right zone is refused (no eviction).
    const beforeCap = state;
    state = dockSurface(state, app2, "ws-1", "right", { viewport: vp });
    expect(state.zones.right.order).toEqual(beforeCap.zones.right.order);
    expect(getSurfaceEntry(state, tab1)?.mode).toBe("docked");

    state = unsnapDockedSurfaceToFloating(
      state,
      tab2,
      "ws-1",
      { x: 540, y: 140, width: 480, height: 360 },
      vp,
      200,
    );
    expect(state.zones.right.order).toEqual([surfaceKey(app1), surfaceKey(tab1)]);
    expect(state.zones.right.ratios.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 5);
    expect(getSurfaceEntry(state, tab2)).toMatchObject({
      mode: "floating",
      edgeAnchor: null,
      floating: { x: 540, y: 140, width: 480, height: 360 },
    });

    state = setSurfaceWindowMode(state, app1, "ws-1", "floating", vp);
    expect(getSurfaceEntry(state, app1)!.floating.zIndex).toBeGreaterThan(
      getSurfaceEntry(state, tab2)!.floating.zIndex,
    );
    state = bringSurfaceFloatingToFront(state, tab2);
    expect(getSurfaceEntry(state, tab2)!.floating.zIndex).toBeGreaterThan(
      getSurfaceEntry(state, app1)!.floating.zIndex,
    );
  });

  it("refuses OS tear-off and detached mode for tab surfaces while keeping app tear-off intact", () => {
    const vp = { width: 1280, height: 800 };
    expect(surfaceSupportsDetachedWindow("app")).toBe(true);
    expect(surfaceSupportsDetachedWindow("tab")).toBe(false);
    expect(
      shouldTearOffToDetachedWindow({
        pointer: { x: 1400, y: 200 },
        viewport: vp,
        nativeWindowsSupported: true,
        surfaceKind: "app",
      }),
    ).toBe(true);
    expect(
      shouldTearOffToDetachedWindow({
        pointer: { x: 1400, y: 200 },
        viewport: vp,
        nativeWindowsSupported: true,
        surfaceKind: "tab",
      }),
    ).toBe(false);

    const tab = tabSurface("tab-no-detach");
    const base = setSurfaceWindowMode(createInitialWindowState(), tab, "ws-1", "floating", vp);
    expect(setSurfaceWindowMode(base, tab, "ws-1", "detached", vp)).toBe(base);
    expect(detachSurfaceToOsWindow(base, tab, "ws-1", vp)).toBe(base);
    expect(setDetachedSurfaceBounds(base, tab, { x: 100, y: 100, width: 800, height: 600 })).toBe(
      base,
    );

    const parsed = parsePersistedDockLayout({
      version: 3,
      byWorkspace: {},
      entries: [
        {
          surfaceKind: "tab",
          surfaceId: "tab-no-detach",
          workspaceId: "ws-1",
          mode: "detached",
          floating: { x: 100, y: 100, width: 460, height: 400 },
          edgeAnchor: null,
          updatedAt: 500,
        },
        {
          surfaceKind: "tab",
          surfaceId: "tab-valid",
          workspaceId: "ws-1",
          mode: "floating",
          floating: { x: 260, y: 100, width: 460, height: 400 },
          edgeAnchor: "left",
          updatedAt: 501,
        },
      ],
    });
    expect(parsed?.entries).toHaveLength(1);
    expect(parsed?.entries[0]).toMatchObject({
      surfaceKind: "tab",
      surfaceId: "tab-valid",
      mode: "floating",
      edgeAnchor: "left",
    });
  });

  it("isolates same raw IDs across app and tab kinds, persists mixed layouts and docked stacks, and prunes each kind independently", () => {
    const vp = { width: 1280, height: 800 };
    const sharedApp = appSurface("shared-1");
    const sharedTab = tabSurface("shared-1");
    const dockedTab = tabSurface("tab-docked");

    let state = createInitialWindowState();
    state = stickFloatingSurface(
      state,
      sharedApp,
      "ws-1",
      { x: 260, y: 120, width: 440, height: 340 },
      "left",
      vp,
      OFFSET_SHELL,
      1000,
    );
    state = stickFloatingSurface(
      state,
      sharedTab,
      "ws-1",
      { x: 520, y: 40, width: 480, height: 360 },
      "top",
      vp,
      OFFSET_SHELL,
      1001,
    );
    state = dockSurface(state, dockedTab, "ws-1", "right", { viewport: vp });

    const layoutRoundTrip = parsePersistedDockLayout(
      JSON.parse(JSON.stringify(serializePersistedDockLayout(state))),
    );
    const restored = createInitialWindowState(layoutRoundTrip, vp, OFFSET_SHELL);

    expect(getSurfaceEntry(restored, sharedApp)).toMatchObject({
      surfaceKind: "app",
      surfaceId: "shared-1",
      appId: "shared-1",
      mode: "floating",
      edgeAnchor: "left",
    });
    expect(getSurfaceEntry(restored, sharedTab)).toMatchObject({
      surfaceKind: "tab",
      surfaceId: "shared-1",
      mode: "floating",
      edgeAnchor: "top",
    });
    expect(getSurfaceEntry(restored, sharedTab)?.appId).toBeUndefined();
    expect(restored.zones.right.order).toEqual([surfaceKey(dockedTab)]);
    expect(getSurfaceEntry(restored, dockedTab)?.mode).toBe("docked");

    const afterAppPrune = pruneClosedAppWindows(restored, "ws-1", []);
    expect(getSurfaceEntry(afterAppPrune, sharedApp)).toBeUndefined();
    expect(getSurfaceEntry(afterAppPrune, sharedTab)).toBeDefined();
    expect(getSurfaceEntry(afterAppPrune, dockedTab)).toBeDefined();

    const afterTabPrune = pruneClosedSurfaceWindows(restored, "tab", "ws-1", []);
    expect(getSurfaceEntry(afterTabPrune, sharedApp)).toBeDefined();
    expect(getSurfaceEntry(afterTabPrune, sharedTab)).toBeUndefined();
    expect(getSurfaceEntry(afterTabPrune, dockedTab)).toBeUndefined();
    expect(afterTabPrune.zones.right.order).toEqual([]);
  });

  it("retains an active snap ghost while the pointer stays inside its preview rect and clears once outside", () => {
    const armedDetached = resolveEdgeSnap({
      pointer: { x: 1260, y: 300 },
      windowRect: { x: 960, y: 200, width: 500, height: 420 },
      shellRect: OFFSET_SHELL,
      dock: EMPTY_DOCK,
      source: "detached",
    });
    expect(armedDetached).toEqual({
      kind: "dock",
      zone: "right",
      insertIndex: 0,
      full: false,
      previewRect: { left: 880, top: 38, width: 400, height: 762 },
    });

    // Moving left out of the 72px arming strip into the middle of the 400px preview rect keeps dock-right armed.
    const insideGhost = resolveEdgeSnap({
      pointer: { x: 1000, y: 360 },
      windowRect: { x: 860, y: 320, width: 500, height: 420 },
      shellRect: OFFSET_SHELL,
      dock: EMPTY_DOCK,
      source: "detached",
      activeSnap: armedDetached,
    });
    expect(insideGhost).toEqual(armedDetached);

    // Leaving both the preview rect (x < 880) and the arming strip clears the snap.
    const outsideGhost = resolveEdgeSnap({
      pointer: { x: 800, y: 360 },
      windowRect: { x: 660, y: 320, width: 500, height: 420 },
      shellRect: OFFSET_SHELL,
      dock: EMPTY_DOCK,
      source: "detached",
      activeSnap: armedDetached,
    });
    expect(outsideGhost).toEqual({ kind: "none" });

    // Same WYSIWYG hysteresis for in-window floating sticky ghosts.
    const armedLeft = resolveEdgeSnap({
      pointer: { x: 274, y: 240 },
      windowRect: { x: 266, y: 220, width: 460, height: 380 },
      shellRect: OFFSET_SHELL,
      dock: EMPTY_DOCK,
      source: "floating",
    });
    expect(armedLeft.kind).toBe("stick");
    const stillInsideStick = resolveEdgeSnap({
      pointer: { x: 480, y: 300 },
      windowRect: { x: 420, y: 280, width: 460, height: 380 },
      shellRect: OFFSET_SHELL,
      dock: EMPTY_DOCK,
      source: "floating",
      activeSnap: armedLeft,
    });
    expect(stillInsideStick).toEqual(armedLeft);
    const leftStickRect = resolveEdgeSnap({
      pointer: { x: 760, y: 300 },
      windowRect: { x: 660, y: 280, width: 460, height: 380 },
      shellRect: OFFSET_SHELL,
      dock: EMPTY_DOCK,
      source: "floating",
      activeSnap: armedLeft,
    });
    expect(leftStickRect).toEqual({ kind: "none" });
  });

  it("enforces Live Transcript tab-only scope rules even for detached owner return targets", () => {
    const liveTranscriptSource = {
      kind: "running" as const,
      app: {
        app_id: "app-lt",
        workspace_id: "ws-1",
        title: "Live Transcript",
        scope: { kind: "tab" as const, tab_id: "tab-1" },
        controller_tab_id: "tab-1",
        saved: false,
        serve_url: "http://127.0.0.1:45123", frame_url: "http://127.0.0.1:45123",
        revision: 1,
        created_at: 1,
        source: { kind: "builtin" as const, id: "live-transcript" },
      },
    };
    expect(
      detachedOwnerTarget(
        "app-card-scope:general",
        { group: "app-scope-drop", groupKey: "general", targetScope: { kind: "general" } },
        liveTranscriptSource,
      ),
    ).toBeUndefined();
    expect(
      detachedOwnerTarget(
        "app-card-scope:team:t1",
        { group: "app-scope-drop", groupKey: "team:t1", targetScope: { kind: "team", team_id: "t1" } },
        liveTranscriptSource,
      ),
    ).toBeUndefined();
    expect(
      detachedOwnerTarget(
        "tab:tab-1",
        { group: "tab", groupKey: "ws-1", workspaceId: "ws-1" },
        liveTranscriptSource,
      ),
    ).toEqual({ kind: "tab", tab_id: "tab-1" });
  });

  it("computes clamped tear-off drag hand-off offsets only when continuing an active drag", () => {
    expect(
      computeTearOffDragHandoff({
        continueDrag: false,
        grabOffsetX: 120,
        grabOffsetY: 16,
        floatingSize: { width: 640, height: 480 },
      }),
    ).toBeUndefined();

    expect(
      computeTearOffDragHandoff({
        continueDrag: true,
        grabOffsetX: 142.4,
        grabOffsetY: 18.6,
        floatingSize: { width: 640, height: 480 },
      }),
    ).toEqual({ grabOffsetX: 142, grabOffsetY: 19 });

    expect(
      computeTearOffDragHandoff({
        continueDrag: true,
        grabOffsetX: 999,
        grabOffsetY: 120,
        floatingSize: { width: 460, height: 400 },
      }),
    ).toEqual({ grabOffsetX: 460, grabOffsetY: FLOATING_HEADER_HEIGHT });

    expect(
      computeTearOffDragHandoff({
        continueDrag: true,
        grabOffsetX: Number.NaN,
        grabOffsetY: Number.POSITIVE_INFINITY,
        floatingSize: { width: 500, height: 400 },
      }),
    ).toEqual({ grabOffsetX: 250, grabOffsetY: 16 });
  });
});

describe("chooseDragOverlaySnap", () => {
  const rect = { left: 0, top: 0, width: 10, height: 10 };
  const idle: EdgeSnapResult = { kind: "none" };
  const refused: EdgeSnapResult = { kind: "none", refusal: { label: "full", rect } };
  const external: EdgeSnapResult = { kind: "none", refusal: { label: "external", rect } };

  it("keeps a host refusal and falls back only when the host has nothing to show", () => {
    expect(chooseDragOverlaySnap(refused, idle)).toBe(refused);
    expect(chooseDragOverlaySnap(refused, external)).toBe(refused);
    expect(chooseDragOverlaySnap(idle, external)).toBe(external);
  });
});
