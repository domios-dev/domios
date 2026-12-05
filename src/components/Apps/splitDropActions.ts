import { workspaceAppsSelectionStore } from "../../lib/workspaceApps";
import { surfaceDragOverlayStore, tabSurfaceFocusStore } from "./surfaceHostContext";
import { solveDockLayout } from "./dockZoneModel";
import { splitBlockLabel, splitBlockReason } from "./splitDropModel";
import { insertSplitLeaf, MAIN_LEAF, type SplitDropRegion, type SplitEdge } from "./splitTreeModel";
import { publishNotice } from "../../lib/notices";
import { surfaceKey, type SurfaceRef } from "./surfaceWindowModel";
import { workspaceAppWindowStore } from "./workspaceAppWindowStore";

type MainTabActivator = (workspaceId: string, tabId: string) => void;

let activateMainTab: MainTabActivator | null = null;

export function registerMainTabActivator(activator: MainTabActivator): () => void {
  activateMainTab = activator;
  return () => {
    if (activateMainTab === activator) activateMainTab = null;
  };
}

/** Sidebar and pane drags split by default and Shift floats; floating windows need Shift to split. */
export function dragSplits(startsFloating: boolean, shiftKey: boolean): boolean {
  return startsFloating ? shiftKey : !shiftKey;
}

/** Applies a split drop. A centre drop on the main pane opens the surface as main content. */
export function commitSplitDrop(
  surface: SurfaceRef,
  workspaceId: string,
  drop: { targetKey: string; region: SplitDropRegion },
): void {
  const isApp = surface.kind === "app";
  const peerId = isApp ? workspaceAppsSelectionStore.getAppPeer(surface.id) : null;
  if (drop.region === "center" && drop.targetKey === MAIN_LEAF) {
    workspaceAppWindowStore.setSurfaceMode(surface, workspaceId, "full");
    if (isApp) workspaceAppsSelectionStore.openApp(workspaceId, surface.id, peerId);
    else activateMainTab?.(workspaceId, surface.id);
    return;
  }
  if (drop.region === "center") {
    workspaceAppWindowStore.replaceSplitPane(surface, workspaceId, drop.targetKey);
  } else {
    workspaceAppWindowStore.splitSurface(surface, workspaceId, drop.region, drop.targetKey);
  }
  if (isApp) workspaceAppsSelectionStore.closeApp(surface.id, peerId ?? undefined);
  else tabSurfaceFocusStore.requestFocus(surface.id);
}

/** Cheap enough for menus built on every render: only the pane cap, no geometry. */
export function splitCapBlock(surface: SurfaceRef): string | null {
  const tree = workspaceAppWindowStore.get().zones.split;
  return insertSplitLeaf(tree, MAIN_LEAF, surfaceKey(surface), "right") === tree
    ? splitBlockLabel("max-panes")
    : null;
}

/** Menu action for surfaces whose menu only knows the cap: room is checked on click. */
export function splitBesideMainIfRoom(surface: SurfaceRef, workspaceId: string, edge: SplitEdge): void {
  const reason = splitMenuBlock(surface, edge);
  if (reason) publishNotice({ kind: "toast", severity: "Info", id: "split-blocked", title: reason });
  else splitBesideMain(surface, workspaceId, edge);
}

export interface SplitMenuState {
  right: string | null;
  bottom: string | null;
}

export function splitMenuState(surface: SurfaceRef): SplitMenuState | undefined {
  const right = splitMenuBlock(surface, "right");
  const bottom = splitMenuBlock(surface, "bottom");
  return right === undefined || bottom === undefined ? undefined : { right, bottom };
}

export function splitBesideMain(surface: SurfaceRef, workspaceId: string, edge: SplitEdge): void {
  commitSplitDrop(surface, workspaceId, { targetKey: MAIN_LEAF, region: edge });
}

/**
 * State of the "Split right / Split down" menu items: undefined when there is no main area to
 * split, a reason when disabled, null when available.
 */
export function splitMenuBlock(surface: SurfaceRef, edge: SplitEdge): string | null | undefined {
  const key = surfaceKey(surface);
  const dock = surfaceDragOverlayStore.getDockContext(key);
  if (!dock.splitEnabled) return undefined;
  const { centerRect } = solveDockLayout({ shell: surfaceDragOverlayStore.getShellBounds(), ...dock });
  const reason = splitBlockReason(
    dock.zones.split,
    centerRect,
    MAIN_LEAF,
    key,
    edge,
    new Set([...dock.liveKeys, MAIN_LEAF]),
  );
  return reason ? splitBlockLabel(reason) : null;
}
