import { DOCK_ZONES, type DockZonesMap } from "./dockZoneModel";
import { splitKeys, MAIN_LEAF } from "./splitTreeModel";
import {
  parseSurfaceKey,
  pruneKeysFromZonesMap,
  workspaceSlotKey,
  type SurfaceRef,
  type SurfaceWindowEntry,
  type SurfaceWindowState,
} from "./surfaceWindowModel";

/** Ids of surfaces with a live instance; null while that kind's feed is not known yet. */
export interface OpenSurfaces {
  apps: ReadonlySet<string> | null;
  tabs: ReadonlySet<string> | null;
}

export const OPEN_SURFACES_UNKNOWN: OpenSurfaces = { apps: null, tabs: null };

export function isSurfaceOpen(open: OpenSurfaces, surface: SurfaceRef): boolean {
  const ids = surface.kind === "tab" ? open.tabs : open.apps;
  return ids === null || ids.has(surface.id);
}

/** A zone key takes a slot only while its surface is docked and open. */
export function isLiveDockKey(state: SurfaceWindowState, open: OpenSurfaces, key: string): boolean {
  return state.entries[key]?.mode === "docked" && isSurfaceOpen(open, parseSurfaceKey(key));
}

function zoneKeys(zones: DockZonesMap): string[] {
  const keys: string[] = [];
  for (const zone of DOCK_ZONES) keys.push(...zones[zone].order);
  for (const key of splitKeys(zones.split)) if (key !== MAIN_LEAF) keys.push(key);
  return keys;
}

/**
 * Drops keys of closed surfaces from every zone of every workspace, and their docked entries.
 * Keys of surfaces still open in another mode stay.
 */
export function pruneClosedDockKeys(state: SurfaceWindowState, open: OpenSurfaces): SurfaceWindowState {
  const closed = new Set<string>();
  for (const zones of [state.zones, ...Object.values(state.zonesByWorkspace)]) {
    for (const key of zoneKeys(zones)) {
      if (!closed.has(key) && !isSurfaceOpen(open, parseSurfaceKey(key))) closed.add(key);
    }
  }
  if (closed.size === 0) return state;
  const zones = pruneKeysFromZonesMap(state.zones, closed);
  const zonesByWorkspace: Record<string, DockZonesMap> = {};
  for (const [wsId, wsZones] of Object.entries(state.zonesByWorkspace)) {
    zonesByWorkspace[wsId] = pruneKeysFromZonesMap(wsZones, closed);
  }
  zonesByWorkspace[workspaceSlotKey(state.activeWorkspaceId)] = zones;
  const entries: Record<string, SurfaceWindowEntry> = {};
  for (const [key, entry] of Object.entries(state.entries)) {
    if (closed.has(key) && entry.mode === "docked") continue;
    entries[key] = entry;
  }
  return { ...state, entries, zones, zonesByWorkspace };
}
