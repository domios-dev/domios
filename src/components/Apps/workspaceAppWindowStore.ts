import { useSyncExternalStore } from "react";
import {
  bringFloatingToFront,
  clampAllWindowGeometry,
  clampSplitWidth,
  createInitialWindowState,
  DEFAULT_SPLIT_WIDTH,
  DEFAULT_VIEWPORT,
  pruneClosedAppWindows,
  removeAppWindow,
  setAppWindowMode,
  setDetachedWindowBounds,
  setSplitWidth,
  updateFloatingRect,
  type DetachedAppBounds,
  type FloatingAppRect,
  type ViewportSize,
  type WorkspaceAppWindowMode,
  type WorkspaceAppWindowState,
} from "./workspaceAppWindowModel";

export const SPLIT_WIDTH_STORAGE_KEY = "codeterm.workspaceAppSplitWidth.v1";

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

let state: WorkspaceAppWindowState = createInitialWindowState(readPersistedSplitWidth());
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function commit(next: WorkspaceAppWindowState): void {
  if (next === state) return;
  const splitChanged = next.splitWidth !== state.splitWidth;
  state = next;
  if (splitChanged) persistSplitWidth(next.splitWidth);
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
