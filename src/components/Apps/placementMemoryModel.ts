import { createEmptyDockZones, findSurfaceZone, solveDockLayout, type DockZonesMap } from "./dockZoneModel";
import {
  emptyPlacementMemory,
  MAX_PLACEMENTS_PER_WORKSPACE,
  type LastPlacement,
  type PlacementMemory,
} from "./placementMemoryData";
import { isSplitLeafHidden, MAIN_LEAF, splitKeys, type SplitNode } from "./splitTreeModel";
import { placeSurfaceBeside } from "./splitWindowModel";
import type { ShellBounds, ViewportSize } from "./surfaceWindowGeometry";
import {
  dockSurface,
  setSurfaceWindowMode,
  stickFloatingSurface,
  surfaceKey,
  unsnapDockedSurfaceToFloating,
  type SurfaceRef,
  type SurfaceWindowEntry,
  type SurfaceWindowState,
} from "./surfaceWindowModel";

const slotKey = (workspaceId: string): string => workspaceId.trim() || "__default__";

export function appIdentity(app: { app_id: string; slug?: string | null }): string {
  return app.slug ? `slug:${app.slug}` : app.app_id;
}

const memoryOf = (state: SurfaceWindowState): PlacementMemory => state.memory ?? emptyPlacementMemory();

const identityOf = (memory: PlacementMemory, key: string): string => memory.identities[key] ?? key;

function zonesOf(state: SurfaceWindowState, workspaceId: string): DockZonesMap | undefined {
  const wsKey = slotKey(workspaceId);
  return wsKey === slotKey(state.activeWorkspaceId) ? state.zones : state.zonesByWorkspace[wsKey];
}

export function rememberIdentity(state: SurfaceWindowState, key: string, identity: string): SurfaceWindowState {
  const memory = memoryOf(state);
  if (!state.entries[key] || identity === key || memory.identities[key] === identity) return state;
  return { ...state, memory: { ...memory, identities: { ...memory.identities, [key]: identity } } };
}

function splitPlacement(tree: SplitNode, key: string, memory: PlacementMemory): LastPlacement | null {
  if (tree.type === "leaf") return null;
  const index = tree.children.findIndex((child) => splitKeys(child).includes(key));
  if (index < 0) return null;
  const child = tree.children[index];
  if (child.type !== "leaf") return splitPlacement(child, key, memory);
  const sibling = index > 0 ? index - 1 : 1;
  const row = tree.dir === "row";
  const pair = tree.ratios[index] + tree.ratios[sibling];
  return {
    kind: "split",
    anchors: splitKeys(tree.children[sibling]).map((k) => identityOf(memory, k)),
    edge: index > 0 ? (row ? "right" : "bottom") : row ? "left" : "top",
    share: pair > 0 ? tree.ratios[index] / pair : 0.5,
  };
}

function capturePlacement(state: SurfaceWindowState, key: string, entry: SurfaceWindowEntry): LastPlacement | null {
  if (entry.mode === "floating") {
    const { x, y, width, height } = entry.floating;
    return { kind: "floating", rect: { x, y, width, height }, edgeAnchor: entry.edgeAnchor };
  }
  const zones = entry.mode === "docked" ? zonesOf(state, entry.workspaceId) : undefined;
  if (!zones) return null;
  const zone = findSurfaceZone(zones, key);
  if (zone) return { kind: "dock", zone, index: zones[zone].order.indexOf(key) };
  return splitPlacement(zones.split, key, memoryOf(state));
}

function withRecord(
  memory: PlacementMemory,
  workspaceId: string,
  identity: string,
  record: LastPlacement | null,
): PlacementMemory {
  const wsKey = slotKey(workspaceId);
  const { [identity]: previous, ...rest } = memory.records[wsKey] ?? {};
  if (!record && !previous) return memory;
  const entries = Object.entries(record ? { ...rest, [identity]: record } : rest);
  const records = { ...memory.records };
  if (entries.length === 0) delete records[wsKey];
  else records[wsKey] = Object.fromEntries(entries.slice(-MAX_PLACEMENTS_PER_WORKSPACE));
  return { ...memory, records };
}

/** Leaves a placement record for every surface that has an entry in `before` but not in `after`. */
export function rememberRemoved(before: SurfaceWindowState, after: SurfaceWindowState): SurfaceWindowState {
  const removed = Object.entries(before.entries).filter(([key]) => !after.entries[key]);
  if (removed.length === 0) return after;
  let memory = memoryOf(after);
  for (const [key, entry] of removed) {
    const record = capturePlacement(before, key, entry);
    memory = withRecord(memory, entry.workspaceId, identityOf(memoryOf(before), key), record);
    const { [key]: _gone, ...identities } = memory.identities;
    memory = { ...memory, identities };
  }
  return { ...after, memory };
}

export function hasLastPlacement(state: SurfaceWindowState, workspaceId: string, identity: string): boolean {
  return Boolean(memoryOf(state).records[slotKey(workspaceId)]?.[identity]);
}

