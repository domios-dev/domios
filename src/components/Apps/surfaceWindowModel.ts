import {
  clampFloatingRect,
  clampFloatingRectForAnchor,
  clampSplitWidth,
  computeFlushFloatingRect,
  DEFAULT_SPLIT_WIDTH,
  DEFAULT_VIEWPORT,
  defaultFloatingRect,
  equalDockedRatios,
  FLOATING_BASE_Z_INDEX,
  FLOATING_MAX_Z_INDEX,
  isStickyEdgeAnchor,
  MAX_DOCKED_RIGHT_SURFACES,
  MAX_PERSISTED_SURFACE_LAYOUTS,
  normalizeDockedRatios,
  removeDockedKeys,
  removeRatioAt,
  resizeDockedStackRatios,
  shellBoundsFromViewport,
  type DetachedSurfaceBounds,
  type FloatingSurfaceRect,
  type FloatingWindowState,
  type ShellBounds,
  type StickyEdgeAnchor,
  type ViewportSize,
} from "./surfaceWindowGeometry";

export * from "./surfaceWindowGeometry";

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
  floating: FloatingWindowState;
  edgeAnchor: StickyEdgeAnchor | null;
  updatedAt: number;
}

export type WorkspaceAppWindowEntry = SurfaceWindowEntry;

export interface PersistedDockedSurfaceItem {
  surfaceKind?: SurfaceKind;
  surfaceId?: string;
  appId?: string;
  workspaceId: string;
}

export interface PersistedDockedStack {
  order: PersistedDockedSurfaceItem[];
  ratios?: number[];
}

export interface PersistedSurfaceWindowEntry {
  surfaceKind: SurfaceKind;
  surfaceId: string;
  appId?: string;
  workspaceId: string;
  mode: SurfaceWindowMode;
  floating: FloatingSurfaceRect;
  edgeAnchor: StickyEdgeAnchor | null;
  updatedAt: number;
}

export type PersistedAppWindowEntry = PersistedSurfaceWindowEntry;

export interface PersistedWindowLayout {
  entries: PersistedSurfaceWindowEntry[];
}

export interface SurfaceWindowState {
  entries: Record<string, SurfaceWindowEntry>;
  dockedRightOrder: string[];
  dockedRightRatios: number[];
  detachedBounds: Record<string, DetachedSurfaceBounds>;
  splitWidth: number;
  nextZIndex: number;
}

export type WorkspaceAppWindowState = SurfaceWindowState;

const TAB_SURFACE_KEY_PREFIX = "tab:";
const VALID_SURFACE_KINDS = new Set<string>(["app", "tab"]);
const VALID_WINDOW_MODES = new Set<string>(["full", "docked", "floating", "detached"]);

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
  floating: FloatingWindowState;
  edgeAnchor: StickyEdgeAnchor | null;
  updatedAt: number;
}): SurfaceWindowEntry {
  const entry: SurfaceWindowEntry = {
    surfaceKind: input.surface.kind,
    surfaceId: input.surface.id,
    workspaceId: input.workspaceId,
    mode: input.mode,
    floating: input.floating,
    edgeAnchor: input.edgeAnchor,
    updatedAt: input.updatedAt,
  };
  if (input.surface.kind === "app") {
    entry.appId = input.surface.id;
  }
  return entry;
}

function resolvePersistedSurfaceRef(candidate: Record<string, unknown>): SurfaceRef | null {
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

export function parsePersistedDockedStack(raw: unknown): PersistedDockedStack | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.order)) return null;
  const order: PersistedDockedSurfaceItem[] = [];
  const seen = new Set<string>();
  for (const item of obj.order) {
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
    if (surface.kind === "app") {
      persistedItem.appId = surface.id;
    }
    order.push(persistedItem);
    if (order.length >= MAX_DOCKED_RIGHT_SURFACES) break;
  }
  const ratios = Array.isArray(obj.ratios)
    ? obj.ratios.filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0)
    : undefined;
  return { order, ratios };
}

export function serializePersistedDockedStack(state: SurfaceWindowState): PersistedDockedStack {
  return {
    order: state.dockedRightOrder.map((key) => {
      const entry = state.entries[key];
      const surface = entry
        ? { kind: entry.surfaceKind, id: entry.surfaceId }
        : parseSurfaceKey(key);
      const item: PersistedDockedSurfaceItem = {
        surfaceKind: surface.kind,
        surfaceId: surface.id,
        workspaceId: entry?.workspaceId ?? "",
      };
      if (surface.kind === "app") {
        item.appId = surface.id;
      }
      return item;
    }),
    ratios: state.dockedRightRatios.map((value) => Number(value.toFixed(4))),
  };
}

