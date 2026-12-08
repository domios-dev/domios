import {
  clampFloatingRect,
  clampFloatingRectForAnchor,
  computeFlushFloatingRect,
  DEFAULT_VIEWPORT,
  defaultFloatingRect,
  equalDockedRatios,
  FLOATING_BASE_Z_INDEX,
  FLOATING_MAX_Z_INDEX,
  isStickyEdgeAnchor,
  MAX_PERSISTED_SURFACE_LAYOUTS,
  removeDockedKeys,
  removeRatioAt,
  shellBoundsFromViewport,
  type DetachedSurfaceBounds,
  type FloatingSurfaceRect,
  type FloatingWindowState,
  type ShellBounds,
  type StickyEdgeAnchor,
  type ViewportSize,
} from "./surfaceWindowGeometry";
import {
  clampBottomRowHeight,
  clampRightColWidth,
  clampTopHeight,
  cloneDockZones,
  createEmptyDockZones,
  DOCK_ZONES,
  findSurfaceZone,
  isDockZone,
  normalizeZoneRatios,
  resizeZoneRatios,
  zoneHasRoomFor,
  type DockPlacementAction,
  type DockPlacementActor,
  type DockZone,
  type DockZonesMap,
  type OuterDividerTrack,
  type UndockTarget,
} from "./dockZoneModel";
import { isSplitLeafHidden, MAIN_LEAF, removeSplitLeaf, setSplitLeafHidden, splitKeys } from "./splitTreeModel";
import type { PlacementMemory } from "./placementMemoryData";
import {
  hasAnyZoneContent,
  resolvePersistedSurfaceRef,
  type PersistedDockLayout,
} from "./surfaceWindowPersistence";

export * from "./surfaceWindowGeometry";
export * from "./dockZoneModel";
export * from "./surfaceWindowPersistence";
export * from "./surfaceWindowPlacement";

export type SurfaceKind = "app" | "tab";
export type SurfaceWindowMode = "full" | "docked" | "floating" | "detached";
export type WorkspaceAppWindowMode = SurfaceWindowMode;
export type DockRightPosition = "top" | "bottom";
export type DockMoveDirection = "up" | "down";

export interface SurfaceRef {
  kind: SurfaceKind;
  id: string;
}

export interface SurfaceWindowEntry {
  surfaceKind: SurfaceKind;
  surfaceId: string;
  appId?: string;
  workspaceId: string;
  mode: SurfaceWindowMode;
  dockZone?: DockZone;
  floating: FloatingWindowState;
  edgeAnchor: StickyEdgeAnchor | null;
  updatedAt: number;
}

export type WorkspaceAppWindowEntry = SurfaceWindowEntry;

export interface DockPlacementEventRecord {
  action: DockPlacementAction;
  appId: string;
  workspaceId: string;
  zone?: DockZone;
  target?: UndockTarget;
  actor: DockPlacementActor;
  callerTabId?: string | null;
  reopenedCollapsed: boolean;
  ts: number;
}

export interface SurfaceWindowState {
  entries: Record<string, SurfaceWindowEntry>;
  zones: DockZonesMap;
  zonesByWorkspace: Record<string, DockZonesMap>;
  activeWorkspaceId: string;
  detachedBounds: Record<string, DetachedSurfaceBounds>;
  nextZIndex: number;
  lastPlacementEvent: DockPlacementEventRecord | null;
  memory?: PlacementMemory;
}

export type WorkspaceAppWindowState = SurfaceWindowState;

const DEFAULT_WORKSPACE_KEY = "__default__";
const TAB_SURFACE_KEY_PREFIX = "tab:";
const VALID_SURFACE_KINDS = new Set<string>(["app", "tab"]);
const MAX_DETACHED_BOUNDS = 32;

let logicalClock = 1;
function nextTimestamp(explicitNow?: number): number {
  if (typeof explicitNow === "number" && Number.isFinite(explicitNow)) {
    logicalClock = Math.max(logicalClock, explicitNow);
    return explicitNow;
  }
  const now = Date.now();
  logicalClock = Math.max(logicalClock + 1, now);
  return logicalClock;
}

export function workspaceSlotKey(workspaceId: string | null | undefined): string {
  const trimmed = workspaceId?.trim();
  return trimmed ? trimmed : DEFAULT_WORKSPACE_KEY;
}

export function isSurfaceKind(value: unknown): value is SurfaceKind {
  return typeof value === "string" && VALID_SURFACE_KINDS.has(value);
}

export function appSurface(appId: string): SurfaceRef {
  return { kind: "app", id: appId };
}

export function tabSurface(tabId: string): SurfaceRef {
  return { kind: "tab", id: tabId };
}

export function surfaceKey(surface: SurfaceRef): string {
  return surface.kind === "tab" ? `${TAB_SURFACE_KEY_PREFIX}${surface.id}` : surface.id;
}

export function parseSurfaceKey(key: string): SurfaceRef {
  if (key.startsWith(TAB_SURFACE_KEY_PREFIX)) {
    return { kind: "tab", id: key.slice(TAB_SURFACE_KEY_PREFIX.length) };
  }
  return { kind: "app", id: key };
}

export function surfaceSupportsDetachedWindow(kind: SurfaceKind): boolean {
  return kind === "app";
}

