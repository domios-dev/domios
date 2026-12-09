import { useCallback, useSyncExternalStore } from "react";
import {
  applyPlacementRequest,
  appSurface,
  bringSurfaceFloatingToFront,
  clampAllWindowGeometry,
  createInitialWindowState,
  DEFAULT_VIEWPORT,
  detachSurfaceToOsWindow,
  dockSurface,
  findSurfaceZone,
  getSurfaceEntry,
  moveDockedSurfaceInZone,
  openSurfaceFloatingWithDefaultRect,
  parsePersistedDockLayout,
  pruneClosedSurfaceWindows,
  removeSurfaceWindow,
  resetZoneTrackSize,
  resizeCrossJunctionTracks,
  resizeZoneDivider,
  serializePersistedDockLayout,
  setActiveWorkspace,
  setDetachedSurfaceBounds,
  setSurfaceHiddenInDock,
  setSurfaceWindowMode,
  setSurfaceWorkspace,
  setZoneRatios,
  setZoneTrackSize,
  stickFloatingSurface,
  surfaceKey,
  toggleSurfaceHiddenInDock,
  undockSurfaceToFull,
  unsnapDockedSurfaceToFloating,
  updateSurfaceFloatingRect,
  zoneHasRoomFor,
  type AgentPlacementRequest,
  type AgentPlacementResult,
  type DetachedAppBounds,
  type DockMoveDirection,
  type DockSurfaceOptions,
  type DockZone,
  type FloatingAppRect,
  type FloatingSurfaceRect,
  type OuterDividerTrack,
  type PersistedDockLayout,
  type ShellBounds,
  type StickyEdgeAnchor,
  type SurfaceKind,
  type SurfaceRef,
  type SurfaceWindowEntry,
  type SurfaceWindowMode,
  type SurfaceWindowState,
  type ViewportSize,
  type WorkspaceAppWindowMode,
  type WorkspaceAppWindowState,
} from "./surfaceWindowModel";
import { MAIN_LEAF, type SplitEdge } from "./splitTreeModel";
import {
  placeSurfaceInSplit,
  replaceSplitSurface,
  resizeSplitDivider,
  revealDockedSurface,
} from "./splitWindowModel";
import {
  hasLastPlacement,
  rememberIdentity,
  rememberRemoved,
  resetWorkspaceLayout,
  restoreLastPlacement,
  type RestoreGeometry,
} from "./placementMemoryModel";
import { rememberAppPlacement } from "../../lib/workspaceAppsDeepLink";
import {
  OPEN_SURFACES_UNKNOWN,
  isLiveDockKey,
  pruneClosedDockKeys,
  type OpenSurfaces,
} from "./dockLiveness";
import { traceDockZones } from "./dockZoneTrace";

export const DOCK_LAYOUT_STORAGE_KEY = "codeterm.dockLayout.v3";

const LEGACY_STORAGE_KEYS = [
  "codeterm.workspaceAppSplitWidth.v2",
  "codeterm.workspaceAppDockedStack.v2",
  "codeterm.workspaceAppWindowLayout.v2",
];

function currentViewport(): ViewportSize {
  if (typeof window === "undefined") return DEFAULT_VIEWPORT;
  return {
    width: window.innerWidth || DEFAULT_VIEWPORT.width,
    height: window.innerHeight || DEFAULT_VIEWPORT.height,
  };
}

function readPersistedDockLayout(): PersistedDockLayout | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(DOCK_LAYOUT_STORAGE_KEY);
    if (!raw) return null;
    return parsePersistedDockLayout(JSON.parse(raw));
  } catch {
    return null;
  }
}