export function parsePersistedWindowLayout(raw: unknown): PersistedWindowLayout | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.entries)) return null;
  const deduped = new Map<string, PersistedSurfaceWindowEntry>();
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
    const updatedAt =
      typeof candidate.updatedAt === "number" && Number.isFinite(candidate.updatedAt)
        ? candidate.updatedAt
        : 0;
    const entry: PersistedSurfaceWindowEntry = {
      surfaceKind: surface.kind,
      surfaceId: surface.id,
      workspaceId: typeof candidate.workspaceId === "string" ? candidate.workspaceId : "",
      mode,
      floating: {
        x: Math.round(f.x),
        y: Math.round(f.y),
        width: Math.round(f.width),
        height: Math.round(f.height),
      },
      edgeAnchor,
      updatedAt,
    };
    if (surface.kind === "app") {
      entry.appId = surface.id;
    }
    const key = surfaceKey(surface);
    const existing = deduped.get(key);
    if (!existing || entry.updatedAt >= existing.updatedAt) {
      deduped.set(key, entry);
    }
  }
  const entries = Array.from(deduped.values())
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_PERSISTED_SURFACE_LAYOUTS);
  return { entries };
}

export function serializePersistedWindowLayout(state: SurfaceWindowState): PersistedWindowLayout {
  const entries: PersistedSurfaceWindowEntry[] = Object.values(state.entries)
    .map((entry) => {
      const persisted: PersistedSurfaceWindowEntry = {
        surfaceKind: entry.surfaceKind,
        surfaceId: entry.surfaceId,
        workspaceId: entry.workspaceId,
        mode: entry.mode,
        floating: {
          x: Math.round(entry.floating.x),
          y: Math.round(entry.floating.y),
          width: Math.round(entry.floating.width),
          height: Math.round(entry.floating.height),
        },
        edgeAnchor: entry.edgeAnchor,
        updatedAt: entry.updatedAt,
      };
      if (entry.surfaceKind === "app") {
        persisted.appId = entry.surfaceId;
      }
      return persisted;
    })
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_PERSISTED_SURFACE_LAYOUTS);
  return { entries };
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
    nextEntries[key] = {
      ...item,
      floating: { ...item.floating, zIndex: z },
    };
    z += 1;
  }
  return { entries: nextEntries, nextZIndex: z };
}

function countFloating(
  entries: Record<string, SurfaceWindowEntry>,
  excludeKey?: string,
): number {
  let count = 0;
  for (const [key, entry] of Object.entries(entries)) {
    if (entry.mode === "floating" && key !== excludeKey) count += 1;
  }
  return count;
}

export function createInitialWindowState(
  splitWidth = DEFAULT_SPLIT_WIDTH,
  persistedDocked?: PersistedDockedStack | null,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
  persistedLayout?: PersistedWindowLayout | null,
  shellRect?: ShellBounds,
): SurfaceWindowState {
  const entries: Record<string, SurfaceWindowEntry> = {};
  const dockedRightOrder: string[] = [];
  let nextZIndex = FLOATING_BASE_Z_INDEX;

  if (persistedLayout?.entries) {
    const ordered = [...persistedLayout.entries]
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
        floating: {
          ...clampedRect,
          zIndex,
        },
        edgeAnchor,
        updatedAt: item.updatedAt,
      });
    }
  }

  if (persistedDocked?.order) {
    const seen = new Set<string>();
    for (const item of persistedDocked.order) {
      if (!item || typeof item !== "object") continue;
      const surface = resolvePersistedSurfaceRef(item as unknown as Record<string, unknown>);
      if (!surface) continue;
      const key = surfaceKey(surface);
      if (seen.has(key)) continue;
      if (dockedRightOrder.length >= MAX_DOCKED_RIGHT_SURFACES) break;
      seen.add(key);
      dockedRightOrder.push(key);
      const existing = entries[key];
      entries[key] = buildSurfaceEntry({
        surface,
        workspaceId:
          typeof item.workspaceId === "string" && item.workspaceId
            ? item.workspaceId
            : existing?.workspaceId ?? "",
        mode: "docked",
        floating: existing
          ? { ...clampFloatingRect(existing.floating, viewport), zIndex: FLOATING_BASE_Z_INDEX }
          : {
              ...defaultFloatingRect(viewport, 0),
              zIndex: FLOATING_BASE_Z_INDEX,
            },
        edgeAnchor: null,
        updatedAt: existing?.updatedAt ?? 0,
      });
    }
  }

  for (const [key, entry] of Object.entries(entries)) {
    if (entry.mode !== "docked") continue;
    if (dockedRightOrder.includes(key)) continue;
    if (dockedRightOrder.length < MAX_DOCKED_RIGHT_SURFACES) {
      dockedRightOrder.push(key);
    } else {
      entries[key] = { ...entry, mode: "full" };
    }
  }

  const dockedRightRatios = normalizeDockedRatios(
    persistedDocked?.ratios ?? [],
    dockedRightOrder.length,
    viewport.height,
  );

  const compacted = compactFloatingZIndices(entries, nextZIndex);

  return {
    entries: compacted.entries,
    dockedRightOrder,
    dockedRightRatios,
    detachedBounds: {},
    splitWidth: clampSplitWidth(splitWidth, viewport.width),
    nextZIndex: compacted.nextZIndex,
  };
}