export interface RestoreGeometry {
  shell: ShellBounds;
  sidebarWidth: number;
  viewport: ViewportSize;
  liveKeys: ReadonlySet<string>;
}

/** The reopened surface gets a slot and no pane that was on screen loses its own. */
function fits(before: SurfaceWindowState, after: SurfaceWindowState, key: string, geometry: RestoreGeometry): boolean {
  const { liveKeys, ...rest } = geometry;
  const was = solveDockLayout({ ...rest, zones: before.zones, liveKeys }).slotsByKey;
  const now = solveDockLayout({ ...rest, zones: after.zones, liveKeys: new Set([...liveKeys, key]) }).slotsByKey;
  return now.has(key) && [...was.keys()].every((other) => now.has(other));
}

function applyPlacement(
  state: SurfaceWindowState,
  surface: SurfaceRef,
  workspaceId: string,
  record: LastPlacement,
  geometry: RestoreGeometry,
): SurfaceWindowState | null {
  const { viewport, shell } = geometry;
  if (record.kind === "floating") {
    return record.edgeAnchor
      ? stickFloatingSurface(state, surface, workspaceId, record.rect, record.edgeAnchor, viewport, shell)
      : unsnapDockedSurfaceToFloating(state, surface, workspaceId, record.rect, viewport);
  }
  let next: SurfaceWindowState;
  if (record.kind === "dock") {
    next = dockSurface(state, surface, workspaceId, record.zone, { index: record.index, viewport });
  } else {
    const memory = memoryOf(state);
    const anchors = splitKeys(state.zones.split).filter((k) => record.anchors.includes(identityOf(memory, k)));
    next = placeSurfaceBeside(
      state,
      surface,
      workspaceId,
      anchors.length > 0 ? anchors : [MAIN_LEAF],
      record.edge,
      record.share,
      viewport,
    );
  }
  const key = surfaceKey(surface);
  return next !== state && fits(state, next, key, geometry) ? next : null;
}

/**
 * Puts a reopened surface back where it was, or opens it as main when that no longer fits.
 * Null when there is nothing to do: it already has a window, or nothing was remembered.
 */
export function restoreLastPlacement(
  state: SurfaceWindowState,
  surface: SurfaceRef,
  workspaceId: string,
  identity: string,
  geometry: RestoreGeometry,
): { state: SurfaceWindowState; placed: LastPlacement["kind"] | "main" } | null {
  const key = surfaceKey(surface);
  if (state.entries[key] || slotKey(workspaceId) !== slotKey(state.activeWorkspaceId)) return null;
  const record = memoryOf(state).records[slotKey(workspaceId)]?.[identity];
  if (!record) return null;
  const consumed = { ...state, memory: withRecord(memoryOf(state), workspaceId, identity, null) };
  const named = { ...consumed, memory: { ...consumed.memory, identities: { ...consumed.memory.identities, [key]: identity } } };
  const placed = applyPlacement(named, surface, workspaceId, record, geometry);
  if (placed) return { state: placed, placed: record.kind };
  return { state: setSurfaceWindowMode(named, surface, workspaceId, "full", geometry.viewport), placed: "main" };
}

/** Back to the default placement: every in-app pane becomes main content. Popped-out windows stay. */
export function resetWorkspaceLayout(
  state: SurfaceWindowState,
  workspaceId: string,
): { state: SurfaceWindowState; identities: string[] } {
  const wsKey = slotKey(workspaceId);
  const zones = createEmptyDockZones();
  const memory = memoryOf(state);
  const identities: string[] = [];
  const entries = { ...state.entries };
  for (const [key, entry] of Object.entries(entries)) {
    if (slotKey(entry.workspaceId) !== wsKey || (entry.mode !== "docked" && entry.mode !== "floating")) continue;
    entries[key] = { ...entry, mode: "full", dockZone: undefined, edgeAnchor: null };
    identities.push(identityOf(memory, key));
  }
  const { [wsKey]: _records, ...records } = memory.records;
  return {
    state: {
      ...state,
      entries,
      zones: wsKey === slotKey(state.activeWorkspaceId) ? zones : state.zones,
      zonesByWorkspace: { ...state.zonesByWorkspace, [wsKey]: zones },
      memory: { ...memory, records },
    },
    identities,
  };
}

export type PaneHiddenState = "hidden" | "no-room";

/** Why a docked surface has no pane on screen: the user hid it, or the window has no room. */
export function paneHiddenState(
  state: SurfaceWindowState,
  key: string,
  noRoomKeys: ReadonlySet<string>,
): PaneHiddenState | null {
  const entry = state.entries[key];
  if (entry?.mode !== "docked") return null;
  const zones = zonesOf(state, entry.workspaceId);
  if (!zones) return null;
  const zone = findSurfaceZone(zones, key);
  if (zone ? zones[zone].hidden.includes(key) : isSplitLeafHidden(zones.split, key)) return "hidden";
  return noRoomKeys.has(key) ? "no-room" : null;
}