function buildSurfaceEntry(input: {
  surface: SurfaceRef;
  workspaceId: string;
  mode: SurfaceWindowMode;
  dockZone?: DockZone;
  floating: FloatingWindowState;
  edgeAnchor: StickyEdgeAnchor | null;
  updatedAt: number;
}): SurfaceWindowEntry {
  const entry: SurfaceWindowEntry = {
    surfaceKind: input.surface.kind,
    surfaceId: input.surface.id,
    workspaceId: input.workspaceId,
    mode: input.mode,
    ...(input.mode === "docked" && input.dockZone ? { dockZone: input.dockZone } : {}),
    floating: input.floating,
    edgeAnchor: input.edgeAnchor,
    updatedAt: input.updatedAt,
  };
  if (input.surface.kind === "app") {
    entry.appId = input.surface.id;
  }
  return entry;
}

export function getSurfaceEntry(
  state: SurfaceWindowState,
  surface: SurfaceRef,
): SurfaceWindowEntry | undefined {
  return state.entries[surfaceKey(surface)];
}

export function listSurfaceEntriesByKind(
  state: SurfaceWindowState,
  kind: SurfaceKind,
): SurfaceWindowEntry[] {
  return Object.values(state.entries).filter((entry) => entry.surfaceKind === kind);
}

export function getSurfaceDockZone(
  state: SurfaceWindowState,
  surface: SurfaceRef,
): DockZone | null {
  const key = surfaceKey(surface);
  return findSurfaceZone(state.zones, key);
}

function compactFloatingZIndices(
  entries: Record<string, SurfaceWindowEntry>,
  nextZIndex: number,
): { entries: Record<string, SurfaceWindowEntry>; nextZIndex: number } {
  if (nextZIndex <= FLOATING_MAX_Z_INDEX) {
    return { entries, nextZIndex };
  }
  const ordered = Object.values(entries)
    .filter((entry) => entry.mode === "floating")
    .sort((a, b) => a.floating.zIndex - b.floating.zIndex);
  const nextEntries: Record<string, SurfaceWindowEntry> = { ...entries };
  let z = FLOATING_BASE_Z_INDEX;
  for (const item of ordered) {
    const key = surfaceKey({ kind: item.surfaceKind, id: item.surfaceId });
    nextEntries[key] = { ...item, floating: { ...item.floating, zIndex: z } };
    z += 1;
  }
  return { entries: nextEntries, nextZIndex: z };
}

function countFloating(entries: Record<string, SurfaceWindowEntry>, excludeKey?: string): number {
  let count = 0;
  for (const [key, entry] of Object.entries(entries)) {
    if (entry.mode === "floating" && key !== excludeKey) count += 1;
  }
  return count;
}

function removeKeyFromZones(zones: DockZonesMap, key: string): {
  zones: DockZonesMap;
  removedFrom: DockZone | null;
} {
  let removedFrom: DockZone | null = null;
  let next: DockZonesMap | null = null;
  for (const zone of DOCK_ZONES) {
    const z = zones[zone];
    const idx = z.order.indexOf(key);
    if (idx < 0) continue;
    removedFrom = zone;
    if (!next) next = cloneDockZones(zones);
    const nextOrder = z.order.filter((id) => id !== key);
    next[zone] = {
      ...next[zone],
      order: nextOrder,
      ratios: removeRatioAt(z.ratios, idx, nextOrder.length),
      hidden: z.hidden.filter((id) => id !== key),
    };
  }
  const split = removeSplitLeaf((next ?? zones).split, key);
  if (split !== zones.split) next = { ...(next ?? zones), split };
  return { zones: next ?? zones, removedFrom };
}

function syncActiveZonesIntoMap(
  state: SurfaceWindowState,
  nextZones: DockZonesMap,
): Record<string, DockZonesMap> {
  const wsKey = workspaceSlotKey(state.activeWorkspaceId);
  return {
    ...state.zonesByWorkspace,
    [wsKey]: nextZones,
  };
}

function withActiveZones(state: SurfaceWindowState, zones: DockZonesMap): SurfaceWindowState {
  return { ...state, zones, zonesByWorkspace: syncActiveZonesIntoMap(state, zones) };
}

