import {
  appSurface,
  bringSurfaceFloatingToFront,
  canPruneWorkspaceSurfaces,
  DEFAULT_VIEWPORT,
  detachSurfaceToOsWindow,
  dockSurfaceRight,
  moveDockedSurfaceRight,
  openSurfaceFloatingWithDefaultRect,
  pruneClosedSurfaceWindows,
  removeSurfaceWindow,
  setDetachedSurfaceBounds,
  setSurfaceWindowMode,
  stickFloatingSurface,
  undockSurfaceToFull,
  unsnapDockedSurfaceToFloating,
  updateSurfaceFloatingRect,
  type DetachedAppBounds,
  type DockMoveDirection,
  type DockRightPosition,
  type FloatingAppRect,
  type ShellBounds,
  type StickyEdgeAnchor,
  type ViewportSize,
  type WorkspaceAppWindowMode,
  type WorkspaceAppWindowState,
} from "./surfaceWindowModel";

export * from "./surfaceWindowModel";

export function dockAppRight(
  state: WorkspaceAppWindowState,
  appId: string,
  workspaceId: string,
  position?: DockRightPosition,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
): WorkspaceAppWindowState {
  return dockSurfaceRight(state, appSurface(appId), workspaceId, position, viewport);
}

export function moveDockedAppRight(
  state: WorkspaceAppWindowState,
  appId: string,
  direction: DockMoveDirection,
): WorkspaceAppWindowState {
  return moveDockedSurfaceRight(state, appSurface(appId), direction);
}

export function setAppWindowMode(
  state: WorkspaceAppWindowState,
  appId: string,
  workspaceId: string,
  mode: WorkspaceAppWindowMode,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
): WorkspaceAppWindowState {
  return setSurfaceWindowMode(state, appSurface(appId), workspaceId, mode, viewport);
}

export function openAppFloatingWithDefaultRect(
  state: WorkspaceAppWindowState,
  appId: string,
  workspaceId: string,
  defaultRect: FloatingAppRect,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
  shellRect?: ShellBounds,
): { state: WorkspaceAppWindowState; mode: WorkspaceAppWindowMode; created: boolean } {
  return openSurfaceFloatingWithDefaultRect(
    state,
    appSurface(appId),
    workspaceId,
    defaultRect,
    viewport,
    shellRect,
  );
}

export function undockAppToTab(
  state: WorkspaceAppWindowState,
  appId: string,
  workspaceId?: string,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
): WorkspaceAppWindowState {
  return undockSurfaceToFull(state, appSurface(appId), workspaceId, viewport);
}

export function detachAppToOsWindow(
  state: WorkspaceAppWindowState,
  appId: string,
  workspaceId?: string,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
): WorkspaceAppWindowState {
  return detachSurfaceToOsWindow(state, appSurface(appId), workspaceId, viewport);
}

export function updateFloatingRect(
  state: WorkspaceAppWindowState,
  appId: string,
  rect: FloatingAppRect,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
  options?: {
    edgeAnchor?: StickyEdgeAnchor | null;
    shellRect?: ShellBounds;
    now?: number;
  },
): WorkspaceAppWindowState {
  return updateSurfaceFloatingRect(state, appSurface(appId), rect, viewport, options);
}

export function stickFloatingApp(
  state: WorkspaceAppWindowState,
  appId: string,
  workspaceId: string,
  rect: FloatingAppRect,
  anchor: StickyEdgeAnchor,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
  shellRect?: ShellBounds,
  now?: number,
): WorkspaceAppWindowState {
  return stickFloatingSurface(
    state,
    appSurface(appId),
    workspaceId,
    rect,
    anchor,
    viewport,
    shellRect,
    now,
  );
}

export function unsnapDockedAppToFloating(
  state: WorkspaceAppWindowState,
  appId: string,
  workspaceId: string,
  rect: FloatingAppRect,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
  now?: number,
): WorkspaceAppWindowState {
  return unsnapDockedSurfaceToFloating(state, appSurface(appId), workspaceId, rect, viewport, now);
}

export function bringFloatingToFront(
  state: WorkspaceAppWindowState,
  appId: string,
): WorkspaceAppWindowState {
  return bringSurfaceFloatingToFront(state, appSurface(appId));
}

export function setDetachedWindowBounds(
  state: WorkspaceAppWindowState,
  appId: string,
  bounds: DetachedAppBounds,
): WorkspaceAppWindowState {
  return setDetachedSurfaceBounds(state, appSurface(appId), bounds);
}

export function removeAppWindow(
  state: WorkspaceAppWindowState,
  appId: string,
): WorkspaceAppWindowState {
  return removeSurfaceWindow(state, appSurface(appId));
}

export function pruneClosedAppWindows(
  state: WorkspaceAppWindowState,
  workspaceId: string,
  activeAppIds: ReadonlySet<string> | readonly string[],
): WorkspaceAppWindowState {
  return pruneClosedSurfaceWindows(state, "app", workspaceId, activeAppIds);
}

export function canPruneWorkspaceApps(input: {
  loaded: boolean;
  loading: boolean;
  activeAppIds: readonly string[];
  restoredAppIds: ReadonlySet<string>;
  hasPruneGateOpened: boolean;
}): { allowed: boolean; nextGateOpen: boolean } {
  return canPruneWorkspaceSurfaces({
    loaded: input.loaded,
    loading: input.loading,
    activeSurfaceIds: input.activeAppIds,
    restoredSurfaceIds: input.restoredAppIds,
    hasPruneGateOpened: input.hasPruneGateOpened,
  });
}
