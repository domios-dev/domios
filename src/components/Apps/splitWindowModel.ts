import { DOCK_ZONES, findSurfaceZone, type DockZonesMap } from "./dockZoneModel";
import {
  hasSplitKey,
  insertSplitBeside,
  insertSplitLeaf,
  MAIN_LEAF,
  prioritizeSplitLeaf,
  replaceSplitLeaf,
  resizeSplit,
  setSplitLeafHidden,
  type SplitEdge,
  type SplitNode,
} from "./splitTreeModel";
import {
  setSurfaceHiddenInDock,
  setSurfaceWindowMode,
  surfaceKey,
  type SurfaceRef,
  type SurfaceWindowState,
} from "./surfaceWindowModel";
import type { ViewportSize } from "./surfaceWindowGeometry";

const DEFAULT_WORKSPACE_KEY = "__default__";

function slotKey(workspaceId: string): string {
  return workspaceId.trim() || DEFAULT_WORKSPACE_KEY;
}

function withZones(state: SurfaceWindowState, zones: DockZonesMap): SurfaceWindowState {
  return {
    ...state,
    zones,
    zonesByWorkspace: { ...state.zonesByWorkspace, [slotKey(state.activeWorkspaceId)]: zones },
  };
}

function withSplit(state: SurfaceWindowState, split: SplitNode): SurfaceWindowState {
  return split === state.zones.split ? state : withZones(state, { ...state.zones, split });
}

/** Takes `surface` out of wherever it is and gives it a pane in the tree produced by `edit`. */
function moveIntoSplit(
  state: SurfaceWindowState,
  surface: SurfaceRef,
  workspaceId: string,
  viewport: ViewportSize,
  edit: (tree: SplitNode, key: string) => SplitNode,
): SurfaceWindowState {
  const key = surfaceKey(surface);
  // A pane moving within the tree keeps the tree so the edit sees where it came from.
  const base = hasSplitKey(state.zones.split, key)
    ? state
    : setSurfaceWindowMode(state, surface, workspaceId, "full", viewport);
  const tree = edit(base.zones.split, key);
  if (tree === base.zones.split) return state;
  const entry = base.entries[key] ?? setSurfaceWindowMode(base, surface, workspaceId, "full", viewport).entries[key];
  const next = withSplit(base, tree);
  return {
    ...next,
    entries: {
      ...next.entries,
      [key]: { ...entry, workspaceId: workspaceId || entry.workspaceId, mode: "docked", dockZone: undefined, edgeAnchor: null },
    },
  };
}

export function placeSurfaceInSplit(
  state: SurfaceWindowState,
  surface: SurfaceRef,
  workspaceId: string,
  targetKey: string,
  edge: SplitEdge,
  viewport: ViewportSize,
): SurfaceWindowState {
  return moveIntoSplit(state, surface, workspaceId, viewport, (tree, key) =>
    insertSplitLeaf(tree, targetKey, key, edge),
  );
}

export function placeSurfaceBeside(
  state: SurfaceWindowState,
  surface: SurfaceRef,
  workspaceId: string,
  anchorKeys: readonly string[],
  edge: SplitEdge,
  share: number,
  viewport: ViewportSize,
): SurfaceWindowState {
  return moveIntoSplit(state, surface, workspaceId, viewport, (tree, key) =>
    insertSplitBeside(tree, anchorKeys, key, edge, share),
  );
}

/** Centre drop on a pinned pane: the displaced surface keeps running outside the layout. */
export function replaceSplitSurface(
  state: SurfaceWindowState,
  surface: SurfaceRef,
  workspaceId: string,
  targetKey: string,
  viewport: ViewportSize,
): SurfaceWindowState {
  if (targetKey === MAIN_LEAF || targetKey === surfaceKey(surface)) return state;
  const next = moveIntoSplit(state, surface, workspaceId, viewport, (tree, key) =>
    replaceSplitLeaf(tree, targetKey, key),
  );
  const displaced = next.entries[targetKey];
  if (next === state || !displaced) return next;
  return {
    ...next,
    entries: { ...next.entries, [targetKey]: { ...displaced, mode: "full", dockZone: undefined } },
  };
}

export function resizeSplitDivider(
  state: SurfaceWindowState,
  beforeKey: string,
  afterKey: string,
  deltaPx: number,
  usableSpan: number,
): SurfaceWindowState {
  return withSplit(state, resizeSplit(state.zones.split, beforeKey, afterKey, deltaPx, usableSpan));
}

/** Un-hides a docked surface and makes something else give way if there is no room for both. */
function reveal(state: SurfaceWindowState, surface: SurfaceRef, now?: number): SurfaceWindowState {
  const key = surfaceKey(surface);
  if (hasSplitKey(state.zones.split, key)) {
    return withSplit(state, prioritizeSplitLeaf(setSplitLeafHidden(state.zones.split, key, false), key));
  }
  const shown = setSurfaceHiddenInDock(state, surface, false, now);
  const zone = findSurfaceZone(shown.zones, key);
  if (!zone) return shown;
  const others = DOCK_ZONES.filter((z) => z !== zone && shown.zones[z].order.length > 0);
  if (others.length === 0) return shown;
  const oldest = Math.min(...others.map((z) => shown.zones[z].openedAt));
  if (shown.zones[zone].openedAt < oldest) return shown;
  return withZones(shown, { ...shown.zones, [zone]: { ...shown.zones[zone], openedAt: oldest - 1 } });
}

export function revealDockedSurface(
  state: SurfaceWindowState,
  surface: SurfaceRef,
  now?: number,
): SurfaceWindowState {
  const entry = state.entries[surfaceKey(surface)];
  if (entry?.mode !== "docked") return state;
  const next = reveal(state, surface, now);
  // The owning workspace's saved zones load only after the host switches to it.
  const wsKey = slotKey(entry.workspaceId);
  const saved = next.zonesByWorkspace[wsKey];
  if (!saved || wsKey === slotKey(next.activeWorkspaceId)) return next;
  const view = { ...next, activeWorkspaceId: entry.workspaceId, zones: saved };
  const revealed = reveal(view, surface, now);
  if (revealed === view) return next;
  return { ...next, zonesByWorkspace: { ...next.zonesByWorkspace, [wsKey]: revealed.zones } };
}