export function createInitialWindowState(
  persisted?: PersistedDockLayout | null,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
  shellRect?: ShellBounds,
  activeWorkspaceId = "",
): SurfaceWindowState {
  const entries: Record<string, SurfaceWindowEntry> = {};
  const zonesByWorkspace: Record<string, DockZonesMap> = {};
  let nextZIndex = FLOATING_BASE_Z_INDEX;

  if (persisted?.entries) {
    const ordered = [...persisted.entries]
      .sort((a, b) => a.updatedAt - b.updatedAt)
      .slice(-MAX_PERSISTED_SURFACE_LAYOUTS);
    for (const item of ordered) {
      if (!item || typeof item !== "object") continue;
      const surface = resolvePersistedSurfaceRef(item as unknown as Record<string, unknown>);
      if (!surface) continue;
      if (item.mode === "detached" && !surfaceSupportsDetachedWindow(surface.kind)) continue;
      const key = surfaceKey(surface);
      const edgeAnchor =
        item.mode === "floating" && isStickyEdgeAnchor(item.edgeAnchor) ? item.edgeAnchor : null;
      const clampedRect = clampFloatingRectForAnchor(item.floating, edgeAnchor, viewport, shellRect);
      const zIndex = item.mode === "floating" ? nextZIndex++ : FLOATING_BASE_Z_INDEX;
      entries[key] = buildSurfaceEntry({
        surface,
        workspaceId: typeof item.workspaceId === "string" ? item.workspaceId : "",
        mode: item.mode,
        dockZone: item.mode === "docked" && isDockZone(item.dockZone) ? item.dockZone : undefined,
        floating: { ...clampedRect, zIndex },
        edgeAnchor,
        updatedAt: item.updatedAt,
      });
    }
  }

  let openedSeed = 1;
  if (persisted?.byWorkspace) {
    for (const [wsId, wsLayout] of Object.entries(persisted.byWorkspace)) {
      const wsZones = createEmptyDockZones();
      const seenInWs = new Set<string>();
      for (const zone of DOCK_ZONES) {
        const persistedZone = wsLayout.zones?.[zone];
        if (!persistedZone) continue;
        const order: string[] = [];
        for (const item of persistedZone.order ?? []) {
          const surface = resolvePersistedSurfaceRef(item as unknown as Record<string, unknown>);
          if (!surface) continue;
          const key = surfaceKey(surface);
          if (seenInWs.has(key)) continue;
          seenInWs.add(key);
          order.push(key);
          const existing = entries[key];
          entries[key] = buildSurfaceEntry({
            surface,
            workspaceId:
              typeof item.workspaceId === "string" && item.workspaceId
                ? item.workspaceId
                : existing?.workspaceId ?? (wsId === DEFAULT_WORKSPACE_KEY ? "" : wsId),
            mode: "docked",
            dockZone: zone,
            floating: existing
              ? { ...clampFloatingRect(existing.floating, viewport), zIndex: FLOATING_BASE_Z_INDEX }
              : { ...defaultFloatingRect(viewport, 0), zIndex: FLOATING_BASE_Z_INDEX },
            edgeAnchor: null,
            updatedAt: existing?.updatedAt ?? 0,
          });
        }
        const hidden = (persistedZone.hidden ?? []).filter((k) => order.includes(k));
        const span = zone === "top" || zone === "bottom" ? viewport.width : viewport.height;
        wsZones[zone] = {
          zone,
          order,
          ratios: normalizeZoneRatios(zone, persistedZone.ratios ?? [], order.length, span),
          size:
            typeof persistedZone.size === "number" && Number.isFinite(persistedZone.size)
              ? Math.round(persistedZone.size)
              : null,
          hidden,
          openedAt: order.length > 0 ? openedSeed++ : 0,
        };
      }
      let split = wsLayout.split ?? wsZones.split;
      for (const key of splitKeys(split)) {
        if (key === MAIN_LEAF) continue;
        if (seenInWs.has(key)) {
          split = removeSplitLeaf(split, key);
        } else if (!entries[key]) {
          entries[key] = buildSurfaceEntry({
            surface: parseSurfaceKey(key),
            workspaceId: wsId === DEFAULT_WORKSPACE_KEY ? "" : wsId,
            mode: "docked",
            floating: { ...defaultFloatingRect(viewport, 0), zIndex: FLOATING_BASE_Z_INDEX },
            edgeAnchor: null,
            updatedAt: 0,
          });
        }
      }
      wsZones.split = split;
      zonesByWorkspace[wsId] = wsZones;
    }
  }

  const wsKey = workspaceSlotKey(activeWorkspaceId);
  const initialZones = zonesByWorkspace[wsKey]
    ? cloneDockZones(zonesByWorkspace[wsKey])
    : zonesByWorkspace[DEFAULT_WORKSPACE_KEY] && !activeWorkspaceId
      ? cloneDockZones(zonesByWorkspace[DEFAULT_WORKSPACE_KEY])
      : createEmptyDockZones();
  zonesByWorkspace[wsKey] = initialZones;

  const compacted = compactFloatingZIndices(entries, nextZIndex);
  return {
    entries: compacted.entries,
    zones: initialZones,
    zonesByWorkspace,
    activeWorkspaceId,
    detachedBounds: {},
    nextZIndex: compacted.nextZIndex,
    lastPlacementEvent: null,
    memory: persisted?.memory,
  };
}

export function setActiveWorkspace(
  state: SurfaceWindowState,
  workspaceId: string,
): SurfaceWindowState {
  const nextId = workspaceId ?? "";
  if (nextId === state.activeWorkspaceId) return state;
  const prevKey = workspaceSlotKey(state.activeWorkspaceId);
  const nextKey = workspaceSlotKey(nextId);

  const nextMap: Record<string, DockZonesMap> = {
    ...state.zonesByWorkspace,
    [prevKey]: state.zones,
  };

  // If moving from empty default workspace (boot) into the first real workspace and the
  // real workspace has no saved layout yet, carry over any default layout if present.
  let nextZones: DockZonesMap;
  if (nextMap[nextKey]) {
    nextZones = cloneDockZones(nextMap[nextKey]);
  } else if (!state.activeWorkspaceId && hasAnyZoneContent(state.zones)) {
    nextZones = cloneDockZones(state.zones);
  } else {
    nextZones = createEmptyDockZones();
  }
  nextMap[nextKey] = nextZones;

  return {
    ...state,
    activeWorkspaceId: nextId,
    zones: nextZones,
    zonesByWorkspace: nextMap,
  };
}

export interface DockSurfaceOptions {
  index?: number;
  position?: DockRightPosition;
  viewport?: ViewportSize;
  now?: number;
  /** Which zone keys take a slot; defaults to keys with a docked entry. */
  isLiveKey?: (key: string) => boolean;
}

