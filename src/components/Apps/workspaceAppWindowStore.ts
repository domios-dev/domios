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
  pruneClosedAppWindows,
  removeAppWindow,
  resizeDockedStackDivider,
  setAppWindowMode,
  setDetachedWindowBounds,
  setDockedRightRatios,
  setSplitWidth,
  undockAppToTab,
  updateFloatingRect,
  type DetachedAppBounds,
  type DockMoveDirection,
  type DockRightPosition,
  type FloatingAppRect,
  type PersistedDockedStack,
  type ViewportSize,
  type WorkspaceAppWindowMode,
  type WorkspaceAppWindowState,
} from "./workspaceAppWindowModel";

export const SPLIT_WIDTH_STORAGE_KEY = "codeterm.workspaceAppSplitWidth.v1";
export const DOCKED_RIGHT_STACK_STORAGE_KEY = "codeterm.workspaceAppDockedStack.v1";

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

let state: WorkspaceAppWindowState = createInitialWindowState(
  readPersistedSplitWidth(),
  readPersistedDockedStack(),
  currentViewport(),
);
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function commit(next: WorkspaceAppWindowState): void {
  if (next === state) return;
  const splitChanged = next.splitWidth !== state.splitWidth;
  const stackChanged =
    next.dockedRightOrder !== state.dockedRightOrder ||
    next.dockedRightRatios !== state.dockedRightRatios;
  state = next;
  if (splitChanged) persistSplitWidth(next.splitWidth);
  if (stackChanged) persistDockedStack(next);
  emit();
}

export const workspaceAppWindowStore = {
  get(): WorkspaceAppWindowState {
    return state;
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  setMode(
    appId: string,
    workspaceId: string,
    mode: WorkspaceAppWindowMode,
    viewport = currentViewport(),
  ): void {
    commit(setAppWindowMode(state, appId, workspaceId, mode, viewport));
  },
  dockRight(
    appId: string,
    workspaceId: string,
    position?: DockRightPosition,
    viewport = currentViewport(),
  ): void {
    commit(dockAppRight(state, appId, workspaceId, position, viewport));
  },
  moveDockedRight(appId: string, direction: DockMoveDirection): void {
    commit(moveDockedAppRight(state, appId, direction));
  },
  undockToTab(
    appId: string,
    workspaceId?: string,
    viewport = currentViewport(),
  ): void {
    commit(undockAppToTab(state, appId, workspaceId, viewport));
  },
  detachToOsWindow(
    appId: string,
    workspaceId?: string,
    viewport = currentViewport(),
  ): void {
    commit(detachAppToOsWindow(state, appId, workspaceId, viewport));
  },
  setDockedRightRatios(ratios: readonly number[], stackHeight = currentViewport().height): void {
    commit(setDockedRightRatios(state, ratios, stackHeight));
  },
  resizeDockedStackDivider(
    dividerIndex: number,
    deltaPx: number,
    stackHeight = currentViewport().height,
  ): void {
    commit(resizeDockedStackDivider(state, dividerIndex, deltaPx, stackHeight));
  },
  updateFloatingRect(
    appId: string,
    rect: FloatingAppRect,
    viewport = currentViewport(),
  ): void {
    commit(updateFloatingRect(state, appId, rect, viewport));
  },
  bringToFront(appId: string): void {
    commit(bringFloatingToFront(state, appId));
  },
  setSplitWidth(width: number, viewportWidth = currentViewport().width): void {
    commit(setSplitWidth(state, width, viewportWidth));
  },
  setDetachedBounds(appId: string, bounds: DetachedAppBounds): void {
    commit(setDetachedWindowBounds(state, appId, bounds));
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
  clampToViewport(viewport = currentViewport()): void {
    commit(clampAllWindowGeometry(state, viewport));
  },
  removeApp(appId: string): void {
    commit(removeAppWindow(state, appId));
  },
  pruneWorkspaceApps(workspaceId: string, activeAppIds: readonly string[]): void {
    commit(pruneClosedAppWindows(state, workspaceId, activeAppIds));
  },
  reset(): void {
    if (typeof localStorage !== "undefined") {
      try {
        localStorage.removeItem(SPLIT_WIDTH_STORAGE_KEY);
        localStorage.removeItem(DOCKED_RIGHT_STACK_STORAGE_KEY);
      } catch {
        // Ignore storage errors in tests.
      }
    }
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
