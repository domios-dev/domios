import { describe, expect, it } from "vitest";
import {
  computeRightDockPreviewRect,
  computeTearOffDetachedBounds,
  computeUnsnapFloatingRect,
  resolveEdgeSnap,
  shouldTearOffToDetachedWindow,
  type DockSnapContext,
  type ShellBounds,
} from "./workspaceAppEdgeSnapModel";
import { resolveDetachedOwnerHit } from "./detachedAppDragStore";
import {
  canPruneWorkspaceApps,
  clampAllWindowGeometry,
  createInitialWindowState,
  DOCKED_STACK_DIVIDER_HEIGHT,
  MAX_PERSISTED_APP_LAYOUTS,
  parsePersistedWindowLayout,
  serializePersistedWindowLayout,
  stickFloatingApp,
  unsnapDockedAppToFloating,
  updateFloatingRect,
  type FloatingAppRect,
} from "./workspaceAppWindowModel";

const OFFSET_SHELL: ShellBounds = { left: 260, top: 38, width: 1020, height: 762 };
const CENTER_WINDOW: FloatingAppRect = { x: 520, y: 200, width: 460, height: 400 };
const EMPTY_DOCK: DockSnapContext = { splitWidth: 440, dockedCount: 0, dockedRatios: [] };

describe("workspaceAppEdgeSnapModel", () => {
  it("resolves dock-right using the host shell rect (not window width) and computes exact slot preview rects", () => {
    // Shell right edge is 260 + 1020 = 1280, right zone starts at 1280 - 72 = 1208.
    const justOutside = resolveEdgeSnap({
      pointer: { x: 1207, y: 300 },
      windowRect: CENTER_WINDOW,
      shellRect: OFFSET_SHELL,
      dock: EMPTY_DOCK,
    });
    expect(justOutside.kind).toBe("none");

    // Empty right dock -> full shell height at splitWidth.
    const emptySnap = resolveEdgeSnap({
      pointer: { x: 1240, y: 200 },
      windowRect: CENTER_WINDOW,
      shellRect: OFFSET_SHELL,
      dock: EMPTY_DOCK,
    });
    expect(emptySnap).toEqual({
      kind: "dock-right",
      position: "bottom",
      previewRect: { left: 840, top: 38, width: 440, height: 762 },
    });

    // With 1 existing docked app, pointer in upper half previews exact top slot, lower half previews exact bottom slot.
    const oneDocked: DockSnapContext = { splitWidth: 440, dockedCount: 1, dockedRatios: [1] };
    const expectedSlotHeight = Math.round((762 - DOCKED_STACK_DIVIDER_HEIGHT) * 0.5);

    const topSnap = resolveEdgeSnap({
      pointer: { x: 1240, y: 120 },
      windowRect: CENTER_WINDOW,
      shellRect: OFFSET_SHELL,
      dock: oneDocked,
    });
    expect(topSnap).toEqual({
      kind: "dock-right",
      position: "top",
      previewRect: { left: 840, top: 38, width: 440, height: expectedSlotHeight },
    });

    const bottomSnap = resolveEdgeSnap({
      pointer: { x: 1240, y: 650 },
      windowRect: CENTER_WINDOW,
      shellRect: OFFSET_SHELL,
      dock: oneDocked,
    });
    expect(bottomSnap).toEqual({
      kind: "dock-right",
      position: "bottom",
      previewRect: {
        left: 840,
        top: 800 - expectedSlotHeight,
        width: 440,
        height: expectedSlotHeight,
      },
    });
  });

  it("respects a narrower shell offset from the right edge of the window", () => {
    // Shell ends at x = 1000 even if window.innerWidth were 1400.
    const narrowShell: ShellBounds = { left: 200, top: 40, width: 800, height: 700 };
    const snap = resolveEdgeSnap({
      pointer: { x: 960, y: 300 },
      windowRect: { x: 400, y: 180, width: 420, height: 340 },
      shellRect: narrowShell,
      dock: { splitWidth: 400, dockedCount: 0, dockedRatios: [] },
    });
    expect(snap).toEqual({
      kind: "dock-right",
      position: "bottom",
      previewRect: { left: 600, top: 40, width: 400, height: 700 },
    });
  });

  it("resolves stick left, top, bottom and corner anchors with exact flush rects", () => {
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

    const topSnap = resolveEdgeSnap({
      pointer: { x: 640, y: 50 },
      windowRect: { x: 520, y: 44, width: 460, height: 380 },
      shellRect: OFFSET_SHELL,
      dock: EMPTY_DOCK,
    });
    expect(topSnap).toEqual({
      kind: "stick",
      anchor: "top",
      rect: { x: 520, y: 38, width: 460, height: 380 },
      previewRect: { left: 520, top: 38, width: 460, height: 380 },
    });

    const bottomSnap = resolveEdgeSnap({
      pointer: { x: 640, y: 440 },
      windowRect: { x: 520, y: 410, width: 460, height: 380 }, // bottom = 790, within 16px of 800
      shellRect: OFFSET_SHELL,
      dock: EMPTY_DOCK,
    });
    expect(bottomSnap).toEqual({
      kind: "stick",
      anchor: "bottom",
      rect: { x: 520, y: 420, width: 460, height: 380 },
      previewRect: { left: 520, top: 420, width: 460, height: 380 },
    });

    const topLeftSnap = resolveEdgeSnap({
      pointer: { x: 270, y: 46 },
      windowRect: { x: 264, y: 42, width: 460, height: 380 },
      shellRect: OFFSET_SHELL,
      dock: EMPTY_DOCK,
    });
    expect(topLeftSnap).toEqual({
      kind: "stick",
      anchor: "top-left",
      rect: { x: 260, y: 38, width: 460, height: 380 },
      previewRect: { left: 260, top: 38, width: 460, height: 380 },
    });

    const bottomLeftSnap = resolveEdgeSnap({
      pointer: { x: 270, y: 785 },
      windowRect: { x: 264, y: 416, width: 460, height: 380 },
      shellRect: OFFSET_SHELL,
      dock: EMPTY_DOCK,
    });
    expect(bottomLeftSnap).toEqual({
      kind: "stick",
      anchor: "bottom-left",
      rect: { x: 260, y: 420, width: 460, height: 380 },
      previewRect: { left: 260, top: 420, width: 460, height: 380 },
    });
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
    expect(rightDock.kind).toBe("dock-right");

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

  it("computes preview rect for a full 3-app stack using existing ratios", () => {
    const rect = computeRightDockPreviewRect(
      OFFSET_SHELL,
      { splitWidth: 440, dockedCount: 3, dockedRatios: [0.25, 0.35, 0.4] },
      "top",
    );
    const usable = 762 - 2 * DOCKED_STACK_DIVIDER_HEIGHT;
    expect(rect).toEqual({
      left: 840,
      top: 38,
      width: 440,
      height: Math.round(usable * 0.25),
    });
  });

  it("detects Chrome-style tear-off only past Domios window bounds when native desktop windows are supported", () => {
    const vp = { width: 1280, height: 800 };
    expect(shouldTearOffToDetachedWindow({ pointer: { x: 1240, y: 200 }, viewport: vp, nativeWindowsSupported: true })).toBe(false);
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
      onDropCallback: undefined,
    });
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

    const serialized = serializePersistedWindowLayout(state);
    expect(serialized.entries).toHaveLength(MAX_PERSISTED_APP_LAYOUTS);
    expect(serialized.entries[0].appId).toBe(`app-${MAX_PERSISTED_APP_LAYOUTS + 7}`);
    expect(serialized.entries[MAX_PERSISTED_APP_LAYOUTS - 1].appId).toBe("app-8");

    const parsed = parsePersistedWindowLayout(JSON.parse(JSON.stringify(serialized)));
    expect(parsed?.entries).toHaveLength(MAX_PERSISTED_APP_LAYOUTS);

    const restored = createInitialWindowState(480, null, { width: 1280, height: 800 }, parsed, OFFSET_SHELL);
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