export function dockSurface(
  state: SurfaceWindowState,
  surface: SurfaceRef,
  workspaceId: string,
  zone: DockZone = "right",
  options: DockSurfaceOptions = {},
): SurfaceWindowState {
  const viewport = options.viewport ?? DEFAULT_VIEWPORT;
  const key = surfaceKey(surface);
  const existing = state.entries[key];
  const currentZone = findSurfaceZone(state.zones, key);
  const isLiveKey = options.isLiveKey ?? ((k: string) => state.entries[k]?.mode === "docked");
  // Refuse docking into a full zone (Iris §3 & §5: full zones accept no new drops).
  if (!zoneHasRoomFor(zone, state.zones[zone].order, key, isLiveKey)) return state;

  const now = nextTimestamp(options.now);
  const nextEntries: Record<string, SurfaceWindowEntry> = { ...state.entries };
  const baseFloating = existing
    ? clampFloatingRect(existing.floating, viewport)
    : defaultFloatingRect(viewport, countFloating(nextEntries, key));

  nextEntries[key] = buildSurfaceEntry({
    surface,
    workspaceId: workspaceId || existing?.workspaceId || state.activeWorkspaceId || "",
    mode: "docked",
    dockZone: zone,
    floating: {
      ...baseFloating,
      zIndex: existing?.floating.zIndex ?? FLOATING_BASE_Z_INDEX,
    },
    edgeAnchor: null,
    updatedAt: now,
  });

  const nextZones = cloneDockZones(state.zones);
  nextZones.split = removeSplitLeaf(nextZones.split, key);
  const prevVisibleCount =
    nextZones[zone].order.filter((k) => !nextZones[zone].hidden.includes(k)).length;

  // Remove from previous zone if moving across zones.
  if (currentZone && currentZone !== zone) {
    const oldZone = nextZones[currentZone];
    const oldIdx = oldZone.order.indexOf(key);
    if (oldIdx >= 0) {
      const nextOldOrder = oldZone.order.filter((id) => id !== key);
      nextZones[currentZone] = {
        ...oldZone,
        order: nextOldOrder,
        ratios: removeRatioAt(oldZone.ratios, oldIdx, nextOldOrder.length),
        hidden: oldZone.hidden.filter((id) => id !== key),
      };
    }
  }

  const dest = nextZones[zone];
  const span = zone === "top" || zone === "bottom" ? viewport.width : viewport.height;
  const existingIdx = dest.order.indexOf(key);

  let nextOrder: string[];
  let nextRatios: number[];

  if (existingIdx >= 0) {
    const currentRatios = normalizeZoneRatios(zone, dest.ratios, dest.order.length, span);
    let desiredIndex = existingIdx;
    if (typeof options.index === "number" && Number.isFinite(options.index)) {
      desiredIndex = Math.max(0, Math.min(dest.order.length - 1, Math.floor(options.index)));
    } else if (options.position === "top") {
      desiredIndex = 0;
    } else if (options.position === "bottom") {
      desiredIndex = dest.order.length - 1;
    }

    if (desiredIndex !== existingIdx) {
      const movedRatio = currentRatios[existingIdx];
      nextOrder = dest.order.filter((id) => id !== key);
      nextRatios = currentRatios.filter((_, idx) => idx !== existingIdx);
      nextOrder.splice(desiredIndex, 0, key);
      nextRatios.splice(desiredIndex, 0, movedRatio);
    } else {
      nextOrder = [...dest.order];
      nextRatios = currentRatios;
    }
  } else {
    nextOrder = [...dest.order];
    let insertAt = nextOrder.length;
    if (typeof options.index === "number" && Number.isFinite(options.index)) {
      insertAt = Math.max(0, Math.min(nextOrder.length, Math.floor(options.index)));
    } else if (options.position === "top") {
      insertAt = 0;
    }
    nextOrder.splice(insertAt, 0, key);
    nextRatios = equalDockedRatios(nextOrder.length);
  }

  const nextHidden = dest.hidden.filter((id) => id !== key);
  nextZones[zone] = {
    ...dest,
    order: nextOrder,
    ratios: normalizeZoneRatios(zone, nextRatios, nextOrder.length, span),
    hidden: nextHidden,
    openedAt: prevVisibleCount === 0 ? now : dest.openedAt || now,
  };

  return {
    ...state,
    entries: nextEntries,
    zones: nextZones,
    zonesByWorkspace: syncActiveZonesIntoMap(state, nextZones),
  };
}

export function reorderSurfaceInZone(
  state: SurfaceWindowState,
  zone: DockZone,
  surface: SurfaceRef,
  targetIndex: number,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
): SurfaceWindowState {
  const key = surfaceKey(surface);
  const z = state.zones[zone];
  const fromIdx = z.order.indexOf(key);
  if (fromIdx < 0) return state;
  const clampedTarget = Math.max(0, Math.min(z.order.length - 1, Math.floor(targetIndex)));
  if (clampedTarget === fromIdx) return state;

  const span = zone === "top" || zone === "bottom" ? viewport.width : viewport.height;
  const ratios = normalizeZoneRatios(zone, z.ratios, z.order.length, span);
  const nextOrder = z.order.filter((id) => id !== key);
  const nextRatios = ratios.filter((_, idx) => idx !== fromIdx);
  nextOrder.splice(clampedTarget, 0, key);
  nextRatios.splice(clampedTarget, 0, ratios[fromIdx]);

  const nextZones = cloneDockZones(state.zones);
  nextZones[zone] = { ...nextZones[zone], order: nextOrder, ratios: nextRatios };
  return withActiveZones(state, nextZones);
}

export function moveDockedSurfaceInZone(
  state: SurfaceWindowState,
  surface: SurfaceRef,
  direction: DockMoveDirection,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
): SurfaceWindowState {
  const key = surfaceKey(surface);
  const zone = findSurfaceZone(state.zones, key);
  if (!zone) return state;
  const idx = state.zones[zone].order.indexOf(key);
  if (idx < 0) return state;
  const target = direction === "up" ? idx - 1 : idx + 1;
  return reorderSurfaceInZone(state, zone, surface, target, viewport);
}

