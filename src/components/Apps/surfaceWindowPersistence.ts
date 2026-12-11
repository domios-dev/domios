import {
  MAX_PERSISTED_SURFACE_LAYOUTS,
  isStickyEdgeAnchor,
  type StickyEdgeAnchor,
} from "./surfaceWindowGeometry";
import {
  DOCK_ZONES,
  isDockZone,
  type DockZone,
  type DockZonesMap,
} from "./dockZoneModel";
import { parseSplitTree, type SplitNode } from "./splitTreeModel";
import { hasPlacementMemory, parsePlacementMemory, type PlacementMemory } from "./placementMemoryData";
import type {
  SurfaceKind,
  SurfaceRef,
  SurfaceWindowEntry,
  SurfaceWindowMode,
  SurfaceWindowState,
} from "./surfaceWindowModel";
import {
  isSurfaceKind,
  parseSurfaceKey,
  surfaceKey,
  surfaceSupportsDetachedWindow,
} from "./surfaceWindowModel";

export interface PersistedDockedSurfaceItem {
  surfaceKind: SurfaceKind;
  surfaceId: string;
  appId?: string;
  workspaceId: string;
}

export interface PersistedDockZone {
  zone: DockZone;
  order: PersistedDockedSurfaceItem[];
  ratios?: number[];
  size: number | null;
  hidden: string[];
}

export interface PersistedWorkspaceDockLayout {
  zones: Record<DockZone, PersistedDockZone>;
  split?: SplitNode;
}

export interface PersistedSurfaceWindowEntry {
  surfaceKind: SurfaceKind;
  surfaceId: string;
  appId?: string;
  workspaceId: string;
  mode: SurfaceWindowMode;
  dockZone?: DockZone;
  floating: { x: number; y: number; width: number; height: number };
  edgeAnchor: StickyEdgeAnchor | null;
  updatedAt: number;
}

export type PersistedAppWindowEntry = PersistedSurfaceWindowEntry;

export interface PersistedDockLayout {
  version: 3;
  byWorkspace: Record<string, PersistedWorkspaceDockLayout>;
  entries: PersistedSurfaceWindowEntry[];
  memory?: PlacementMemory;
}

const DEFAULT_WORKSPACE_KEY = "__default__";
const VALID_WINDOW_MODES = new Set<string>(["full", "docked", "floating", "detached"]);

function workspaceSlotKey(workspaceId: string | null | undefined): string {
  const trimmed = workspaceId?.trim();
  return trimmed ? trimmed : DEFAULT_WORKSPACE_KEY;
}

export function resolvePersistedSurfaceRef(candidate: Record<string, unknown>): SurfaceRef | null {
  let kind: SurfaceKind;
  if (candidate.surfaceKind === undefined) {
    kind = "app";
  } else if (isSurfaceKind(candidate.surfaceKind)) {
    kind = candidate.surfaceKind;
  } else {
    return null;
  }
  const rawId =
    typeof candidate.surfaceId === "string" && candidate.surfaceId
      ? candidate.surfaceId
      : kind === "app" && typeof candidate.appId === "string" && candidate.appId
        ? candidate.appId
        : "";
  if (!rawId) return null;
  return { kind, id: rawId };
}

