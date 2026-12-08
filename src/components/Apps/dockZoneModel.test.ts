import { describe, expect, it } from "vitest";
import {
  applyPlacementRequest,
  appSurface,
  clampOuterDividerValue,
  computeZoneDropPreview,
  createInitialWindowState,
  defaultBottomRowHeight,
  defaultRightColWidth,
  defaultTopHeight,
  DOCK_DIVIDER_SIZE,
  DOCK_ZONES,
  dockSurface,
  MAIN_MIN_HEIGHT,
  MAIN_MIN_WIDTH,
  parsePersistedDockLayout,
  reorderSurfaceInZone,
  resetZoneTrackSize,
  resizeCrossJunctionTracks,
  resizeZoneDivider,
  serializePersistedDockLayout,
  setActiveWorkspace,
  setSurfaceHiddenInDock,
  setZoneTrackSize,
  solveDockLayout,
  toggleSurfaceHiddenInDock,
  undockSurfaceToFull,
  ZONE_MAX_SURFACES,
  type DockLayoutSolution,
  type DockZone,
  type LayoutRect,
  type ShellBounds,
  type SurfaceWindowState,
} from "./surfaceWindowModel";
import { revealDockedSurface } from "./splitWindowModel";
import { resolveEdgeSnap } from "./workspaceAppEdgeSnapModel";

function assertExactTiling(
  solution: DockLayoutSolution,
  shell: ShellBounds,
  label: string,
): void {
  const pieces: Array<{ name: string; rect: LayoutRect }> = [];
  if (solution.sidebarRect.width > 0) {
    pieces.push({ name: "sidebar", rect: solution.sidebarRect });
  }
  pieces.push({ name: "main", rect: solution.mainRect });
  for (const zone of DOCK_ZONES) {
    const r = solution.zoneRects[zone];
    if (r) pieces.push({ name: `zone:${zone}`, rect: r });
  }
  for (const div of solution.outerDividers) {
    pieces.push({ name: div.id, rect: div.rect });
  }

  // Every piece must stay strictly inside [0..shell.width] x [0..shell.height] with positive area.
  for (const p of pieces) {
    expect(p.rect.width, `${label} ${p.name} width`).toBeGreaterThan(0);
    expect(p.rect.height, `${label} ${p.name} height`).toBeGreaterThan(0);
    expect(p.rect.left, `${label} ${p.name} left`).toBeGreaterThanOrEqual(0);
    expect(p.rect.top, `${label} ${p.name} top`).toBeGreaterThanOrEqual(0);
    expect(p.rect.left + p.rect.width, `${label} ${p.name} right`).toBeLessThanOrEqual(shell.width);
    expect(p.rect.top + p.rect.height, `${label} ${p.name} bottom`).toBeLessThanOrEqual(shell.height);
  }

  // Note: when both outer-right and outer-bottom cross in the 2x2 case, the 5x5 crossing square
  // is shared by those two dividers; every cell pair (non-dividers) must be strictly disjoint and
  // the union of all pieces must equal shell.width * shell.height with zero uncovered pixels.
  const cells = pieces.filter((p) => !p.name.startsWith("outer-"));
  for (let i = 0; i < cells.length; i += 1) {
    for (let j = i + 1; j < cells.length; j += 1) {
      const a = cells[i].rect;
      const b = cells[j].rect;
      const overlapX = Math.max(0, Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left));
      const overlapY = Math.max(0, Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top));
      expect(overlapX * overlapY, `${label} overlap ${cells[i].name} vs ${cells[j].name}`).toBe(0);
    }
  }

  // Exact area check (subtracting the single 5x5 crossing square when crossJunction exists).
  const rawArea = pieces.reduce((sum, p) => sum + p.rect.width * p.rect.height, 0);
  const crossOverlap = solution.crossJunction ? DOCK_DIVIDER_SIZE * DOCK_DIVIDER_SIZE : 0;
  expect(rawArea - crossOverlap, `${label} total tiled area`).toBe(shell.width * shell.height);
}