export function setSurfaceHiddenInDock(
  state: SurfaceWindowState,
  surface: SurfaceRef,
  hidden: boolean,
  now?: number,
): SurfaceWindowState {
  const key = surfaceKey(surface);
  const zone = findSurfaceZone(state.zones, key);
  if (!zone) {
    const split = setSplitLeafHidden(state.zones.split, key, hidden);
    return split === state.zones.split ? state : withActiveZones(state, { ...state.zones, split });
  }
  const z = state.zones[zone];
  const currentlyHidden = z.hidden.includes(key);
  if (currentlyHidden === hidden) return state;

  const prevVisibleCount = z.order.filter((k) => !z.hidden.includes(k)).length;
  const nextHidden = hidden ? [...z.hidden, key] : z.hidden.filter((k) => k !== key);
  const nextZones = cloneDockZones(state.zones);
  nextZones[zone] = {
    ...nextZones[zone],
    hidden: nextHidden,
    openedAt: !hidden && prevVisibleCount === 0 ? nextTimestamp(now) : z.openedAt,
  };
  return withActiveZones(state, nextZones);
}

export function toggleSurfaceHiddenInDock(
  state: SurfaceWindowState,
  surface: SurfaceRef,
  now?: number,
): SurfaceWindowState {
  const key = surfaceKey(surface);
  const zone = findSurfaceZone(state.zones, key);
  const isHidden = zone ? state.zones[zone].hidden.includes(key) : isSplitLeafHidden(state.zones.split, key);
  return setSurfaceHiddenInDock(state, surface, !isHidden, now);
}

export function setZoneRatios(
  state: SurfaceWindowState,
  zone: DockZone,
  visibleKeys: readonly string[],
  visibleRatios: readonly number[],
  axisSpanPx: number,
): SurfaceWindowState {
  const z = state.zones[zone];
  if (visibleKeys.length === 0) return state;
  const normalizedVisible = normalizeZoneRatios(zone, visibleRatios, visibleKeys.length, axisSpanPx);

  // Merge updated ratios for visible keys back into full order ratios, preserving hidden keys' weights.
  const fullRatios =
    z.ratios.length === z.order.length ? [...z.ratios] : equalDockedRatios(z.order.length);
  const visibleIndexSet = new Set(visibleKeys);
  let visibleSumBefore = 0;
  for (let i = 0; i < z.order.length; i += 1) {
    if (visibleIndexSet.has(z.order[i])) visibleSumBefore += fullRatios[i];
  }
  const budget = visibleSumBefore > 0 ? visibleSumBefore : 1;
  const ratioByKey = new Map<string, number>();
  for (let i = 0; i < visibleKeys.length; i += 1) {
    ratioByKey.set(visibleKeys[i], normalizedVisible[i] * budget);
  }
  const merged = z.order.map((k, idx) => ratioByKey.get(k) ?? fullRatios[idx]);
  const total = merged.reduce((acc, v) => acc + v, 0);
  const finalRatios = total > 0 ? merged.map((v) => v / total) : equalDockedRatios(z.order.length);

  if (
    finalRatios.length === z.ratios.length &&
    finalRatios.every((value, idx) => Math.abs(value - z.ratios[idx]) < 1e-6)
  ) {
    return state;
  }

  const nextZones = cloneDockZones(state.zones);
  nextZones[zone] = { ...nextZones[zone], ratios: finalRatios };
  return {
    ...state,
    zones: nextZones,
    zonesByWorkspace: syncActiveZonesIntoMap(state, nextZones),
  };
}

export function resizeZoneDivider(
  state: SurfaceWindowState,
  zone: DockZone,
  visibleKeys: readonly string[],
  dividerIndex: number,
  deltaPx: number,
  axisSpanPx: number,
): SurfaceWindowState {
  if (visibleKeys.length < 2) return state;
  const z = state.zones[zone];
  const baseRatios = visibleKeys.map((k) => {
    const idx = z.order.indexOf(k);
    return idx >= 0 && z.ratios[idx] ? z.ratios[idx] : 1 / visibleKeys.length;
  });
  const nextVisible = resizeZoneRatios(zone, baseRatios, dividerIndex, deltaPx, axisSpanPx);
  return setZoneRatios(state, zone, visibleKeys, nextVisible, axisSpanPx);
}

export function setZoneTrackSize(
  state: SurfaceWindowState,
  track: OuterDividerTrack,
  sizePx: number,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
  shellHeight = viewport.height,
): SurfaceWindowState {
  const nextZones = cloneDockZones(state.zones);
  if (track === "top") {
    const clamped = clampTopHeight(sizePx, shellHeight);
    if (nextZones.top.size === clamped) return state;
    nextZones.top = { ...nextZones.top, size: clamped };
  } else if (track === "right") {
    const clamped = clampRightColWidth(sizePx, viewport.width);
    if (nextZones.right.size === clamped) return state;
    nextZones.right = { ...nextZones.right, size: clamped };
  } else {
    const clamped = clampBottomRowHeight(sizePx, shellHeight);
    if (nextZones.bottom.size === clamped && nextZones["bottom-right"].size === clamped) {
      return state;
    }
    nextZones.bottom = { ...nextZones.bottom, size: clamped };
    nextZones["bottom-right"] = { ...nextZones["bottom-right"], size: clamped };
  }
  return {
    ...state,
    zones: nextZones,
    zonesByWorkspace: syncActiveZonesIntoMap(state, nextZones),
  };
}

export function resetZoneTrackSize(
  state: SurfaceWindowState,
  track: OuterDividerTrack,
): SurfaceWindowState {
  const nextZones = cloneDockZones(state.zones);
  if (track === "top") {
    if (nextZones.top.size === null) return state;
    nextZones.top = { ...nextZones.top, size: null };
  } else if (track === "right") {
    if (nextZones.right.size === null) return state;
    nextZones.right = { ...nextZones.right, size: null };
  } else {
    if (nextZones.bottom.size === null && nextZones["bottom-right"].size === null) return state;
    nextZones.bottom = { ...nextZones.bottom, size: null };
    nextZones["bottom-right"] = { ...nextZones["bottom-right"], size: null };
  }
  return {
    ...state,
    zones: nextZones,
    zonesByWorkspace: syncActiveZonesIntoMap(state, nextZones),
  };
}