export function dockSurfaceRight(
  state: SurfaceWindowState,
  surface: SurfaceRef,
  workspaceId: string,
  position?: DockRightPosition,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
): SurfaceWindowState {
  const key = surfaceKey(surface);
  const existing = state.entries[key];
  const nextEntries: Record<string, SurfaceWindowEntry> = { ...state.entries };
  const baseFloating = existing
    ? clampFloatingRect(existing.floating, viewport)
    : defaultFloatingRect(viewport, countFloating(nextEntries, key));
  nextEntries[key] = buildSurfaceEntry({
    surface,
    workspaceId,
    mode: "docked",
    floating: {
      ...baseFloating,
      zIndex: existing?.floating.zIndex ?? FLOATING_BASE_Z_INDEX,
    },
    edgeAnchor: null,
    updatedAt: nextTimestamp(),
  });

  const currentOrder = [...state.dockedRightOrder];
  const currentRatios = normalizeDockedRatios(
    state.dockedRightRatios,
    currentOrder.length,
    viewport.height,
  );
  const existingIndex = currentOrder.indexOf(key);

  let nextOrder: string[];
  let nextRatios: number[];

  if (existingIndex >= 0) {
    if (position === "top" && existingIndex !== 0) {
      const movedRatio = currentRatios[existingIndex];
      nextOrder = [key, ...currentOrder.filter((id) => id !== key)];
      nextRatios = [movedRatio, ...currentRatios.filter((_, idx) => idx !== existingIndex)];
    } else if (position === "bottom" && existingIndex !== currentOrder.length - 1) {
      const movedRatio = currentRatios[existingIndex];
      nextOrder = [...currentOrder.filter((id) => id !== key), key];
      nextRatios = [...currentRatios.filter((_, idx) => idx !== existingIndex), movedRatio];
    } else {
      nextOrder = currentOrder;
      nextRatios = currentRatios;
    }
  } else {
    const placement: DockRightPosition = position ?? "bottom";
    if (currentOrder.length < MAX_DOCKED_RIGHT_SURFACES) {
      nextOrder = placement === "top" ? [key, ...currentOrder] : [...currentOrder, key];
      nextRatios = equalDockedRatios(nextOrder.length);
    } else {
      const evictedKey = currentOrder[currentOrder.length - 1];
      if (evictedKey && nextEntries[evictedKey]) {
        nextEntries[evictedKey] = {
          ...nextEntries[evictedKey],
          mode: "full",
        };
      }
      const kept = currentOrder.slice(0, MAX_DOCKED_RIGHT_SURFACES - 1);
      nextOrder = placement === "top" ? [key, ...kept] : [...kept, key];
      nextRatios = normalizeDockedRatios(currentRatios, MAX_DOCKED_RIGHT_SURFACES, viewport.height);
    }
  }

  return {
    ...state,
    entries: nextEntries,
    dockedRightOrder: nextOrder,
    dockedRightRatios: normalizeDockedRatios(nextRatios, nextOrder.length, viewport.height),
  };
}