function persistDockLayout(next: SurfaceWindowState): void {
  if (typeof localStorage === "undefined") return;
  try {
    const payload = serializePersistedDockLayout(next);
    if (payload.entries.length === 0 && Object.keys(payload.byWorkspace).length === 0 && !payload.memory) {
      localStorage.removeItem(DOCK_LAYOUT_STORAGE_KEY);
      return;
    }
    localStorage.setItem(DOCK_LAYOUT_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota or privacy-mode failures.
  }
}

function hydrateState(
  viewport = currentViewport(),
  shellRect?: ShellBounds,
  activeWorkspaceId = "",
): {
  hydrated: SurfaceWindowState;
  restoredAppIds: Set<string>;
  restoredTabIds: Set<string>;
} {
  const hydrated = createInitialWindowState(
    readPersistedDockLayout(),
    viewport,
    shellRect,
    activeWorkspaceId,
  );
  const restoredAppIds = new Set<string>();
  const restoredTabIds = new Set<string>();
  for (const entry of Object.values(hydrated.entries)) {
    if (entry.surfaceKind === "tab") restoredTabIds.add(entry.surfaceId);
    else restoredAppIds.add(entry.surfaceId);
  }
  return { hydrated, restoredAppIds, restoredTabIds };
}

const initial = hydrateState();
let state: SurfaceWindowState = initial.hydrated;
let restoredAppIds: Set<string> = initial.restoredAppIds;
let restoredTabIds: Set<string> = initial.restoredTabIds;
let openSurfaces: OpenSurfaces = OPEN_SURFACES_UNKNOWN;
const isLiveKey = (key: string): boolean => isLiveDockKey(state, openSurfaces, key);
const listeners = new Set<() => void>();
const placementRestoreListeners = new Set<(appId: string) => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function commit(next: SurfaceWindowState, options: { persist?: boolean; cause?: string } = {}): void {
  if (next === state) return;
  const shouldPersist = options.persist ?? true;
  traceDockZones(options.cause ?? "placement", state, next);
  state = next;
  if (shouldPersist) {
    persistDockLayout(next);
  }
  emit();
}

export const workspaceAppWindowStore = {
  get(): WorkspaceAppWindowState {
    return state;
  },
  getSurfaceEntry(surface: SurfaceRef): SurfaceWindowEntry | undefined {
    return getSurfaceEntry(state, surface);
  },
  getSurfaceZone(surface: SurfaceRef): DockZone | null {
    return findSurfaceZone(state.zones, surfaceKey(surface));
  },
  getRestoredAppIds(): ReadonlySet<string> {
    return restoredAppIds;
  },
  getRestoredSurfaceIds(kind: SurfaceKind): ReadonlySet<string> {
    return kind === "tab" ? restoredTabIds : restoredAppIds;
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  persistLayout(): void {
    persistDockLayout(state);
  },
  rehydrateFromStorage(
    viewport = currentViewport(),
    shellRect?: ShellBounds,
    activeWorkspaceId = state.activeWorkspaceId,
  ): void {
    const next = hydrateState(viewport, shellRect, activeWorkspaceId);
    traceDockZones("rehydrate", state, next.hydrated);
    state = next.hydrated;
    restoredAppIds = next.restoredAppIds;
    restoredTabIds = next.restoredTabIds;
    emit();
  },
  setActiveWorkspace(workspaceId: string): void {
    commit(setActiveWorkspace(state, workspaceId), { persist: false, cause: "switch" });
  },
  setSurfaceMode(
    surface: SurfaceRef,
    workspaceId: string,
    mode: SurfaceWindowMode,
    viewport = currentViewport(),
    dockZone: DockZone = "right",
  ): void {
    const next =
      mode === "docked"
        ? dockSurface(state, surface, workspaceId, dockZone, { viewport, isLiveKey })
        : setSurfaceWindowMode(state, surface, workspaceId, mode, viewport, dockZone);
    commit(next, { persist: true });
  },
  setMode(
    appId: string,
    workspaceId: string,
    mode: WorkspaceAppWindowMode,
    viewport = currentViewport(),
    dockZone: DockZone = "right",
  ): void {
    workspaceAppWindowStore.setSurfaceMode(appSurface(appId), workspaceId, mode, viewport, dockZone);
  },
  dockSurface(
    surface: SurfaceRef,
    workspaceId: string,
    zone: DockZone = "right",
    options?: DockSurfaceOptions,
  ): void {
    commit(
      dockSurface(state, surface, workspaceId, zone, {
        viewport: currentViewport(),
        isLiveKey,
        ...options,
      }),
      { persist: true },
    );
  },
  dockApp(
    appId: string,
    workspaceId: string,
    zone: DockZone = "right",
    options?: DockSurfaceOptions,
  ): void {
    workspaceAppWindowStore.dockSurface(appSurface(appId), workspaceId, zone, options);
  },
  moveDockedSurfaceInZone(
    surface: SurfaceRef,
    direction: DockMoveDirection,
    viewport = currentViewport(),
  ): void {
    commit(moveDockedSurfaceInZone(state, surface, direction, viewport), { persist: true });
  },
  setSurfaceHidden(surface: SurfaceRef, hidden: boolean): void {
    commit(setSurfaceHiddenInDock(state, surface, hidden), { persist: true });
  },
  splitSurface(
    surface: SurfaceRef,
    workspaceId: string,
    edge: SplitEdge,
    targetKey: string = MAIN_LEAF,
    viewport = currentViewport(),
  ): void {
    commit(placeSurfaceInSplit(state, surface, workspaceId, targetKey, edge, viewport), { persist: true });
  },
  replaceSplitPane(
    surface: SurfaceRef,
    workspaceId: string,
    targetKey: string,
    viewport = currentViewport(),
  ): void {
    commit(replaceSplitSurface(state, surface, workspaceId, targetKey, viewport), { persist: true });
  },
  resizeSplit(
    beforeKey: string,
    afterKey: string,
    deltaPx: number,
    usableSpan: number,
    options?: { persist?: boolean },
  ): void {
    commit(resizeSplitDivider(state, beforeKey, afterKey, deltaPx, usableSpan), {
      persist: options?.persist ?? true,
    });
  },
  revealDockedSurface(surface: SurfaceRef): void {
    commit(revealDockedSurface(state, surface), { persist: true });
  },
  toggleSurfaceHidden(surface: SurfaceRef): void {
    commit(toggleSurfaceHiddenInDock(state, surface), { persist: true });
  },
  toggleAppHidden(appId: string): void {
    workspaceAppWindowStore.toggleSurfaceHidden(appSurface(appId));
  },
  setZoneTrackSize(
    track: OuterDividerTrack,
    sizePx: number,
    viewport = currentViewport(),
    shellHeight = viewport.height,
    options?: { persist?: boolean },
  ): void {
    commit(setZoneTrackSize(state, track, sizePx, viewport, shellHeight), {
      persist: options?.persist ?? true,
    });
  },
  resetZoneTrackSize(track: OuterDividerTrack): void {
    commit(resetZoneTrackSize(state, track), { persist: true });
  },
  resizeCrossJunction(
    rightWidthPx: number,
    bottomHeightPx: number,
    viewport = currentViewport(),
    shellHeight = viewport.height,
    options?: { persist?: boolean },
  ): void {
    commit(resizeCrossJunctionTracks(state, rightWidthPx, bottomHeightPx, viewport, shellHeight), {
      persist: options?.persist ?? true,
    });
  },
  setZoneRatios(
    zone: DockZone,
    visibleKeys: readonly string[],
    visibleRatios: readonly number[],
    axisSpanPx: number,
    options?: { persist?: boolean },
  ): void {
    commit(setZoneRatios(state, zone, visibleKeys, visibleRatios, axisSpanPx), {
      persist: options?.persist ?? true,
    });
  },
  resizeZoneDivider(
    zone: DockZone,
    visibleKeys: readonly string[],
    dividerIndex: number,
    deltaPx: number,
    axisSpanPx: number,
  ): void {
    commit(resizeZoneDivider(state, zone, visibleKeys, dividerIndex, deltaPx, axisSpanPx), {
      persist: true,
    });
  },
  applyPlacement(request: AgentPlacementRequest): AgentPlacementResult {
    const result = applyPlacementRequest(state, {
      viewport: currentViewport(),
      isLiveKey,
      ...request,
    });
    if (result.ok) {
      commit(result.state, { persist: true });
    }
    return result;
  },
  openSurfaceFloatingWithDefaultRect(
    surface: SurfaceRef,
    workspaceId: string,
    defaultRect: FloatingSurfaceRect,
    viewport = currentViewport(),
    shellRect?: ShellBounds,
  ): SurfaceWindowMode {
    const result = openSurfaceFloatingWithDefaultRect(
      state,
      surface,
      workspaceId,
      defaultRect,
      viewport,
      shellRect,
    );
    commit(result.state, { persist: result.created });
    return result.mode;
  },
  openFloatingWithDefaultRect(
    appId: string,
    workspaceId: string,
    defaultRect: FloatingAppRect,
    viewport = currentViewport(),
    shellRect?: ShellBounds,
  ): WorkspaceAppWindowMode {
    return workspaceAppWindowStore.openSurfaceFloatingWithDefaultRect(
      appSurface(appId),
      workspaceId,
      defaultRect,
      viewport,
      shellRect,
    );
  },
  undockSurfaceToFull(
    surface: SurfaceRef,
    workspaceId?: string,
    viewport = currentViewport(),
  ): void {
    commit(undockSurfaceToFull(state, surface, workspaceId, viewport), { persist: true });
  },
  undockToTab(appId: string, workspaceId?: string, viewport = currentViewport()): void {
    commit(undockSurfaceToFull(state, appSurface(appId), workspaceId, viewport), { persist: true });
  },
  detachToOsWindow(appId: string, workspaceId?: string, viewport = currentViewport()): void {
    commit(detachSurfaceToOsWindow(state, appSurface(appId), workspaceId, viewport), {
      persist: true,
    });
  },
  stickFloatingSurface(
    surface: SurfaceRef,
    workspaceId: string,
    rect: FloatingSurfaceRect,
    anchor: StickyEdgeAnchor,
    viewport = currentViewport(),
    shellRect?: ShellBounds,
  ): void {
    commit(stickFloatingSurface(state, surface, workspaceId, rect, anchor, viewport, shellRect), {
      persist: true,
    });
  },
  stickFloating(
    appId: string,
    workspaceId: string,
    rect: FloatingAppRect,
    anchor: StickyEdgeAnchor,
    viewport = currentViewport(),
    shellRect?: ShellBounds,
  ): void {
    commit(
      stickFloatingSurface(
        state,
        appSurface(appId),
        workspaceId,
        rect,
        anchor,
        viewport,
        shellRect,
      ),
      { persist: true },
    );
  },
  unsnapDockedSurfaceToFloating(
    surface: SurfaceRef,
    workspaceId: string,
    rect: FloatingSurfaceRect,
    viewport = currentViewport(),
    options?: { persist?: boolean },
  ): void {
    commit(unsnapDockedSurfaceToFloating(state, surface, workspaceId, rect, viewport), {
      persist: options?.persist ?? false,
    });
  },
  unsnapDockedToFloating(
    appId: string,
    workspaceId: string,
    rect: FloatingAppRect,
    viewport = currentViewport(),
    options?: { persist?: boolean },
  ): void {
    commit(unsnapDockedSurfaceToFloating(state, appSurface(appId), workspaceId, rect, viewport), {
      persist: options?.persist ?? false,
    });
  },
  updateSurfaceFloatingRect(
    surface: SurfaceRef,
    rect: FloatingSurfaceRect,
    viewport = currentViewport(),
    options?: {
      persist?: boolean;
      edgeAnchor?: StickyEdgeAnchor | null;
      shellRect?: ShellBounds;
    },
  ): void {
    const modelOpts =
      options && ("edgeAnchor" in options || options.shellRect)
        ? {
            ...("edgeAnchor" in options ? { edgeAnchor: options.edgeAnchor } : {}),
            ...(options.shellRect ? { shellRect: options.shellRect } : {}),
          }
        : undefined;
    commit(updateSurfaceFloatingRect(state, surface, rect, viewport, modelOpts), {
      persist: options?.persist ?? false,
    });
  },
  updateFloatingRect(
    appId: string,
    rect: FloatingAppRect,
    viewport = currentViewport(),
    options?: {
      persist?: boolean;
      edgeAnchor?: StickyEdgeAnchor | null;
      shellRect?: ShellBounds;
    },
  ): void {
    workspaceAppWindowStore.updateSurfaceFloatingRect(appSurface(appId), rect, viewport, options);
  },
  bringSurfaceToFront(surface: SurfaceRef): void {
    commit(bringSurfaceFloatingToFront(state, surface), { persist: false });
  },
  bringToFront(appId: string): void {
    commit(bringSurfaceFloatingToFront(state, appSurface(appId)), { persist: false });
  },
  setDetachedBounds(appId: string, bounds: DetachedAppBounds): void {
    state = setDetachedSurfaceBounds(state, appSurface(appId), bounds);
  },
  getDetachedBounds(appId: string): DetachedAppBounds | undefined {
    return state.detachedBounds[surfaceKey(appSurface(appId))];
  },
  isDetached(appId: string): boolean {
    return getSurfaceEntry(state, appSurface(appId))?.mode === "detached";
  },
  getDetachedAppIds(): string[] {
    return Object.values(state.entries)
      .filter((entry) => entry.surfaceKind === "app" && entry.mode === "detached")
      .map((entry) => entry.surfaceId);
  },
  clampToViewport(viewport = currentViewport(), shellRect?: ShellBounds): void {
    commit(clampAllWindowGeometry(state, viewport, shellRect), { persist: false });
  },
  setAppWorkspace(appId: string, workspaceId: string): void {
    commit(setSurfaceWorkspace(state, appSurface(appId), workspaceId), { persist: true });
  },
  removeSurface(surface: SurfaceRef, cause?: string): void {
    if (surface.kind === "tab") restoredTabIds.delete(surface.id);
    else restoredAppIds.delete(surface.id);
    commit(rememberRemoved(state, removeSurfaceWindow(state, surface)), { persist: true, cause });
  },
  rememberIdentity(surface: SurfaceRef, identity: string): void {
    // Saved with the next layout write: syncing must never persist an in-progress drag.
    commit(rememberIdentity(state, surfaceKey(surface), identity), { persist: false });
  },
  hasLastPlacement(workspaceId: string, identity: string): boolean {
    return hasLastPlacement(state, workspaceId, identity);
  },
  restoreLastPlacement(
    surface: SurfaceRef,
    workspaceId: string,
    identity: string,
    geometry: RestoreGeometry,
  ): ReturnType<typeof restoreLastPlacement> {
    const result = restoreLastPlacement(state, surface, workspaceId, identity, geometry);
    if (result) commit(result.state, { persist: true });
    return result;
  },
  requestPlacementRestore(appId: string): void {
    for (const listener of placementRestoreListeners) listener(appId);
  },
  subscribePlacementRestore(listener: (appId: string) => void): () => void {
    placementRestoreListeners.add(listener);
    return () => {
      placementRestoreListeners.delete(listener);
    };
  },
  resetLayout(workspaceId: string): void {
    const result = resetWorkspaceLayout(state, workspaceId);
    // The per-app placement default must agree, or the next open would dock the app again.
    for (const identity of result.identities) {
      if (identity.startsWith("slug:")) rememberAppPlacement(identity.slice("slug:".length), "full");
    }
    commit(result.state, { persist: true });
  },
  removeApp(appId: string, cause?: string): void {
    workspaceAppWindowStore.removeSurface(appSurface(appId), cause);
  },
  /** Whether a dock zone can take this surface, counting only open docked surfaces. */
  zoneHasRoomFor(zone: DockZone, surface: SurfaceRef): boolean {
    return zoneHasRoomFor(zone, state.zones[zone].order, surfaceKey(surface), isLiveKey);
  },
  /** Records which surfaces of a kind are open; with prune, drops closed ones' keys from every zone. */
  syncOpenSurfaces(
    kind: SurfaceKind,
    ids: ReadonlySet<string> | null,
    options: { prune: boolean },
  ): void {
    openSurfaces = kind === "tab" ? { ...openSurfaces, tabs: ids } : { ...openSurfaces, apps: ids };
    if (!options.prune || ids === null) return;
    const known: OpenSurfaces = kind === "tab" ? { apps: null, tabs: ids } : { apps: ids, tabs: null };
    commit(rememberRemoved(state, pruneClosedDockKeys(state, known)), { persist: true, cause: `prune-closed-${kind}` });
  },
  pruneWorkspaceSurfaces(
    kind: SurfaceKind,
    workspaceId: string,
    activeSurfaceIds: readonly string[],
  ): void {
    commit(rememberRemoved(state, pruneClosedSurfaceWindows(state, kind, workspaceId, activeSurfaceIds)), {
      persist: true,
      cause: `prune-workspace-${kind}:${workspaceId}`,
    });
  },
  pruneWorkspaceApps(workspaceId: string, activeAppIds: readonly string[]): void {
    workspaceAppWindowStore.pruneWorkspaceSurfaces("app", workspaceId, activeAppIds);
  },
  reset(): void {
    if (typeof localStorage !== "undefined") {
      try {
        localStorage.removeItem(DOCK_LAYOUT_STORAGE_KEY);
        for (const legacyKey of LEGACY_STORAGE_KEYS) {
          localStorage.removeItem(legacyKey);
        }
      } catch {
        // Ignore storage errors in tests.
      }
    }
    restoredAppIds = new Set();
    restoredTabIds = new Set();
    openSurfaces = OPEN_SURFACES_UNKNOWN;
    state = createInitialWindowState(null);
    emit();
  },
};

export const surfaceWindowStore = workspaceAppWindowStore;

export function useWorkspaceAppWindowState(): WorkspaceAppWindowState {
  return useSyncExternalStore(
    workspaceAppWindowStore.subscribe,
    workspaceAppWindowStore.get,
    workspaceAppWindowStore.get,
  );
}

export const useSurfaceWindowState = useWorkspaceAppWindowState;

export function useSurfaceWindowMode(surface: SurfaceRef): SurfaceWindowMode {
  const key = surfaceKey(surface);
  const readMode = (): SurfaceWindowMode => state.entries[key]?.mode ?? "full";
  return useSyncExternalStore(workspaceAppWindowStore.subscribe, readMode, readMode);
}

export function useWorkspaceAppWindowMode(appId: string): WorkspaceAppWindowMode {
  return useSurfaceWindowMode(appSurface(appId));
}

export interface TabItemWindowSummary {
  mode: SurfaceWindowMode;
  focused: boolean;
  focusedWindowed: boolean;
  dockedZone: DockZone | null;
  dockedIndex: number;
  dockedCount: number;
}

/** The focused tab id with its change notifications; `subscribe` must keep its identity across renders. */
export interface FocusedTabSource {
  subscribe(listener: () => void): () => void;
  read(): string | null;
}

/** A row reads focus as "is it me" and "is the focused tab windowed", so moving focus between two other rows skips it. */
export function useTabItemWindowSummary(tabId: string, focus: FocusedTabSource): TabItemWindowSummary {
  const key = `tab:${tabId}`;
  const subscribe = useCallback((listener: () => void) => {
    const releaseWindows = workspaceAppWindowStore.subscribe(listener);
    const releaseFocus = focus.subscribe(listener);
    return () => { releaseWindows(); releaseFocus(); };
  }, [focus]);
  const readEncoded = (): string => {
    const focusedTabId = focus.read();
    const mode = state.entries[key]?.mode ?? "full";
    const focusedMode = focusedTabId ? state.entries[`tab:${focusedTabId}`]?.mode : undefined;
    const focusedWindowed = focusedMode === "floating" || focusedMode === "docked" ? 1 : 0;
    const zone = mode === "docked" ? findSurfaceZone(state.zones, key) : null;
    const dockedIndex = zone ? state.zones[zone].order.indexOf(key) : -1;
    const dockedCount = zone ? state.zones[zone].order.length : 0;
    return `${mode}|${focusedWindowed}|${focusedTabId === tabId ? 1 : 0}|${zone ?? ""}|${dockedIndex}|${dockedCount}`;
  };
  const encoded = useSyncExternalStore(subscribe, readEncoded, readEncoded);
  const [mode, focusedWindowedFlag, focusedFlag, zoneStr, dockedIndexStr, dockedCountStr] = encoded.split("|");
  return {
    mode: mode as SurfaceWindowMode,
    focused: focusedFlag === "1",
    focusedWindowed: focusedWindowedFlag === "1",
    dockedZone: zoneStr ? (zoneStr as DockZone) : null,
    dockedIndex: Number(dockedIndexStr),
    dockedCount: Number(dockedCountStr),
  };
}