describe("dockZoneModel — geometry solver (Iris §1, §2, §6, §7)", () => {
  const SHELL_1440: ShellBounds = { left: 0, top: 38, width: 1440, height: 862 };
  const VP_1440 = { width: 1440, height: 900 };
  const SIDEBAR_W = 280;

  it("tiles the shell with zero gaps or overlaps for every row of Iris §1 table", () => {
    const scenarios: Array<{ name: string; zones: DockZone[]; expectCornerFallback?: boolean }> = [
      { name: "empty", zones: [] },
      { name: "top only", zones: ["top"] },
      { name: "right only", zones: ["right"] },
      { name: "bottom only", zones: ["bottom"] },
      { name: "corner only (renders as right column)", zones: ["bottom-right"], expectCornerFallback: true },
      { name: "right + bottom (no corner)", zones: ["right", "bottom"] },
      { name: "right + corner (no bottom)", zones: ["right", "bottom-right"] },
      { name: "bottom + corner (no right)", zones: ["bottom", "bottom-right"] },
      { name: "right + bottom + corner (2x2)", zones: ["right", "bottom", "bottom-right"] },
      { name: "all four zones open", zones: ["top", "right", "bottom", "bottom-right"] },
    ];

    for (const sc of scenarios) {
      let state = createInitialWindowState(null, VP_1440, SHELL_1440, "ws-1");
      const live = new Set<string>();
      sc.zones.forEach((zone, i) => {
        const appId = `app-${zone}-${i}`;
        state = dockSurface(state, appSurface(appId), "ws-1", zone, { viewport: VP_1440, now: 10 + i });
        live.add(appId);
      });

      const sol = solveDockLayout({
        shell: SHELL_1440,
        sidebarWidth: SIDEBAR_W,
        zones: state.zones,
        liveKeys: live,
        viewport: VP_1440,
      });

      assertExactTiling(sol, SHELL_1440, sc.name);

      if (sc.expectCornerFallback) {
        expect(sol.cornerFallbackAsRight).toBe(true);
        expect(sol.zoneRects["bottom-right"]?.height).toBe(SHELL_1440.height);
        expect(sol.zoneRects["bottom-right"]?.left).toBe(
          sol.mainRect.left + sol.mainRect.width + DOCK_DIVIDER_SIZE,
        );
      }
    }
  });

  it("aligns Right/Corner vertically and Bottom/Corner horizontally on shared tracks", () => {
    let state = createInitialWindowState(null, VP_1440, SHELL_1440, "ws-1");
    state = dockSurface(state, appSurface("a-top"), "ws-1", "top", { viewport: VP_1440 });
    state = dockSurface(state, appSurface("a-right"), "ws-1", "right", { viewport: VP_1440 });
    state = dockSurface(state, appSurface("a-bottom"), "ws-1", "bottom", { viewport: VP_1440 });
    state = dockSurface(state, appSurface("a-corner"), "ws-1", "bottom-right", { viewport: VP_1440 });

    const sol = solveDockLayout({
      shell: SHELL_1440,
      sidebarWidth: SIDEBAR_W,
      zones: state.zones,
      liveKeys: new Set(["a-top", "a-right", "a-bottom", "a-corner"]),
      viewport: VP_1440,
    });

    // Top pushes BOTH sidebar and main down and spans the shell.
    expect(sol.zoneRects.top?.left).toBe(0);
    expect(sol.zoneRects.top?.width).toBe(SHELL_1440.width);
    expect(sol.sidebarRect.top).toBe(sol.zoneRects.top!.height + DOCK_DIVIDER_SIZE);
    expect(sol.mainRect.top).toBe(sol.sidebarRect.top);

    // Rubik's-cube shared vertical and horizontal lines.
    expect(sol.zoneRects.right?.left).toBe(sol.zoneRects["bottom-right"]?.left);
    expect(sol.zoneRects.right?.width).toBe(sol.zoneRects["bottom-right"]?.width);
    expect(sol.zoneRects.bottom?.top).toBe(sol.zoneRects["bottom-right"]?.top);
    expect(sol.zoneRects.bottom?.height).toBe(sol.zoneRects["bottom-right"]?.height);
    expect(sol.crossJunction).not.toBeNull();
  });

  it("remembers shared tracks across close and reopen", () => {
    let state = createInitialWindowState(null, VP_1440, SHELL_1440, "ws-1");
    state = dockSurface(state, appSurface("a-right"), "ws-1", "right", { viewport: VP_1440 });
    state = dockSurface(state, appSurface("a-bottom"), "ws-1", "bottom", { viewport: VP_1440 });
    state = resizeCrossJunctionTracks(state, 510, 275, VP_1440, SHELL_1440.height);

    // Undock both zones completely, then reopen corner + right + bottom.
    state = undockSurfaceToFull(state, appSurface("a-right"), "ws-1", VP_1440);
    state = undockSurfaceToFull(state, appSurface("a-bottom"), "ws-1", VP_1440);
    state = dockSurface(state, appSurface("a-right"), "ws-1", "right", { viewport: VP_1440 });
    state = dockSurface(state, appSurface("a-bottom"), "ws-1", "bottom", { viewport: VP_1440 });
    state = dockSurface(state, appSurface("a-corner"), "ws-1", "bottom-right", { viewport: VP_1440 });

    const sol = solveDockLayout({
      shell: SHELL_1440,
      sidebarWidth: SIDEBAR_W,
      zones: state.zones,
      liveKeys: new Set(["a-right", "a-bottom", "a-corner"]),
      viewport: VP_1440,
    });
    expect(sol.zoneRects.right?.width).toBe(510);
    expect(sol.zoneRects["bottom-right"]?.width).toBe(510);
    expect(sol.zoneRects.bottom?.height).toBe(275);
    expect(sol.zoneRects["bottom-right"]?.height).toBe(275);
  });

  it("keeps corner identity when opened alone as right column and snaps back when neighbour opens", () => {
    let state = createInitialWindowState(null, VP_1440, SHELL_1440, "ws-1");
    state = dockSurface(state, appSurface("cube"), "ws-1", "bottom-right", { viewport: VP_1440 });

    const solo = solveDockLayout({
      shell: SHELL_1440,
      sidebarWidth: SIDEBAR_W,
      zones: state.zones,
      liveKeys: new Set(["cube"]),
      viewport: VP_1440,
    });
    expect(solo.cornerFallbackAsRight).toBe(true);
    expect(solo.zoneRects["bottom-right"]?.height).toBe(SHELL_1440.height);
    expect(state.zones["bottom-right"].order).toEqual(["cube"]);

    // Opening Right snaps cube back into the bottom-right cell.
    state = dockSurface(state, appSurface("panel"), "ws-1", "right", { viewport: VP_1440 });
    const paired = solveDockLayout({
      shell: SHELL_1440,
      sidebarWidth: SIDEBAR_W,
      zones: state.zones,
      liveKeys: new Set(["cube", "panel"]),
      viewport: VP_1440,
    });
    expect(paired.cornerFallbackAsRight).toBe(false);
    expect(paired.zoneRects.right).not.toBeNull();
    expect(paired.zoneRects["bottom-right"]!.top).toBeGreaterThan(paired.zoneRects.right!.top);
    assertExactTiling(paired, SHELL_1440, "corner snapped back");
  });

  it("lets the right zone drag to near full width and stops exactly at Main's minimum, then refits on shrink", () => {
    const SHELL_1920: ShellBounds = { left: 0, top: 38, width: 1920, height: 1042 };
    const VP_1920 = { width: 1920, height: 1080 };
    let state = createInitialWindowState(null, VP_1920, SHELL_1920, "ws-1");
    state = dockSurface(state, appSurface("a-right"), "ws-1", "right", { viewport: VP_1920, now: 10 });
    const live = new Set(["a-right"]);
    const solve = (zones: SurfaceWindowState["zones"], shell = SHELL_1920, viewport = VP_1920) =>
      solveDockLayout({ shell, sidebarWidth: SIDEBAR_W, zones, liveKeys: live, viewport });

    const areaW = SHELL_1920.width - SIDEBAR_W;
    const divider = solve(state.zones).outerDividers.find((d) => d.track === "right")!;
    expect(divider.max).toBe(areaW - DOCK_DIVIDER_SIZE - MAIN_MIN_WIDTH);

    const dragged = clampOuterDividerValue(divider, areaW - 10);
    state = setZoneTrackSize(state, "right", dragged, VP_1920, SHELL_1920.height);
    const wide = solve(state.zones);
    expect(wide.mainRect.width).toBe(MAIN_MIN_WIDTH);
    expect(wide.zoneRects.right!.width).toBe(areaW - DOCK_DIVIDER_SIZE - MAIN_MIN_WIDTH);
    // Past both former caps: 720px and 60% of the viewport.
    expect(wide.zoneRects.right!.width).toBeGreaterThan(VP_1920.width * 0.6);
    assertExactTiling(wide, SHELL_1920, "right dragged to Main minimum");

    const SHELL_SMALL: ShellBounds = { left: 0, top: 38, width: 1100, height: 700 };
    const shrunk = solve(state.zones, SHELL_SMALL, { width: 1100, height: 738 });
    expect(shrunk.mainRect.width).toBe(MAIN_MIN_WIDTH);
    expect(shrunk.zoneRects.right!.width).toBe(SHELL_SMALL.width - SIDEBAR_W - DOCK_DIVIDER_SIZE - MAIN_MIN_WIDTH);
    assertExactTiling(shrunk, SHELL_SMALL, "persisted wide right refits on shrink");
  });

  it("enforces clamp order at 1280x800 with every zone maximized and restores saved sizes on regrow", () => {
    const SHELL_1280: ShellBounds = { left: 0, top: 38, width: 1280, height: 762 };
    const VP_1280 = { width: 1280, height: 800 };

    let state = createInitialWindowState(null, VP_1280, SHELL_1280, "ws-1");
    state = dockSurface(state, appSurface("a-right"), "ws-1", "right", { viewport: VP_1280, now: 10 });
    state = dockSurface(state, appSurface("a-bottom"), "ws-1", "bottom", { viewport: VP_1280, now: 20 });
    state = dockSurface(state, appSurface("a-top"), "ws-1", "top", { viewport: VP_1280, now: 30 });
    state = dockSurface(state, appSurface("a-corner"), "ws-1", "bottom-right", { viewport: VP_1280, now: 40 });

    // Size every zone large (sized for 1920x1080) and solve at 1280x800: Main still keeps >= 480x240.
    const VP_1920 = { width: 1920, height: 1080 };
    const SHELL_1920: ShellBounds = { left: 0, top: 38, width: 1920, height: 1042 };
    const maxedState = setZoneTrackSize(
      setZoneTrackSize(
        setZoneTrackSize(state, "right", 720, VP_1920, SHELL_1920.height),
        "top",
        400,
        VP_1920,
        SHELL_1920.height,
      ),
      "bottom",
      500,
      VP_1920,
      SHELL_1920.height,
    );
    const maxed1280 = solveDockLayout({
      shell: SHELL_1280,
      sidebarWidth: SIDEBAR_W,
      zones: maxedState.zones,
      liveKeys: new Set(["a-right", "a-bottom", "a-top", "a-corner"]),
      viewport: VP_1280,
    });
    expect(maxed1280.mainRect.width).toBeGreaterThanOrEqual(MAIN_MIN_WIDTH);
    expect(maxed1280.mainRect.height).toBeGreaterThanOrEqual(MAIN_MIN_HEIGHT);
    assertExactTiling(maxed1280, SHELL_1280, "1280x800 maxed clamped");

    // Set large user sizes that fit at 1920x1080 but must shrink at 1280x800.
    state = setZoneTrackSize(state, "right", 600, VP_1920, SHELL_1920.height);
    state = setZoneTrackSize(state, "top", 300, VP_1920, SHELL_1920.height);
    state = setZoneTrackSize(state, "bottom", 360, VP_1920, SHELL_1920.height);
    const savedRight = state.zones.right.size;
    const savedTop = state.zones.top.size;
    const savedBottom = state.zones.bottom.size;

    // Shrink window to 1280x800: Main must remain >= 480x240, saved sizes must NOT be overwritten.
    const shrunk = solveDockLayout({
      shell: SHELL_1280,
      sidebarWidth: SIDEBAR_W,
      zones: state.zones,
      liveKeys: new Set(["a-right", "a-bottom", "a-top", "a-corner"]),
      viewport: VP_1280,
    });
    expect(shrunk.mainRect.width).toBeGreaterThanOrEqual(MAIN_MIN_WIDTH);
    expect(shrunk.mainRect.height).toBeGreaterThanOrEqual(MAIN_MIN_HEIGHT);
    expect(shrunk.zoneRects.right!.width).toBeLessThan(savedRight!);
    expect(shrunk.zoneRects.top!.height).toBeLessThan(savedTop!);
    assertExactTiling(shrunk, SHELL_1280, "1280x800 clamped");
    expect(state.zones.right.size).toBe(savedRight);
    expect(state.zones.top.size).toBe(savedTop);
    expect(state.zones.bottom.size).toBe(savedBottom);

    // Shrink even further (narrow viewport 1020px) so minimum widths can't fit: most recently opened zone auto-hides.
    const SHELL_TINY: ShellBounds = { left: 0, top: 38, width: 1020, height: 500 };
    const tiny = solveDockLayout({
      shell: SHELL_TINY,
      sidebarWidth: SIDEBAR_W,
      zones: state.zones,
      liveKeys: new Set(["a-right", "a-bottom", "a-top", "a-corner"]),
      viewport: { width: 1020, height: 538 },
    });
    expect(tiny.autoHiddenZones.size).toBeGreaterThan(0);
    expect(tiny.autoHiddenZones.has("bottom-right")).toBe(true);
    expect(tiny.mainRect.width).toBeGreaterThanOrEqual(MAIN_MIN_WIDTH);
    expect(tiny.mainRect.height).toBeGreaterThanOrEqual(MAIN_MIN_HEIGHT);

    // Re-grow to 1920x1080: saved sizes return intact.
    const regrown = solveDockLayout({
      shell: SHELL_1920,
      sidebarWidth: SIDEBAR_W,
      zones: state.zones,
      liveKeys: new Set(["a-right", "a-bottom", "a-top", "a-corner"]),
      viewport: VP_1920,
    });
    expect(regrown.autoHiddenZones.size).toBe(0);
    expect(regrown.zoneRects.right?.width).toBe(savedRight);
    expect(regrown.zoneRects.top?.height).toBe(savedTop);
    expect(regrown.zoneRects.bottom?.height).toBe(savedBottom);
  });

  it("matches Iris §6 viewport defaults at 1280x800, 1440x900, and 1920x1080", () => {
    expect(defaultRightColWidth(1280)).toBe(400);
    expect(defaultRightColWidth(1440)).toBe(440);
    expect(defaultRightColWidth(1920)).toBe(520);
    expect(defaultTopHeight(762)).toBeGreaterThanOrEqual(140);
    expect(defaultTopHeight(762)).toBeLessThanOrEqual(160);
    expect(defaultBottomRowHeight(862)).toBeGreaterThanOrEqual(235);
    expect(defaultBottomRowHeight(862)).toBeLessThanOrEqual(250);
  });
});

