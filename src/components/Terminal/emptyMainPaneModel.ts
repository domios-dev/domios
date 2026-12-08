import type { SurfaceWindowMode } from "../Apps/surfaceWindowModel";

/** How many tabs the empty main pane offers. */
export const EMPTY_PANE_TAB_LIMIT = 5;

/** A tab that can fill the empty main pane. It carries its workspace so the source can
 *  later widen beyond the active workspace without changing this shape. */
export interface EmptyPaneCandidate {
  workspaceId: string;
  tabId: string;
}

export interface EmptyMainPaneInput {
  workspaceId: string;
  /** The workspace's tabs, in sidebar order. */
  tabIds: readonly string[];
  activeTabId: string | null | undefined;
  /** The tab's window mode, as the tab layer resolves it (floating, docked, otherwise full). */
  modeOf: (tabId: string) => SurfaceWindowMode;
  /** The workspace view is showing this workspace, with no canvas or full-screen app over it. */
  visible: boolean;
}

export interface EmptyMainPane {
  candidates: EmptyPaneCandidate[];
}

/**
 * Null while the main pane shows a tab. The pane is empty when the workspace has tabs but
 * its active tab is out of the main pane (docked beside it or floating), or there is no
 * active tab. The candidates are the tabs that still live in the main pane.
 */
export function resolveEmptyMainPane(input: EmptyMainPaneInput): EmptyMainPane | null {
  if (!input.visible || input.tabIds.length === 0) return null;
  const active = input.activeTabId && input.tabIds.includes(input.activeTabId) ? input.activeTabId : null;
  if (active && input.modeOf(active) === "full") return null;
  const candidates = input.tabIds
    .filter((tabId) => input.modeOf(tabId) === "full")
    .slice(0, EMPTY_PANE_TAB_LIMIT)
    .map((tabId) => ({ workspaceId: input.workspaceId, tabId }));
  return { candidates };
}