export function parsePersistedDockLayout(raw: unknown): PersistedDockLayout | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 3) return null;

  const byWorkspace: Record<string, PersistedWorkspaceDockLayout> = {};
  if (obj.byWorkspace && typeof obj.byWorkspace === "object") {
    for (const [wsId, wsRaw] of Object.entries(obj.byWorkspace as Record<string, unknown>)) {
      if (!wsId || !wsRaw || typeof wsRaw !== "object") continue;
      const zonesRaw = (wsRaw as Record<string, unknown>).zones;
      if (!zonesRaw || typeof zonesRaw !== "object") continue;
      const parsedZones = {} as Record<DockZone, PersistedDockZone>;
      for (const zone of DOCK_ZONES) {
        const zRaw = (zonesRaw as Record<string, unknown>)[zone];
        const order: PersistedDockedSurfaceItem[] = [];
        const seen = new Set<string>();
        let ratios: number[] | undefined;
        let size: number | null = null;
        let hidden: string[] = [];

        if (zRaw && typeof zRaw === "object") {
          const zr = zRaw as Record<string, unknown>;
          if (Array.isArray(zr.order)) {
            for (const item of zr.order) {
              if (!item || typeof item !== "object") continue;
              const candidate = item as Record<string, unknown>;
              const surface = resolvePersistedSurfaceRef(candidate);
              if (!surface) continue;
              const key = surfaceKey(surface);
              if (seen.has(key)) continue;
              seen.add(key);
              const persistedItem: PersistedDockedSurfaceItem = {
                surfaceKind: surface.kind,
                surfaceId: surface.id,
                workspaceId: typeof candidate.workspaceId === "string" ? candidate.workspaceId : "",
              };
              if (surface.kind === "app") persistedItem.appId = surface.id;
              // No cap here: a live key may sit behind stale ones until open surfaces prune them.
              order.push(persistedItem);
            }
          }
          if (Array.isArray(zr.ratios)) {
            ratios = zr.ratios.filter(
              (v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0,
            );
          }
          if (typeof zr.size === "number" && Number.isFinite(zr.size) && zr.size > 0) {
            size = Math.round(zr.size);
          }
          if (Array.isArray(zr.hidden)) {
            hidden = zr.hidden.filter(
              (v): v is string => typeof v === "string" && seen.has(v),
            );
          }
        }
        parsedZones[zone] = { zone, order, ratios, size, hidden };
      }
      const split = parseSplitTree((wsRaw as Record<string, unknown>).split);
      byWorkspace[wsId] = { zones: parsedZones, ...(split ? { split } : {}) };
    }
  }

  const deduped = new Map<string, PersistedSurfaceWindowEntry>();
  if (Array.isArray(obj.entries)) {
    for (const item of obj.entries) {
      if (!item || typeof item !== "object") continue;
      const candidate = item as Record<string, unknown>;
      const surface = resolvePersistedSurfaceRef(candidate);
      if (!surface) continue;
      if (typeof candidate.mode !== "string" || !VALID_WINDOW_MODES.has(candidate.mode)) continue;
      const mode = candidate.mode as SurfaceWindowMode;
      if (mode === "detached" && !surfaceSupportsDetachedWindow(surface.kind)) continue;
      const floatingRaw = candidate.floating;
      if (!floatingRaw || typeof floatingRaw !== "object") continue;
      const f = floatingRaw as Record<string, unknown>;
      if (
        typeof f.x !== "number" ||
        !Number.isFinite(f.x) ||
        typeof f.y !== "number" ||
        !Number.isFinite(f.y) ||
        typeof f.width !== "number" ||
        !Number.isFinite(f.width) ||
        typeof f.height !== "number" ||
        !Number.isFinite(f.height)
      ) {
        continue;
      }
      const edgeAnchor = isStickyEdgeAnchor(candidate.edgeAnchor) ? candidate.edgeAnchor : null;
      const dockZone = mode === "docked" && isDockZone(candidate.dockZone) ? candidate.dockZone : undefined;
      const updatedAt =
        typeof candidate.updatedAt === "number" && Number.isFinite(candidate.updatedAt)
          ? candidate.updatedAt
          : 0;
      const entry: PersistedSurfaceWindowEntry = {
        surfaceKind: surface.kind,
        surfaceId: surface.id,
        workspaceId: typeof candidate.workspaceId === "string" ? candidate.workspaceId : "",
        mode,
        ...(dockZone ? { dockZone } : {}),
        floating: {
          x: Math.round(f.x),
          y: Math.round(f.y),
          width: Math.round(f.width),
          height: Math.round(f.height),
        },
        edgeAnchor,
        updatedAt,
      };
      if (surface.kind === "app") entry.appId = surface.id;
      const key = surfaceKey(surface);
      const existing = deduped.get(key);
      if (!existing || entry.updatedAt >= existing.updatedAt) {
        deduped.set(key, entry);
      }
    }
  }

  const entries = Array.from(deduped.values())
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_PERSISTED_SURFACE_LAYOUTS);

  const memory = parsePlacementMemory(obj.memory);
  return { version: 3, byWorkspace, entries, ...(hasPlacementMemory(memory) ? { memory } : {}) };
}

function serializeZonesMap(
  zones: DockZonesMap,
  entries: Record<string, SurfaceWindowEntry>,
): PersistedWorkspaceDockLayout {
  const out = {} as Record<DockZone, PersistedDockZone>;
  for (const zone of DOCK_ZONES) {
    const z = zones[zone];
    out[zone] = {
      zone,
      order: z.order.map((key) => {
        const entry = entries[key];
        const surface = entry ? { kind: entry.surfaceKind, id: entry.surfaceId } : parseSurfaceKey(key);
        const item: PersistedDockedSurfaceItem = {
          surfaceKind: surface.kind,
          surfaceId: surface.id,
          workspaceId: entry?.workspaceId ?? "",
        };
        if (surface.kind === "app") item.appId = surface.id;
        return item;
      }),
      ratios: z.ratios.map((value) => Number(value.toFixed(4))),
      size: z.size,
      hidden: [...z.hidden],
    };
  }
  return { zones: out, ...(zones.split.type === "split" ? { split: zones.split } : {}) };
}

export function hasAnyZoneContent(zones: DockZonesMap): boolean {
  return (
    zones.split.type === "split" ||
    DOCK_ZONES.some((zone) => zones[zone].order.length > 0 || zones[zone].size !== null)
  );
}

export function serializePersistedDockLayout(state: SurfaceWindowState): PersistedDockLayout {
  const activeKey = workspaceSlotKey(state.activeWorkspaceId);
  const mergedByWs: Record<string, DockZonesMap> = {
    ...state.zonesByWorkspace,
    [activeKey]: state.zones,
  };
  const byWorkspace: Record<string, PersistedWorkspaceDockLayout> = {};
  for (const [wsId, zones] of Object.entries(mergedByWs)) {
    if (!hasAnyZoneContent(zones)) continue;
    byWorkspace[wsId] = serializeZonesMap(zones, state.entries);
  }

  const entries: PersistedSurfaceWindowEntry[] = Object.values(state.entries)
    .map((entry) => {
      const persisted: PersistedSurfaceWindowEntry = {
        surfaceKind: entry.surfaceKind,
        surfaceId: entry.surfaceId,
        workspaceId: entry.workspaceId,
        mode: entry.mode,
        ...(entry.mode === "docked" && entry.dockZone ? { dockZone: entry.dockZone } : {}),
        floating: {
          x: Math.round(entry.floating.x),
          y: Math.round(entry.floating.y),
          width: Math.round(entry.floating.width),
          height: Math.round(entry.floating.height),
        },
        edgeAnchor: entry.edgeAnchor,
        updatedAt: entry.updatedAt,
      };
      if (entry.surfaceKind === "app") persisted.appId = entry.surfaceId;
      return persisted;
    })
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_PERSISTED_SURFACE_LAYOUTS);

  const memory = state.memory;
  return { version: 3, byWorkspace, entries, ...(hasPlacementMemory(memory) ? { memory } : {}) };
}