export function resizeCrossJunctionTracks(
  state: SurfaceWindowState,
  rightWidthPx: number,
  bottomHeightPx: number,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
  shellHeight = viewport.height,
): SurfaceWindowState {
  const clampedRight = clampRightColWidth(rightWidthPx, viewport.width);
  const clampedBottom = clampBottomRowHeight(bottomHeightPx, shellHeight);
  if (
    state.zones.right.size === clampedRight &&
    state.zones.bottom.size === clampedBottom &&
    state.zones["bottom-right"].size === clampedBottom
  ) {
    return state;
  }
  const nextZones = cloneDockZones(state.zones);
  nextZones.right = { ...nextZones.right, size: clampedRight };
  nextZones.bottom = { ...nextZones.bottom, size: clampedBottom };
  nextZones["bottom-right"] = { ...nextZones["bottom-right"], size: clampedBottom };
  return {
    ...state,
    zones: nextZones,
    zonesByWorkspace: syncActiveZonesIntoMap(state, nextZones),
  };
}

export function setSurfaceWindowMode(
  state: SurfaceWindowState,
  surface: SurfaceRef,
  workspaceId: string,
  mode: SurfaceWindowMode,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
  dockZone: DockZone = "right",
): SurfaceWindowState {
  if (mode === "detached" && !surfaceSupportsDetachedWindow(surface.kind)) {
    return state;
  }
  if (mode === "docked") {
    return dockSurface(state, surface, workspaceId, dockZone, { viewport });
  }

  const key = surfaceKey(surface);
  const existing = state.entries[key];
  const nextEntries: Record<string, SurfaceWindowEntry> = { ...state.entries };
  let nextZIndex = state.nextZIndex;
  const { zones: nextZones } = removeKeyFromZones(state.zones, key);

  const baseRect = existing
    ? clampFloatingRect(existing.floating, viewport)
    : defaultFloatingRect(viewport, countFloating(nextEntries, key));

  if (mode === "floating") {
    nextEntries[key] = buildSurfaceEntry({
      surface,
      workspaceId: workspaceId || existing?.workspaceId || state.activeWorkspaceId || "",
      mode: "floating",
      floating: { ...baseRect, zIndex: nextZIndex },
      edgeAnchor: existing?.mode === "floating" ? existing.edgeAnchor : null,
      updatedAt: nextTimestamp(),
    });
    nextZIndex += 1;
  } else {
    nextEntries[key] = buildSurfaceEntry({
      surface,
      workspaceId: workspaceId || existing?.workspaceId || state.activeWorkspaceId || "",
      mode,
      floating: {
        ...baseRect,
        zIndex: existing?.floating.zIndex ?? FLOATING_BASE_Z_INDEX,
      },
      edgeAnchor: null,
      updatedAt: nextTimestamp(),
    });
  }

  const compacted = compactFloatingZIndices(nextEntries, nextZIndex);
  return {
    ...state,
    entries: compacted.entries,
    zones: nextZones,
    zonesByWorkspace: syncActiveZonesIntoMap(state, nextZones),
    nextZIndex: compacted.nextZIndex,
  };
}

export function openSurfaceFloatingWithDefaultRect(
  state: SurfaceWindowState,
  surface: SurfaceRef,
  workspaceId: string,
  defaultRect: FloatingSurfaceRect,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
  shellRect?: ShellBounds,
): { state: SurfaceWindowState; mode: SurfaceWindowMode; created: boolean } {
  const key = surfaceKey(surface);
  const existing = state.entries[key];
  if (existing) {
    return {
      state:
        existing.mode === "floating" ? bringSurfaceFloatingToFront(state, surface) : state,
      mode: existing.mode,
      created: false,
    };
  }
  const floatingState = setSurfaceWindowMode(state, surface, workspaceId, "floating", viewport);
  const placed = updateSurfaceFloatingRect(floatingState, surface, defaultRect, viewport, {
    edgeAnchor: null,
    ...(shellRect ? { shellRect } : {}),
  });
  return { state: placed, mode: "floating", created: true };
}

export function undockSurfaceToFull(
  state: SurfaceWindowState,
  surface: SurfaceRef,
  workspaceId?: string,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
): SurfaceWindowState {
  const wsId = workspaceId ?? state.entries[surfaceKey(surface)]?.workspaceId ?? "";
  return setSurfaceWindowMode(state, surface, wsId, "full", viewport);
}

export function detachSurfaceToOsWindow(
  state: SurfaceWindowState,
  surface: SurfaceRef,
  workspaceId?: string,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
): SurfaceWindowState {
  if (!surfaceSupportsDetachedWindow(surface.kind)) return state;
  const wsId = workspaceId ?? state.entries[surfaceKey(surface)]?.workspaceId ?? "";
  return setSurfaceWindowMode(state, surface, wsId, "detached", viewport);
}