export function moveDockedSurfaceRight(
  state: SurfaceWindowState,
  surface: SurfaceRef,
  direction: DockMoveDirection,
): SurfaceWindowState {
  const key = surfaceKey(surface);
  const index = state.dockedRightOrder.indexOf(key);
  if (index < 0) return state;
  const targetIndex = direction === "up" ? index - 1 : index + 1;
  if (targetIndex < 0 || targetIndex >= state.dockedRightOrder.length) return state;

  const nextOrder = [...state.dockedRightOrder];
  [nextOrder[index], nextOrder[targetIndex]] = [nextOrder[targetIndex], nextOrder[index]];

  const alignedRatios = normalizeDockedRatios(state.dockedRightRatios, nextOrder.length);
  [alignedRatios[index], alignedRatios[targetIndex]] = [
    alignedRatios[targetIndex],
    alignedRatios[index],
  ];

  return {
    ...state,
    dockedRightOrder: nextOrder,
    dockedRightRatios: alignedRatios,
  };
}

export function setDockedRightRatios(
  state: SurfaceWindowState,
  ratios: readonly number[],
  stackHeight = DEFAULT_VIEWPORT.height,
): SurfaceWindowState {
  const count = state.dockedRightOrder.length;
  const normalized = normalizeDockedRatios(ratios, count, stackHeight);
  if (
    normalized.length === state.dockedRightRatios.length &&
    normalized.every((value, idx) => Math.abs(value - state.dockedRightRatios[idx]) < 1e-6)
  ) {
    return state;
  }
  return {
    ...state,
    dockedRightRatios: normalized,
  };
}

export function resizeDockedStackDivider(
  state: SurfaceWindowState,
  dividerIndex: number,
  deltaPx: number,
  stackHeight = DEFAULT_VIEWPORT.height,
): SurfaceWindowState {
  if (state.dockedRightOrder.length < 2) return state;
  const nextRatios = resizeDockedStackRatios(
    state.dockedRightRatios,
    dividerIndex,
    deltaPx,
    stackHeight,
  );
  return setDockedRightRatios(state, nextRatios, stackHeight);
}