describe("surfaceWindowModel — reducer, persistence & authority", () => {
  const VP = { width: 1440, height: 900 };

  it("docks, moves, reorders, resizes, hides/collapses, resets, and respects zone capacity", () => {
    let state: SurfaceWindowState = createInitialWindowState(null, VP, undefined, "ws-1");
    state = dockSurface(state, appSurface("a1"), "ws-1", "bottom-right", { viewport: VP });
    state = dockSurface(state, appSurface("a2"), "ws-1", "bottom-right", { viewport: VP });
    expect(state.zones["bottom-right"].order).toEqual(["a1", "a2"]);

    // Corner holds max 2; 3rd app is refused without evicting.
    const afterFull = dockSurface(state, appSurface("a3"), "ws-1", "bottom-right", { viewport: VP });
    expect(afterFull.zones["bottom-right"].order).toEqual(["a1", "a2"]);
    expect(ZONE_MAX_SURFACES["bottom-right"]).toBe(2);

    // Reorder within zone.
    state = reorderSurfaceInZone(state, "bottom-right", appSurface("a2"), 0, VP);
    expect(state.zones["bottom-right"].order).toEqual(["a2", "a1"]);

    // Resize inner divider.
    state = resizeZoneDivider(state, "bottom-right", ["a2", "a1"], 0, 40, 400);
    expect(state.zones["bottom-right"].ratios[0]).toBeGreaterThan(0.5);

    // Hide a2: remains in order, but hidden.
    state = toggleSurfaceHiddenInDock(state, appSurface("a2"));
    expect(state.zones["bottom-right"].hidden).toEqual(["a2"]);
    state = toggleSurfaceHiddenInDock(state, appSurface("a1"));
    expect(state.zones["bottom-right"].hidden).toEqual(["a2", "a1"]);

    // When all apps in zone are hidden, zone collapses to null rect.
    const collapsedSol = solveDockLayout({
      shell: { left: 0, top: 38, width: 1440, height: 862 },
      sidebarWidth: 280,
      zones: state.zones,
      liveKeys: new Set(["a1", "a2"]),
      viewport: VP,
    });
    expect(collapsedSol.zoneRects["bottom-right"]).toBeNull();

    // Reset track restores null (viewport default).
    state = setZoneTrackSize(state, "right", 520, VP, 862);
    expect(state.zones.right.size).toBe(520);
    state = resetZoneTrackSize(state, "right");
    expect(state.zones.right.size).toBeNull();
  });

  it("reveals a hidden docked app, including in a workspace that is not active yet", () => {
    let state = createInitialWindowState(null, VP, undefined, "ws-1");
    state = dockSurface(state, appSurface("a1"), "ws-1", "right", { viewport: VP });
    state = setSurfaceHiddenInDock(state, appSurface("a1"), true);
    expect(revealDockedSurface(state, appSurface("a1")).zones.right.hidden).toEqual([]);

    const away = setActiveWorkspace(state, "ws-2");
    const revealed = revealDockedSurface(away, appSurface("a1"));
    expect(revealed.activeWorkspaceId).toBe("ws-2");
    expect(setActiveWorkspace(revealed, "ws-1").zones.right.hidden).toEqual([]);
    expect(revealDockedSurface(revealed, appSurface("a1"))).toBe(revealed);
  });

  it("persists zone sizes and order per workspace and round-trips cleanly", () => {
    let state = createInitialWindowState(null, VP, undefined, "ws-alpha");
    state = dockSurface(state, appSurface("alpha-top"), "ws-alpha", "top", { viewport: VP });
    state = setZoneTrackSize(state, "top", 190, VP, 862);

    state = setActiveWorkspace(state, "ws-beta");
    expect(state.zones.top.order).toEqual([]);
    state = dockSurface(state, appSurface("beta-right"), "ws-beta", "right", { viewport: VP });
    state = setZoneTrackSize(state, "right", 495, VP, 862);

    const serialized = serializePersistedDockLayout(state);
    const parsed = parsePersistedDockLayout(JSON.parse(JSON.stringify(serialized)));
    expect(parsed).not.toBeNull();

    const restoredAlpha = createInitialWindowState(parsed, VP, undefined, "ws-alpha");
    expect(restoredAlpha.zones.top.order).toEqual(["alpha-top"]);
    expect(restoredAlpha.zones.top.size).toBe(190);
    expect(restoredAlpha.zones.right.order).toEqual([]);

    const restoredBeta = setActiveWorkspace(restoredAlpha, "ws-beta");
    expect(restoredBeta.zones.right.order).toEqual(["beta-right"]);
    expect(restoredBeta.zones.right.size).toBe(495);

    // Legacy v2 payloads reset calmly to null.
    expect(parsePersistedDockLayout({ version: 2, order: [] })).toBeNull();
  });

  it("enforces agent placement authority and records collapsed-zone reopens", () => {
    let state = createInitialWindowState(null, VP, undefined, "ws-1");
    state = dockSurface(state, appSurface("app-own"), "ws-1", "right", { viewport: VP });
    state = setSurfaceHiddenInDock(state, appSurface("app-own"), true);

    // Foreign agent is refused without mutating state.
    const foreignAttempt = applyPlacementRequest(state, {
      action: "dock",
      appId: "app-own",
      workspaceId: "ws-1",
      zone: "top",
      actor: "agent",
      callerTabId: "tab-foreign",
      controllerTabId: "tab-owner",
      viewport: VP,
    });
    expect(foreignAttempt.ok).toBe(false);
    if (!foreignAttempt.ok) {
      expect(foreignAttempt.error).toBe("app_controlled_by_another_tab");
      expect(foreignAttempt.state).toBe(state);
    }

    // Controlling agent docking onto owner-collapsed zone opens it and records reopenedCollapsed.
    const ownAttempt = applyPlacementRequest(state, {
      action: "dock",
      appId: "app-own",
      workspaceId: "ws-1",
      zone: "right",
      actor: "agent",
      callerTabId: "tab-owner",
      controllerTabId: "tab-owner",
      viewport: VP,
    });
    expect(ownAttempt.ok).toBe(true);
    if (ownAttempt.ok) {
      expect(ownAttempt.event.reopenedCollapsed).toBe(true);
      expect(ownAttempt.state.zones.right.hidden).toEqual([]);
      expect(ownAttempt.state.lastPlacementEvent?.reopenedCollapsed).toBe(true);
    }

    // Owner UI is always allowed to move any app.
    const ownerAttempt = applyPlacementRequest(ownAttempt.state, {
      action: "undock",
      appId: "app-own",
      workspaceId: "ws-1",
      target: "floating",
      actor: "owner",
      viewport: VP,
    });
    expect(ownerAttempt.ok).toBe(true);
    if (ownerAttempt.ok) {
      expect(ownerAttempt.state.entries["app-own"]?.mode).toBe("floating");
      expect(ownerAttempt.state.zones.right.order).toEqual([]);
    }
  });

  it("resolves corner snap over Right/Bottom overlap and flags full zones", () => {
    const shell: ShellBounds = { left: 0, top: 38, width: 1440, height: 862 };
    let state = createInitialWindowState(null, VP, shell, "ws-1");
    state = dockSurface(state, appSurface("c1"), "ws-1", "bottom-right", { viewport: VP });
    const live = new Set(["c1", "moving"]);

    // Pointer inside 120x120 bottom-right square snaps to bottom-right.
    const snap = resolveEdgeSnap({
      pointer: { x: 1440 - 40, y: 38 + 862 - 40 },
      windowRect: { x: 900, y: 500, width: 420, height: 320 },
      shellRect: shell,
      dock: {
        zones: state.zones,
        liveKeys: live,
        sidebarWidth: 280,
        viewport: VP,
        movingKey: "moving",
      },
    });
    expect(snap.kind).toBe("dock");
    if (snap.kind === "dock") {
      expect(snap.zone).toBe("bottom-right");
      expect(snap.full).toBe(false);
    }

    // Fill corner (max 2) and verify full flag on preview.
    state = dockSurface(state, appSurface("c2"), "ws-1", "bottom-right", { viewport: VP });
    const preview = computeZoneDropPreview({
      shell,
      sidebarWidth: 280,
      zones: state.zones,
      liveKeys: new Set(["c1", "c2", "moving"]),
      viewport: VP,
      zone: "bottom-right",
      movingKey: "moving",
    });
    expect(preview.full).toBe(true);
  });
});