export function updateSurfaceFloatingRect(
  state: SurfaceWindowState,
  surface: SurfaceRef,
  rect: FloatingSurfaceRect,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
  options?: {
    edgeAnchor?: StickyEdgeAnchor | null;
    shellRect?: ShellBounds;
    now?: number;
  },
): SurfaceWindowState {
  const key = surfaceKey(surface);
  const existing = state.entries[key];
  if (!existing) return state;
  const nextAnchor =
    options && "edgeAnchor" in options ? (options.edgeAnchor ?? null) : existing.edgeAnchor;
  const clamped = clampFloatingRectForAnchor(rect, nextAnchor, viewport, options?.shellRect);
  if (
    existing.floating.x === clamped.x &&
    existing.floating.y === clamped.y &&
    existing.floating.width === clamped.width &&
    existing.floating.height === clamped.height &&
    existing.edgeAnchor === nextAnchor
  ) {
    return state;
  }
  return {
    ...state,
    entries: {
      ...state.entries,
      [key]: {
        ...existing,
        floating: { ...existing.floating, ...clamped },
        edgeAnchor: nextAnchor,
        updatedAt: nextTimestamp(options?.now),
      },
    },
  };
}

export function stickFloatingSurface(
  state: SurfaceWindowState,
  surface: SurfaceRef,
  workspaceId: string,
  rect: FloatingSurfaceRect,
  anchor: StickyEdgeAnchor,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
  shellRect?: ShellBounds,
  now?: number,
): SurfaceWindowState {
  const key = surfaceKey(surface);
  const { zones: nextZones } = removeKeyFromZones(state.zones, key);
  const flush = computeFlushFloatingRect(
    rect,
    anchor,
    shellRect ?? shellBoundsFromViewport(viewport),
  );
  const nextEntries: Record<string, SurfaceWindowEntry> = {
    ...state.entries,
    [key]: buildSurfaceEntry({
      surface,
      workspaceId: workspaceId || state.entries[key]?.workspaceId || "",
      mode: "floating",
      floating: { ...flush, zIndex: state.nextZIndex },
      edgeAnchor: anchor,
      updatedAt: nextTimestamp(now),
    }),
  };
  const compacted = compactFloatingZIndices(nextEntries, state.nextZIndex + 1);
  return {
    ...state,
    entries: compacted.entries,
    zones: nextZones,
    zonesByWorkspace: syncActiveZonesIntoMap(state, nextZones),
    nextZIndex: compacted.nextZIndex,
  };
}

export function unsnapDockedSurfaceToFloating(
  state: SurfaceWindowState,
  surface: SurfaceRef,
  workspaceId: string,
  rect: FloatingSurfaceRect,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
  now?: number,
): SurfaceWindowState {
  const key = surfaceKey(surface);
  const { zones: nextZones } = removeKeyFromZones(state.zones, key);
  const clamped = clampFloatingRect(rect, viewport);
  const nextEntries: Record<string, SurfaceWindowEntry> = {
    ...state.entries,
    [key]: buildSurfaceEntry({
      surface,
      workspaceId: workspaceId || state.entries[key]?.workspaceId || "",
      mode: "floating",
      floating: { ...clamped, zIndex: state.nextZIndex },
      edgeAnchor: null,
      updatedAt: nextTimestamp(now),
    }),
  };
  const compacted = compactFloatingZIndices(nextEntries, state.nextZIndex + 1);
  return {
    ...state,
    entries: compacted.entries,
    zones: nextZones,
    zonesByWorkspace: syncActiveZonesIntoMap(state, nextZones),
    nextZIndex: compacted.nextZIndex,
  };
}

export function bringSurfaceFloatingToFront(
  state: SurfaceWindowState,
  surface: SurfaceRef,
): SurfaceWindowState {
  const key = surfaceKey(surface);
  const existing = state.entries[key];
  if (!existing || existing.mode !== "floating") return state;
  const hasHigherOrEqualPeer = Object.entries(state.entries).some(
    ([entryKey, entry]) =>
      entry.mode === "floating" &&
      entryKey !== key &&
      entry.floating.zIndex >= existing.floating.zIndex,
  );
  if (!hasHigherOrEqualPeer) return state;
  const nextEntries: Record<string, SurfaceWindowEntry> = {
    ...state.entries,
    [key]: {
      ...existing,
      floating: { ...existing.floating, zIndex: state.nextZIndex },
      updatedAt: nextTimestamp(),
    },
  };
  const compacted = compactFloatingZIndices(nextEntries, state.nextZIndex + 1);
  return {
    ...state,
    entries: compacted.entries,
    nextZIndex: compacted.nextZIndex,
  };
}

export function setDetachedSurfaceBounds(
  state: SurfaceWindowState,
  surface: SurfaceRef,
  bounds: DetachedSurfaceBounds,
): SurfaceWindowState {
  if (!surfaceSupportsDetachedWindow(surface.kind)) return state;
  const key = surfaceKey(surface);
  const existing = state.detachedBounds[key];
  const nextBounds: DetachedSurfaceBounds = {
    x: bounds.x !== undefined && Number.isFinite(bounds.x) ? Math.round(bounds.x) : existing?.x,
    y: bounds.y !== undefined && Number.isFinite(bounds.y) ? Math.round(bounds.y) : existing?.y,
    width:
      bounds.width !== undefined && Number.isFinite(bounds.width) && bounds.width > 0
        ? Math.round(bounds.width)
        : existing?.width,
    height:
      bounds.height !== undefined && Number.isFinite(bounds.height) && bounds.height > 0
        ? Math.round(bounds.height)
        : existing?.height,
  };
  if (
    existing &&
    existing.x === nextBounds.x &&
    existing.y === nextBounds.y &&
    existing.width === nextBounds.width &&
    existing.height === nextBounds.height
  ) {
    return state;
  }
  // Keep the most recently set bounds only, like the remembered detached-app list.
  const { [key]: _previous, ...others } = state.detachedBounds;
  const kept = Object.entries(others).slice(-(MAX_DETACHED_BOUNDS - 1));
  return { ...state, detachedBounds: { ...Object.fromEntries(kept), [key]: nextBounds } };
}