export function setSurfaceWindowMode(
  state: SurfaceWindowState,
  surface: SurfaceRef,
  workspaceId: string,
  mode: SurfaceWindowMode,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
): SurfaceWindowState {
  if (mode === "detached" && !surfaceSupportsDetachedWindow(surface.kind)) {
    return state;
  }
  if (mode === "docked") {
    return dockSurfaceRight(state, surface, workspaceId, undefined, viewport);
  }

  const key = surfaceKey(surface);
  const existing = state.entries[key];
  const nextEntries: Record<string, SurfaceWindowEntry> = { ...state.entries };
  let nextZIndex = state.nextZIndex;

  const dockedIdx = state.dockedRightOrder.indexOf(key);
  const nextDockedOrder =
    dockedIdx >= 0
      ? state.dockedRightOrder.filter((id) => id !== key)
      : state.dockedRightOrder;
  const nextDockedRatios =
    dockedIdx >= 0
      ? removeRatioAt(state.dockedRightRatios, dockedIdx, nextDockedOrder.length, viewport.height)
      : state.dockedRightRatios;

  const baseRect = existing
    ? clampFloatingRect(existing.floating, viewport)
    : defaultFloatingRect(viewport, countFloating(nextEntries, key));

  if (mode === "floating") {
    nextEntries[key] = buildSurfaceEntry({
      surface,
      workspaceId,
      mode: "floating",
      floating: {
        ...baseRect,
        zIndex: nextZIndex,
      },
      edgeAnchor: existing?.mode === "floating" ? existing.edgeAnchor : null,
      updatedAt: nextTimestamp(),
    });
    nextZIndex += 1;
  } else {
    nextEntries[key] = buildSurfaceEntry({
      surface,
      workspaceId,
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
    dockedRightOrder: nextDockedOrder,
    dockedRightRatios: nextDockedRatios,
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
        floating: {
          ...existing.floating,
          ...clamped,
        },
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
  const dockedIdx = state.dockedRightOrder.indexOf(key);
  const nextDockedOrder =
    dockedIdx >= 0
      ? state.dockedRightOrder.filter((id) => id !== key)
      : state.dockedRightOrder;
  const nextDockedRatios =
    dockedIdx >= 0
      ? removeRatioAt(state.dockedRightRatios, dockedIdx, nextDockedOrder.length, viewport.height)
      : state.dockedRightRatios;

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
      floating: {
        ...flush,
        zIndex: state.nextZIndex,
      },
      edgeAnchor: anchor,
      updatedAt: nextTimestamp(now),
    }),
  };
  const compacted = compactFloatingZIndices(nextEntries, state.nextZIndex + 1);
  return {
    ...state,
    entries: compacted.entries,
    dockedRightOrder: nextDockedOrder,
    dockedRightRatios: nextDockedRatios,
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
  const dockedIdx = state.dockedRightOrder.indexOf(key);
  const nextDockedOrder =
    dockedIdx >= 0
      ? state.dockedRightOrder.filter((id) => id !== key)
      : state.dockedRightOrder;
  const nextDockedRatios =
    dockedIdx >= 0
      ? removeRatioAt(state.dockedRightRatios, dockedIdx, nextDockedOrder.length, viewport.height)
      : state.dockedRightRatios;

  const clamped = clampFloatingRect(rect, viewport);
  const nextEntries: Record<string, SurfaceWindowEntry> = {
    ...state.entries,
    [key]: buildSurfaceEntry({
      surface,
      workspaceId: workspaceId || state.entries[key]?.workspaceId || "",
      mode: "floating",
      floating: {
        ...clamped,
        zIndex: state.nextZIndex,
      },
      edgeAnchor: null,
      updatedAt: nextTimestamp(now),
    }),
  };
  const compacted = compactFloatingZIndices(nextEntries, state.nextZIndex + 1);
  return {
    ...state,
    entries: compacted.entries,
    dockedRightOrder: nextDockedOrder,
    dockedRightRatios: nextDockedRatios,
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
      floating: {
        ...existing.floating,
        zIndex: state.nextZIndex,
      },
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
  return {
    ...state,
    detachedBounds: {
      ...state.detachedBounds,
      [key]: nextBounds,
    },
  };
}

export function setSplitWidth(
  state: SurfaceWindowState,
  width: number,
  viewportWidth: number,
): SurfaceWindowState {
  const clamped = clampSplitWidth(width, viewportWidth);
  if (clamped === state.splitWidth) return state;
  return {
    ...state,
    splitWidth: clamped,
  };
}

export function removeSurfaceWindow(
  state: SurfaceWindowState,
  surface: SurfaceRef,
): SurfaceWindowState {
  const key = surfaceKey(surface);
  const dockedIdx = state.dockedRightOrder.indexOf(key);
  if (!(key in state.entries) && dockedIdx < 0) return state;
  const nextEntries = { ...state.entries };
  delete nextEntries[key];
  const nextDockedOrder =
    dockedIdx >= 0
      ? state.dockedRightOrder.filter((id) => id !== key)
      : state.dockedRightOrder;
  const nextDockedRatios =
    dockedIdx >= 0
      ? removeRatioAt(state.dockedRightRatios, dockedIdx, nextDockedOrder.length)
      : state.dockedRightRatios;
  return {
    ...state,
    entries: nextEntries,
    dockedRightOrder: nextDockedOrder,
    dockedRightRatios: nextDockedRatios,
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
      [key]: {
        ...existing,
        workspaceId,
        updatedAt: nextTimestamp(),
      },
    },
  };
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
  const nextDocked = removeDockedKeys(state.dockedRightOrder, state.dockedRightRatios, removed);
  return {
    ...state,
    entries: nextEntries,
    dockedRightOrder: nextDocked.order,
    dockedRightRatios: nextDocked.ratios,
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
  const nextSplit = clampSplitWidth(state.splitWidth, shellRect?.width ?? viewport.width);
  const nextRatios = normalizeDockedRatios(
    state.dockedRightRatios,
    state.dockedRightOrder.length,
    shellRect?.height ?? viewport.height,
  );
  const ratiosChanged =
    nextRatios.length !== state.dockedRightRatios.length ||
    nextRatios.some((value, idx) => Math.abs(value - state.dockedRightRatios[idx]) > 1e-6);
  let changed = nextSplit !== state.splitWidth || ratiosChanged;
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
      nextEntries[key] = {
        ...entry,
        floating: { ...entry.floating, ...clamped },
      };
    } else {
      nextEntries[key] = entry;
    }
  }
  if (!changed) return state;
  return {
    ...state,
    splitWidth: nextSplit,
    dockedRightRatios: nextRatios,
    entries: nextEntries,
  };
}
