import { useSyncExternalStore } from "react";
import {
  appSurface,
  bringSurfaceFloatingToFront,
  clampAllWindowGeometry,
  clampSplitWidth,
  createInitialWindowState,
  DEFAULT_SPLIT_WIDTH,
  DEFAULT_VIEWPORT,
  detachSurfaceToOsWindow,
  dockSurfaceRight,
  getSurfaceEntry,
  moveDockedSurfaceRight,
  openSurfaceFloatingWithDefaultRect,
  parsePersistedDockedStack,
  parsePersistedWindowLayout,
  pruneClosedSurfaceWindows,
  removeSurfaceWindow,
  resizeDockedStackDivider,
  serializePersistedDockedStack,
  serializePersistedWindowLayout,
  setDetachedSurfaceBounds,
  setDockedRightRatios,
  setSplitWidth,
  setSurfaceWindowMode,
  setSurfaceWorkspace,
  stickFloatingSurface,
  surfaceKey,
  undockSurfaceToFull,
  unsnapDockedSurfaceToFloating,
  updateSurfaceFloatingRect,
  type DetachedAppBounds,
  type DockMoveDirection,
  type DockRightPosition,
  type FloatingAppRect,
  type FloatingSurfaceRect,
  type PersistedDockedStack,
  type PersistedWindowLayout,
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

export const SPLIT_WIDTH_STORAGE_KEY = "codeterm.workspaceAppSplitWidth.v2";
export const DOCKED_RIGHT_STACK_STORAGE_KEY = "codeterm.workspaceAppDockedStack.v2";
export const WINDOW_LAYOUT_STORAGE_KEY = "codeterm.workspaceAppWindowLayout.v2";

function currentViewport(): ViewportSize {
  if (typeof window === "undefined") return DEFAULT_VIEWPORT;
  return {
    width: window.innerWidth || DEFAULT_VIEWPORT.width,
    height: window.innerHeight || DEFAULT_VIEWPORT.height,
  };
}

function readPersistedSplitWidth(): number {
  if (typeof localStorage === "undefined") return DEFAULT_SPLIT_WIDTH;
  try {
    const raw = localStorage.getItem(SPLIT_WIDTH_STORAGE_KEY);
    if (!raw) return DEFAULT_SPLIT_WIDTH;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return DEFAULT_SPLIT_WIDTH;
    return clampSplitWidth(parsed, currentViewport().width);
  } catch {
    return DEFAULT_SPLIT_WIDTH;
  }
}

function persistSplitWidth(width: number): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(SPLIT_WIDTH_STORAGE_KEY, String(Math.round(width)));
  } catch {
    // Ignore storage quota or privacy-mode failures.
  }
}

function readPersistedDockedStack(): PersistedDockedStack | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(DOCKED_RIGHT_STACK_STORAGE_KEY);
    if (!raw) return null;
    return parsePersistedDockedStack(JSON.parse(raw));
  } catch {
    return null;
  }
}

function persistDockedStack(next: SurfaceWindowState): void {
  if (typeof localStorage === "undefined") return;
  try {
    if (next.dockedRightOrder.length === 0) {
      localStorage.removeItem(DOCKED_RIGHT_STACK_STORAGE_KEY);
      return;
    }
    const payload = serializePersistedDockedStack(next);
    localStorage.setItem(DOCKED_RIGHT_STACK_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota or privacy-mode failures.
  }
}

function readPersistedWindowLayout(): PersistedWindowLayout | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(WINDOW_LAYOUT_STORAGE_KEY);
    if (!raw) return null;
    return parsePersistedWindowLayout(JSON.parse(raw));
  } catch {
    return null;
  }
}