export function removeSurfaceWindow(
  state: SurfaceWindowState,
  surface: SurfaceRef,
): SurfaceWindowState {
  const key = surfaceKey(surface);
  const { zones: nextZones, removedFrom } = removeKeyFromZones(state.zones, key);
  if (!(key in state.entries) && !removedFrom) return state;
  const nextEntries = { ...state.entries };
  delete nextEntries[key];
  const nextByWs: Record<string, DockZonesMap> = {};
  for (const [wsId, wsZones] of Object.entries(state.zonesByWorkspace)) {
    nextByWs[wsId] = removeKeyFromZones(wsZones, key).zones;
  }
  nextByWs[workspaceSlotKey(state.activeWorkspaceId)] = nextZones;
  return {
    ...state,
    entries: nextEntries,
    zones: nextZones,
    zonesByWorkspace: nextByWs,
  };
}

export function setSurfaceWorkspace(
  state: SurfaceWindowState,
  surface: SurfaceRef,
  workspaceId: string,
): SurfaceWindowState {
  if (!workspaceId) return state;
  const key = surfaceKey(surface);
  const existing = state.entries[key];
  if (!existing || existing.workspaceId === workspaceId) return state;
  return {
    ...state,
    entries: {
      ...state.entries,
      [key]: { ...existing, workspaceId, updatedAt: nextTimestamp() },
    },
  };
}

export function pruneKeysFromZonesMap(zones: DockZonesMap, removed: ReadonlySet<string>): DockZonesMap {
  let next: DockZonesMap | null = null;
  for (const zone of DOCK_ZONES) {
    const z = zones[zone];
    if (!z.order.some((k) => removed.has(k))) continue;
    if (!next) next = cloneDockZones(zones);
    const pruned = removeDockedKeys(z.order, z.ratios, removed);
    next[zone] = {
      ...next[zone],
      order: pruned.order,
      ratios: pruned.ratios,
      hidden: z.hidden.filter((k) => !removed.has(k)),
    };
  }
  let split = zones.split;
  for (const key of removed) split = removeSplitLeaf(split, key);
  if (split !== zones.split) next = { ...(next ?? zones), split };
  return next ?? zones;
}

export function pruneClosedSurfaceWindows(
  state: SurfaceWindowState,
  kind: SurfaceKind,
  workspaceId: string,
  activeSurfaceIds: ReadonlySet<string> | readonly string[],
): SurfaceWindowState {
  const activeSet = activeSurfaceIds instanceof Set ? activeSurfaceIds : new Set(activeSurfaceIds);
  const removed = new Set<string>();
  const nextEntries: Record<string, SurfaceWindowEntry> = {};
  for (const [key, entry] of Object.entries(state.entries)) {
    if (
      entry.surfaceKind === kind &&
      entry.workspaceId === workspaceId &&
      !activeSet.has(entry.surfaceId)
    ) {
      removed.add(key);
      continue;
    }
    nextEntries[key] = entry;
  }
  if (removed.size === 0) return state;
  const nextZones = pruneKeysFromZonesMap(state.zones, removed);
  const nextByWs: Record<string, DockZonesMap> = {};
  for (const [wsId, wsZones] of Object.entries(state.zonesByWorkspace)) {
    nextByWs[wsId] = pruneKeysFromZonesMap(wsZones, removed);
  }
  nextByWs[workspaceSlotKey(state.activeWorkspaceId)] = nextZones;
  return {
    ...state,
    entries: nextEntries,
    zones: nextZones,
    zonesByWorkspace: nextByWs,
  };
}

export function canPruneWorkspaceSurfaces(input: {
  loaded: boolean;
  loading: boolean;
  activeSurfaceIds: readonly string[];
  restoredSurfaceIds: ReadonlySet<string>;
  hasPruneGateOpened: boolean;
}): { allowed: boolean; nextGateOpen: boolean } {
  if (!input.loaded || input.loading) {
    return { allowed: false, nextGateOpen: input.hasPruneGateOpened };
  }
  if (input.hasPruneGateOpened) {
    return { allowed: true, nextGateOpen: true };
  }
  if (input.activeSurfaceIds.length === 0) {
    return { allowed: false, nextGateOpen: false };
  }
  if (input.restoredSurfaceIds.size > 0) {
    const includesRestored = input.activeSurfaceIds.some((id) => input.restoredSurfaceIds.has(id));
    return { allowed: includesRestored, nextGateOpen: includesRestored };
  }
  return { allowed: true, nextGateOpen: true };
}

export function clampAllWindowGeometry(
  state: SurfaceWindowState,
  viewport: ViewportSize,
  shellRect?: ShellBounds,
): SurfaceWindowState {
  // Never overwrite saved zone sizes on viewport resize (Iris §2). Only clamp floating rects.
  let changed = false;
  const nextEntries: Record<string, SurfaceWindowEntry> = {};
  for (const [key, entry] of Object.entries(state.entries)) {
    const clamped = clampFloatingRectForAnchor(
      entry.floating,
      entry.mode === "floating" ? entry.edgeAnchor : null,
      viewport,
      shellRect,
    );
    if (
      clamped.x !== entry.floating.x ||
      clamped.y !== entry.floating.y ||
      clamped.width !== entry.floating.width ||
      clamped.height !== entry.floating.height
    ) {
      changed = true;
      nextEntries[key] = { ...entry, floating: { ...entry.floating, ...clamped } };
    } else {
      nextEntries[key] = entry;
    }
  }
  if (!changed) return state;
  return { ...state, entries: nextEntries };
}
