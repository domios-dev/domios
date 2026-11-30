import { useSyncExternalStore } from "react";
import {
  bringFloatingToFront,
  clampAllWindowGeometry,
  clampSplitWidth,
  createInitialWindowState,
  DEFAULT_SPLIT_WIDTH,
  DEFAULT_VIEWPORT,
  detachAppToOsWindow,
  dockAppRight,
  MAX_DOCKED_RIGHT_APPS,
  moveDockedAppRight,
  parsePersistedWindowLayout,
  pruneClosedAppWindows,
  removeAppWindow,
  resizeDockedStackDivider,
  serializePersistedWindowLayout,
  setAppWindowMode,
  setDetachedWindowBounds,
  setDockedRightRatios,
  setSplitWidth,
  stickFloatingApp,
  undockAppToTab,
  unsnapDockedAppToFloating,
  updateFloatingRect,
  type DetachedAppBounds,
  type DockMoveDirection,
  type DockRightPosition,
  type FloatingAppRect,
  type PersistedDockedStack,
  type PersistedWindowLayout,
  type ShellBounds,
  type StickyEdgeAnchor,
  type ViewportSize,
  type WorkspaceAppWindowMode,
  type WorkspaceAppWindowState,
} from "./workspaceAppWindowModel";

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
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const obj = parsed as Record<string, unknown>;
    if (!Array.isArray(obj.order)) return null;
    const order: Array<{ appId: string; workspaceId: string }> = [];
    for (const item of obj.order) {
      if (!item || typeof item !== "object") continue;
      const candidate = item as Record<string, unknown>;
      if (typeof candidate.appId !== "string" || !candidate.appId) continue;
      order.push({
        appId: candidate.appId,
        workspaceId: typeof candidate.workspaceId === "string" ? candidate.workspaceId : "",
      });
      if (order.length >= MAX_DOCKED_RIGHT_APPS) break;
    }
    const ratios = Array.isArray(obj.ratios)
      ? obj.ratios.filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0)
      : undefined;
    return { order, ratios };
  } catch {
    return null;
  }
}