function persistWindowLayout(next: SurfaceWindowState): void {
  if (typeof localStorage === "undefined") return;
  try {
    const payload = serializePersistedWindowLayout(next);
    if (payload.entries.length === 0) {
      localStorage.removeItem(WINDOW_LAYOUT_STORAGE_KEY);
      return;
    }
    localStorage.setItem(WINDOW_LAYOUT_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota or privacy-mode failures.
  }
}

function hydrateState(viewport = currentViewport(), shellRect?: ShellBounds): {
  hydrated: SurfaceWindowState;
  restoredAppIds: Set<string>;
  restoredTabIds: Set<string>;
} {
  const hydrated = createInitialWindowState(
    readPersistedSplitWidth(),
    readPersistedDockedStack(),
    viewport,
    readPersistedWindowLayout(),
    shellRect,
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
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function commit(
  next: SurfaceWindowState,
  options: {
    persist?: boolean;
    persistSplit?: boolean;
    persistStack?: boolean;
    persistEntries?: boolean;
  } = {},
): void {
  if (next === state) return;
  const shouldPersist = options.persist ?? true;
  const splitChanged = next.splitWidth !== state.splitWidth;
  const stackChanged =
    next.dockedRightOrder !== state.dockedRightOrder ||
    next.dockedRightRatios !== state.dockedRightRatios;
  const entriesChanged = next.entries !== state.entries;
  state = next;
  if (shouldPersist) {
    if (options.persistSplit ?? splitChanged) persistSplitWidth(next.splitWidth);
    if (options.persistStack ?? stackChanged) persistDockedStack(next);
    if (options.persistEntries ?? entriesChanged) persistWindowLayout(next);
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
    persistSplitWidth(state.splitWidth);
    persistDockedStack(state);
    persistWindowLayout(state);
  },
  rehydrateFromStorage(viewport = currentViewport(), shellRect?: ShellBounds): void {
    const next = hydrateState(viewport, shellRect);
    state = next.hydrated;
    restoredAppIds = next.restoredAppIds;
    restoredTabIds = next.restoredTabIds;
    emit();
  },
  setSurfaceMode(
    surface: SurfaceRef,
    workspaceId: string,
    mode: SurfaceWindowMode,
    viewport = currentViewport(),
  ): void {
    commit(setSurfaceWindowMode(state, surface, workspaceId, mode, viewport), { persist: true });
  },
  setMode(
    appId: string,
    workspaceId: string,
    mode: WorkspaceAppWindowMode,
    viewport = currentViewport(),
  ): void {
    commit(setSurfaceWindowMode(state, appSurface(appId), workspaceId, mode, viewport), {
      persist: true,
    });
  },
  dockSurfaceRight(
    surface: SurfaceRef,
    workspaceId: string,
    position?: DockRightPosition,
    viewport = currentViewport(),
  ): void {
    commit(dockSurfaceRight(state, surface, workspaceId, position, viewport), { persist: true });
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
  dockRight(
    appId: string,
    workspaceId: string,
    position?: DockRightPosition,
    viewport = currentViewport(),
  ): void {
    commit(dockSurfaceRight(state, appSurface(appId), workspaceId, position, viewport), {
      persist: true,
    });
  },
  moveDockedSurfaceRight(surface: SurfaceRef, direction: DockMoveDirection): void {
    commit(moveDockedSurfaceRight(state, surface, direction), { persist: true });
  },
  moveDockedRight(appId: string, direction: DockMoveDirection): void {
    commit(moveDockedSurfaceRight(state, appSurface(appId), direction), { persist: true });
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
  setDockedRightRatios(
    ratios: readonly number[],
    stackHeight = currentViewport().height,
    options?: { persist?: boolean },
  ): void {
    commit(setDockedRightRatios(state, ratios, stackHeight), {
      persist: options?.persist ?? true,
    });
  },
  resizeDockedStackDivider(
    dividerIndex: number,
    deltaPx: number,
    stackHeight = currentViewport().height,
  ): void {
    commit(resizeDockedStackDivider(state, dividerIndex, deltaPx, stackHeight), { persist: true });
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
  setSplitWidth(
    width: number,
    viewportWidth = currentViewport().width,
    options?: { persist?: boolean },
  ): void {
    commit(setSplitWidth(state, width, viewportWidth), {
      persist: options?.persist ?? true,
    });
  },
  setDetachedBounds(appId: string, bounds: DetachedAppBounds): void {
    // detachedBounds is read imperatively via getDetachedBounds; skip emit() so OS moves never wake React.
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
  removeSurface(surface: SurfaceRef): void {
    if (surface.kind === "tab") restoredTabIds.delete(surface.id);
    else restoredAppIds.delete(surface.id);
    commit(removeSurfaceWindow(state, surface), { persist: true });
  },
  removeApp(appId: string): void {
    workspaceAppWindowStore.removeSurface(appSurface(appId));
  },
  pruneWorkspaceSurfaces(
    kind: SurfaceKind,
    workspaceId: string,
    activeSurfaceIds: readonly string[],
  ): void {
    commit(pruneClosedSurfaceWindows(state, kind, workspaceId, activeSurfaceIds), {
      persist: true,
    });
  },
  pruneWorkspaceApps(workspaceId: string, activeAppIds: readonly string[]): void {
    workspaceAppWindowStore.pruneWorkspaceSurfaces("app", workspaceId, activeAppIds);
  },
  reset(): void {
    if (typeof localStorage !== "undefined") {
      try {
        localStorage.removeItem(SPLIT_WIDTH_STORAGE_KEY);
        localStorage.removeItem(DOCKED_RIGHT_STACK_STORAGE_KEY);
        localStorage.removeItem(WINDOW_LAYOUT_STORAGE_KEY);
      } catch {
        // Ignore storage errors in tests.
      }
    }
    restoredAppIds = new Set();
    restoredTabIds = new Set();
    state = createInitialWindowState(DEFAULT_SPLIT_WIDTH);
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
  focusedWindowed: boolean;
  dockedIndex: number;
  dockedCount: number;
}

export function useTabItemWindowSummary(
  tabId: string,
  focusedTabId: string | null | undefined,
): TabItemWindowSummary {
  const key = `tab:${tabId}`;
  const focusedKey = focusedTabId ? `tab:${focusedTabId}` : "";
  const readEncoded = (): string => {
    const mode = state.entries[key]?.mode ?? "full";
    const focusedMode = focusedKey ? state.entries[focusedKey]?.mode : undefined;
    const focusedWindowed = focusedMode === "floating" || focusedMode === "docked" ? 1 : 0;
    const dockedIndex = mode === "docked" ? state.dockedRightOrder.indexOf(key) : -1;
    return `${mode}|${focusedWindowed}|${dockedIndex}|${state.dockedRightOrder.length}`;
  };
  const encoded = useSyncExternalStore(workspaceAppWindowStore.subscribe, readEncoded, readEncoded);
  const [mode, focusedFlag, dockedIndexStr, dockedCountStr] = encoded.split("|");
  return {
    mode: mode as SurfaceWindowMode,
    focusedWindowed: focusedFlag === "1",
    dockedIndex: Number(dockedIndexStr),
    dockedCount: Number(dockedCountStr),
  };
}
