import { tabSurfaceFocusStore } from "../Apps/surfaceHostContext";
import {
  type DockMoveDirection,
  type DockRightPosition,
  tabSurface,
} from "../Apps/surfaceWindowModel";
import { surfaceWindowStore } from "../Apps/workspaceAppWindowStore";
import { resolveTabSidebarClick } from "./tabWindowModel";

export function floatWorkspaceTab(tabId: string, workspaceId: string): void {
  surfaceWindowStore.setSurfaceMode(tabSurface(tabId), workspaceId, "floating");
  tabSurfaceFocusStore.requestFocus(tabId);
}

export function dockWorkspaceTabRight(
  tabId: string,
  workspaceId: string,
  position?: DockRightPosition,
): void {
  surfaceWindowStore.dockSurface(tabSurface(tabId), workspaceId, "right", { position });
  tabSurfaceFocusStore.requestFocus(tabId);
}

export function returnWorkspaceTabToFull(
  tabId: string,
  workspaceId?: string,
  onActivateFull?: (workspaceId: string, tabId: string) => void,
): void {
  const surface = tabSurface(tabId);
  const wsId = workspaceId || surfaceWindowStore.getSurfaceEntry(surface)?.workspaceId || "";
  surfaceWindowStore.undockSurfaceToFull(surface, wsId);
  if (wsId && onActivateFull) {
    onActivateFull(wsId, tabId);
  }
}

/** Tabs docked beside the full tab in this workspace, in store order. */
export function dockedWorkspaceTabIds(workspaceId: string): string[] {
  return Object.values(surfaceWindowStore.get().entries)
    .filter(entry => entry.workspaceId === workspaceId && entry.mode === "docked" && entry.surfaceKind === "tab")
    .map(entry => entry.surfaceId);
}

export function moveDockedWorkspaceTab(tabId: string, direction: DockMoveDirection): void {
  surfaceWindowStore.moveDockedSurfaceInZone(tabSurface(tabId), direction);
}

export function activateSidebarTab(
  workspaceId: string,
  tabId: string,
  deps: {
    cancelPendingSwitch?: () => void;
    setActiveTab: (workspaceId: string, tabId: string) => void;
    setFocusedTab: (tabId: string) => void;
    onNavigateToTab?: () => void;
  },
): void {
  const mode = surfaceWindowStore.getSurfaceEntry(tabSurface(tabId))?.mode;
  if (resolveTabSidebarClick(mode) === "focus-windowed") {
    deps.cancelPendingSwitch?.();
    deps.setFocusedTab(tabId);
    if (mode === "docked") {
      surfaceWindowStore.revealDockedSurface(tabSurface(tabId));
      deps.onNavigateToTab?.();
    }
    tabSurfaceFocusStore.requestFocus(tabId);
    return;
  }
  deps.cancelPendingSwitch?.();
  deps.setActiveTab(workspaceId, tabId);
  deps.onNavigateToTab?.();
}