function persistDockedStack(next: WorkspaceAppWindowState): void {
  if (typeof localStorage === "undefined") return;
  try {
    if (next.dockedRightOrder.length === 0) {
      localStorage.removeItem(DOCKED_RIGHT_STACK_STORAGE_KEY);
      return;
    }
    const payload: PersistedDockedStack = {
      order: next.dockedRightOrder.map((appId) => ({
        appId,
        workspaceId: next.entries[appId]?.workspaceId ?? "",
      })),
      ratios: next.dockedRightRatios.map((value) => Number(value.toFixed(4))),
    };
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

function persistWindowLayout(next: WorkspaceAppWindowState): void {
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
  hydrated: WorkspaceAppWindowState;
  restoredIds: Set<string>;
} {
  const hydrated = createInitialWindowState(
    readPersistedSplitWidth(),
    readPersistedDockedStack(),
    viewport,
    readPersistedWindowLayout(),
    shellRect,
  );
  return {
    hydrated,
    restoredIds: new Set(Object.keys(hydrated.entries)),
  };
}

const initial = hydrateState();
let state: WorkspaceAppWindowState = initial.hydrated;
let restoredAppIds: Set<string> = initial.restoredIds;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function commit(
  next: WorkspaceAppWindowState,
  options: { persist?: boolean; persistSplit?: boolean; persistStack?: boolean; persistEntries?: boolean } = {},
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
  getRestoredAppIds(): ReadonlySet<string> {
    return restoredAppIds;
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
    restoredAppIds = next.restoredIds;
    emit();
  },
  setMode(
    appId: string,
    workspaceId: string,
    mode: WorkspaceAppWindowMode,
    viewport = currentViewport(),
  ): void {
    commit(setAppWindowMode(state, appId, workspaceId, mode, viewport), { persist: true });
  },
  openFloatingWithDefaultRect(
    appId: string,
    workspaceId: string,
    defaultRect: FloatingAppRect,
    viewport = currentViewport(),
    shellRect?: ShellBounds,
  ): WorkspaceAppWindowMode {
    const existing = state.entries[appId];
    if (existing) {
      if (existing.mode === "floating") {
        commit(bringFloatingToFront(state, appId), { persist: false });
      }
      return existing.mode;
    }
    const floatingState = setAppWindowMode(state, appId, workspaceId, "floating", viewport);
    const placed = updateFloatingRect(floatingState, appId, defaultRect, viewport, {
      edgeAnchor: null,
      ...(shellRect ? { shellRect } : {}),
    });
    commit(placed, { persist: true });
    return "floating";
  },
  dockRight(
    appId: string,
    workspaceId: string,
    position?: DockRightPosition,
    viewport = currentViewport(),
  ): void {
    commit(dockAppRight(state, appId, workspaceId, position, viewport), { persist: true });
  },
  moveDockedRight(appId: string, direction: DockMoveDirection): void {
    commit(moveDockedAppRight(state, appId, direction), { persist: true });
  },
  undockToTab(
    appId: string,
    workspaceId?: string,
    viewport = currentViewport(),
  ): void {
    commit(undockAppToTab(state, appId, workspaceId, viewport), { persist: true });
  },
  detachToOsWindow(
    appId: string,
    workspaceId?: string,
    viewport = currentViewport(),
  ): void {
    commit(detachAppToOsWindow(state, appId, workspaceId, viewport), { persist: true });
  },
  stickFloating(
    appId: string,
    workspaceId: string,
    rect: FloatingAppRect,
    anchor: StickyEdgeAnchor,
    viewport = currentViewport(),
    shellRect?: ShellBounds,
  ): void {
    commit(stickFloatingApp(state, appId, workspaceId, rect, anchor, viewport, shellRect), {
      persist: true,
    });
  },
  unsnapDockedToFloating(
    appId: string,
    workspaceId: string,
    rect: FloatingAppRect,
    viewport = currentViewport(),
    options?: { persist?: boolean },
  ): void {
    commit(unsnapDockedAppToFloating(state, appId, workspaceId, rect, viewport), {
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
    const modelOpts =
      options && ("edgeAnchor" in options || options.shellRect)
        ? {
            ...("edgeAnchor" in options ? { edgeAnchor: options.edgeAnchor } : {}),
            ...(options.shellRect ? { shellRect: options.shellRect } : {}),
          }
        : undefined;
    commit(updateFloatingRect(state, appId, rect, viewport, modelOpts), {
      persist: options?.persist ?? false,
    });
  },
  bringToFront(appId: string): void {
    commit(bringFloatingToFront(state, appId), { persist: false });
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
    commit(setDetachedWindowBounds(state, appId, bounds), { persist: false });
  },
  getDetachedBounds(appId: string): DetachedAppBounds | undefined {
    return state.detachedBounds[appId];
  },
  isDetached(appId: string): boolean {
    return state.entries[appId]?.mode === "detached";
  },
  getDetachedAppIds(): string[] {
    return Object.values(state.entries)
      .filter((entry) => entry.mode === "detached")
      .map((entry) => entry.appId);
  },
  clampToViewport(viewport = currentViewport(), shellRect?: ShellBounds): void {
    commit(clampAllWindowGeometry(state, viewport, shellRect), { persist: false });
  },
  removeApp(appId: string): void {
    restoredAppIds.delete(appId);
    commit(removeAppWindow(state, appId), { persist: true });
  },
  pruneWorkspaceApps(workspaceId: string, activeAppIds: readonly string[]): void {
    commit(pruneClosedAppWindows(state, workspaceId, activeAppIds), { persist: true });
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
    state = createInitialWindowState(DEFAULT_SPLIT_WIDTH);
    emit();
  },
};

export function useWorkspaceAppWindowState(): WorkspaceAppWindowState {
  return useSyncExternalStore(
    workspaceAppWindowStore.subscribe,
    workspaceAppWindowStore.get,
    workspaceAppWindowStore.get,
  );
}

export function useWorkspaceAppWindowMode(appId: string): WorkspaceAppWindowMode {
  const snapshot = useWorkspaceAppWindowState();
  return snapshot.entries[appId]?.mode ?? "full";
}
