export type WorkspaceAppWindowMode = "full" | "docked" | "floating" | "detached";
export type DockRightPosition = "top" | "bottom";
export type DockMoveDirection = "up" | "down";

export interface DetachedAppBounds {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

export interface FloatingAppRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FloatingWindowState extends FloatingAppRect {
  zIndex: number;
}

export interface WorkspaceAppWindowEntry {
  appId: string;
  workspaceId: string;
  mode: WorkspaceAppWindowMode;
  floating: FloatingWindowState;
}

export interface ViewportSize {
  width: number;
  height: number;
}

export interface PersistedDockedStack {
  order: Array<{ appId: string; workspaceId: string }>;
  ratios?: number[];
}

export interface WorkspaceAppWindowState {
  entries: Record<string, WorkspaceAppWindowEntry>;
  dockedRightOrder: string[];
  dockedRightRatios: number[];
  detachedBounds: Record<string, DetachedAppBounds>;
  splitWidth: number;
  nextZIndex: number;
}

export const MAX_DOCKED_RIGHT_APPS = 3;
export const MIN_DOCKED_PANE_HEIGHT = 140;
export const DOCKED_STACK_DIVIDER_HEIGHT = 5;

export const MIN_FLOATING_WIDTH = 320;
export const MIN_FLOATING_HEIGHT = 240;
export const DEFAULT_FLOATING_WIDTH = 460;
export const DEFAULT_FLOATING_HEIGHT = 400;
export const FLOATING_VIEWPORT_MARGIN = 8;
export const FLOATING_HEADER_HEIGHT = 34;
export const FLOATING_BASE_Z_INDEX = 45;
export const FLOATING_MAX_Z_INDEX = 54;
export const RIGHT_DOCK_SNAP_EDGE_PX = 72;

export const MIN_SPLIT_WIDTH = 320;
export const MAX_SPLIT_WIDTH = 720;
export const MAX_SPLIT_VIEWPORT_RATIO = 0.6;
export const DEFAULT_SPLIT_WIDTH = 440;
export const SPLIT_DIVIDER_WIDTH = 5;

export const DEFAULT_VIEWPORT: ViewportSize = { width: 1280, height: 800 };

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

export function equalDockedRatios(count: number): number[] {
  if (count <= 0) return [];
  if (count === 1) return [1];
  const share = 1 / count;
  const result = Array.from({ length: count }, () => share);
  const prefixSum = share * (count - 1);
  result[count - 1] = Math.max(0, 1 - prefixSum);
  return result;
}

export function minDockedRatioForHeight(count: number, stackHeight: number): number {
  if (count <= 1) return 1;
  const safeHeight = Math.max(1, finiteOr(stackHeight, DEFAULT_VIEWPORT.height));
  const usableHeight = Math.max(1, safeHeight - (count - 1) * DOCKED_STACK_DIVIDER_HEIGHT);
  return Math.min(1 / count, MIN_DOCKED_PANE_HEIGHT / usableHeight);
}

export function normalizeDockedRatios(
  ratios: readonly number[],
  count: number,
  stackHeight = DEFAULT_VIEWPORT.height,
): number[] {
  if (count <= 0) return [];
  if (count === 1) return [1];

  const valid =
    ratios.length === count &&
    ratios.every((value) => typeof value === "number" && Number.isFinite(value) && value > 0);
  const raw = valid ? [...ratios] : equalDockedRatios(count);
  const sum = raw.reduce((acc, value) => acc + value, 0);
  const normalized = sum > 0 ? raw.map((value) => value / sum) : equalDockedRatios(count);

  const minRatio = minDockedRatioForHeight(count, stackHeight);
  const locked = new Array<boolean>(count).fill(false);
  const result = [...normalized];

  for (let pass = 0; pass < count; pass += 1) {
    let lockedTotal = 0;
    let newlyLocked = false;
    for (let i = 0; i < count; i += 1) {
      if (locked[i]) {
        lockedTotal += result[i];
      } else if (result[i] < minRatio) {
        result[i] = minRatio;
        locked[i] = true;
        lockedTotal += minRatio;
        newlyLocked = true;
      }
    }
    const remainingBudget = Math.max(0, 1 - lockedTotal);
    let freeSum = 0;
    for (let i = 0; i < count; i += 1) {
      if (!locked[i]) freeSum += result[i];
    }
    if (freeSum > 0) {
      const scale = remainingBudget / freeSum;
      for (let i = 0; i < count; i += 1) {
        if (!locked[i]) result[i] *= scale;
      }
    }
    if (!newlyLocked) break;
  }

  const total = result.reduce((acc, value) => acc + value, 0);
  if (total > 0 && Math.abs(total - 1) > 1e-9) {
    return result.map((value) => value / total);
  }
  return result;
}

export function resizeDockedStackRatios(
  ratios: readonly number[],
  dividerIndex: number,
  deltaPx: number,
  stackHeight: number,
): number[] {
  const count = ratios.length;
  if (count < 2 || dividerIndex < 0 || dividerIndex >= count - 1) {
    return normalizeDockedRatios(ratios, count, stackHeight);
  }
  const base = normalizeDockedRatios(ratios, count, stackHeight);
  const safeHeight = Math.max(1, finiteOr(stackHeight, DEFAULT_VIEWPORT.height));
  const usableHeight = Math.max(1, safeHeight - (count - 1) * DOCKED_STACK_DIVIDER_HEIGHT);
  const minRatio = minDockedRatioForHeight(count, safeHeight);
  const deltaRatio = finiteOr(deltaPx, 0) / usableHeight;

  const pairTotal = base[dividerIndex] + base[dividerIndex + 1];
  const minFirst = Math.min(pairTotal / 2, minRatio);
  const maxFirst = Math.max(minFirst, pairTotal - minRatio);
  const nextFirst = Math.max(minFirst, Math.min(maxFirst, base[dividerIndex] + deltaRatio));
  const nextSecond = pairTotal - nextFirst;

  const next = [...base];
  next[dividerIndex] = nextFirst;
  next[dividerIndex + 1] = nextSecond;
  return next;
}

function removeRatioAt(
  ratios: readonly number[],
  removedIndex: number,
  nextCount: number,
  stackHeight = DEFAULT_VIEWPORT.height,
): number[] {
  if (nextCount <= 0) return [];
  if (nextCount === 1) return [1];
  if (ratios.length === nextCount + 1 && removedIndex >= 0 && removedIndex < ratios.length) {
    const kept = ratios.filter((_, idx) => idx !== removedIndex);
    return normalizeDockedRatios(kept, nextCount, stackHeight);
  }
  return equalDockedRatios(nextCount);
}

function removeDockedIds(
  order: readonly string[],
  ratios: readonly number[],
  removedIds: ReadonlySet<string>,
  stackHeight = DEFAULT_VIEWPORT.height,
): { order: string[]; ratios: number[] } {
  const nextOrder: string[] = [];
  const nextRatios: number[] = [];
  const aligned = ratios.length === order.length;
  for (let i = 0; i < order.length; i += 1) {
    const id = order[i];
    if (removedIds.has(id)) continue;
    nextOrder.push(id);
    if (aligned) nextRatios.push(ratios[i]);
  }
  return {
    order: nextOrder,
    ratios: normalizeDockedRatios(
      aligned ? nextRatios : equalDockedRatios(nextOrder.length),
      nextOrder.length,
      stackHeight,
    ),
  };
}

export function clampFloatingRect(
  rect: FloatingAppRect,
  viewport: ViewportSize,
): FloatingAppRect {
  const vw = Math.max(MIN_FLOATING_WIDTH, Math.round(finiteOr(viewport.width, DEFAULT_VIEWPORT.width)));
  const vh = Math.max(MIN_FLOATING_HEIGHT, Math.round(finiteOr(viewport.height, DEFAULT_VIEWPORT.height)));
  const margin = FLOATING_VIEWPORT_MARGIN;

  const maxW = Math.max(MIN_FLOATING_WIDTH, vw - margin * 2);
  const maxH = Math.max(MIN_FLOATING_HEIGHT, vh - margin * 2);
  const width = Math.max(
    MIN_FLOATING_WIDTH,
    Math.min(maxW, Math.round(finiteOr(rect.width, DEFAULT_FLOATING_WIDTH))),
  );
  const height = Math.max(
    MIN_FLOATING_HEIGHT,
    Math.min(maxH, Math.round(finiteOr(rect.height, DEFAULT_FLOATING_HEIGHT))),
  );

  const maxX = Math.max(margin, vw - width - margin);
  const maxY = Math.max(margin, vh - Math.max(FLOATING_HEADER_HEIGHT, height) - margin);
  const x = Math.max(margin, Math.min(maxX, Math.round(finiteOr(rect.x, margin))));
  const y = Math.max(margin, Math.min(maxY, Math.round(finiteOr(rect.y, margin))));

  return { x, y, width, height };
}

export function shouldSnapToRightDock(pointerX: number, viewportWidth: number): boolean {
  if (!Number.isFinite(pointerX) || !Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return false;
  }
  return pointerX >= viewportWidth - RIGHT_DOCK_SNAP_EDGE_PX;
}

export function clampSplitWidth(width: number, viewportWidth: number): number {
  const safeWidth = finiteOr(width, DEFAULT_SPLIT_WIDTH);
  const maxByViewport =
    Number.isFinite(viewportWidth) && viewportWidth > 0
      ? Math.floor(viewportWidth * MAX_SPLIT_VIEWPORT_RATIO)
      : MAX_SPLIT_WIDTH;
  const upperBound = Math.max(MIN_SPLIT_WIDTH, Math.min(MAX_SPLIT_WIDTH, maxByViewport));
  return Math.max(MIN_SPLIT_WIDTH, Math.min(upperBound, Math.round(safeWidth)));
}

export function defaultFloatingRect(
  viewport: ViewportSize,
  existingFloatingCount = 0,
): FloatingAppRect {
  const vw = Math.max(MIN_FLOATING_WIDTH, Math.round(finiteOr(viewport.width, DEFAULT_VIEWPORT.width)));
  const step = (existingFloatingCount % 5) * 28;
  const x = vw - DEFAULT_FLOATING_WIDTH - 48 - step;
  const y = 56 + step;
  return clampFloatingRect(
    { x, y, width: DEFAULT_FLOATING_WIDTH, height: DEFAULT_FLOATING_HEIGHT },
    viewport,
  );
}

export function createInitialWindowState(
  splitWidth = DEFAULT_SPLIT_WIDTH,
  persistedDocked?: PersistedDockedStack | null,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
): WorkspaceAppWindowState {
  const entries: Record<string, WorkspaceAppWindowEntry> = {};
  const dockedRightOrder: string[] = [];

  if (persistedDocked?.order) {
    const seen = new Set<string>();
    for (const item of persistedDocked.order) {
      if (!item || typeof item.appId !== "string" || !item.appId || seen.has(item.appId)) continue;
      if (dockedRightOrder.length >= MAX_DOCKED_RIGHT_APPS) break;
      seen.add(item.appId);
      dockedRightOrder.push(item.appId);
      entries[item.appId] = {
        appId: item.appId,
        workspaceId: typeof item.workspaceId === "string" ? item.workspaceId : "",
        mode: "docked",
        floating: {
          ...defaultFloatingRect(viewport, 0),
          zIndex: FLOATING_BASE_Z_INDEX,
        },
      };
    }
  }

  const dockedRightRatios = normalizeDockedRatios(
    persistedDocked?.ratios ?? [],
    dockedRightOrder.length,
    viewport.height,
  );

  return {
    entries,
    dockedRightOrder,
    dockedRightRatios,
    detachedBounds: {},
    splitWidth: clampSplitWidth(splitWidth, viewport.width),
    nextZIndex: FLOATING_BASE_Z_INDEX,
  };
}

function compactFloatingZIndices(
  entries: Record<string, WorkspaceAppWindowEntry>,
  nextZIndex: number,
): { entries: Record<string, WorkspaceAppWindowEntry>; nextZIndex: number } {
  if (nextZIndex <= FLOATING_MAX_Z_INDEX) {
    return { entries, nextZIndex };
  }
  const ordered = Object.values(entries)
    .filter((entry) => entry.mode === "floating")
    .sort((a, b) => a.floating.zIndex - b.floating.zIndex);
  const nextEntries: Record<string, WorkspaceAppWindowEntry> = { ...entries };
  let z = FLOATING_BASE_Z_INDEX;
  for (const item of ordered) {
    nextEntries[item.appId] = {
      ...item,
      floating: { ...item.floating, zIndex: z },
    };
    z += 1;
  }
  return { entries: nextEntries, nextZIndex: z };
}

function countFloating(entries: Record<string, WorkspaceAppWindowEntry>, excludeAppId?: string): number {
  let count = 0;
  for (const entry of Object.values(entries)) {
    if (entry.mode === "floating" && entry.appId !== excludeAppId) count += 1;
  }
  return count;
}

export function dockAppRight(
  state: WorkspaceAppWindowState,
  appId: string,
  workspaceId: string,
  position?: DockRightPosition,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
): WorkspaceAppWindowState {
  const existing = state.entries[appId];
  const nextEntries: Record<string, WorkspaceAppWindowEntry> = { ...state.entries };
  const baseFloating = existing
    ? clampFloatingRect(existing.floating, viewport)
    : defaultFloatingRect(viewport, countFloating(nextEntries, appId));
  nextEntries[appId] = {
    appId,
    workspaceId,
    mode: "docked",
    floating: {
      ...baseFloating,
      zIndex: existing?.floating.zIndex ?? FLOATING_BASE_Z_INDEX,
    },
  };

  const currentOrder = [...state.dockedRightOrder];
  const currentRatios = normalizeDockedRatios(
    state.dockedRightRatios,
    currentOrder.length,
    viewport.height,
  );
  const existingIndex = currentOrder.indexOf(appId);

  let nextOrder: string[];
  let nextRatios: number[];

  if (existingIndex >= 0) {
    if (position === "top" && existingIndex !== 0) {
      const movedRatio = currentRatios[existingIndex];
      nextOrder = [appId, ...currentOrder.filter((id) => id !== appId)];
      nextRatios = [movedRatio, ...currentRatios.filter((_, idx) => idx !== existingIndex)];
    } else if (position === "bottom" && existingIndex !== currentOrder.length - 1) {
      const movedRatio = currentRatios[existingIndex];
      nextOrder = [...currentOrder.filter((id) => id !== appId), appId];
      nextRatios = [...currentRatios.filter((_, idx) => idx !== existingIndex), movedRatio];
    } else {
      nextOrder = currentOrder;
      nextRatios = currentRatios;
    }
  } else {
    const placement: DockRightPosition = position ?? "bottom";
    if (currentOrder.length < MAX_DOCKED_RIGHT_APPS) {
      nextOrder = placement === "top" ? [appId, ...currentOrder] : [...currentOrder, appId];
      nextRatios = equalDockedRatios(nextOrder.length);
    } else {
      const evictedId = currentOrder[currentOrder.length - 1];
      if (evictedId && nextEntries[evictedId]) {
        nextEntries[evictedId] = {
          ...nextEntries[evictedId],
          mode: "full",
        };
      }
      const kept = currentOrder.slice(0, MAX_DOCKED_RIGHT_APPS - 1);
      nextOrder = placement === "top" ? [appId, ...kept] : [...kept, appId];
      nextRatios = normalizeDockedRatios(currentRatios, MAX_DOCKED_RIGHT_APPS, viewport.height);
    }
  }

  return {
    ...state,
    entries: nextEntries,
    dockedRightOrder: nextOrder,
    dockedRightRatios: normalizeDockedRatios(nextRatios, nextOrder.length, viewport.height),
  };
}

export function moveDockedAppRight(
  state: WorkspaceAppWindowState,
  appId: string,
  direction: DockMoveDirection,
): WorkspaceAppWindowState {
  const index = state.dockedRightOrder.indexOf(appId);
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
  state: WorkspaceAppWindowState,
  ratios: readonly number[],
  stackHeight = DEFAULT_VIEWPORT.height,
): WorkspaceAppWindowState {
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
  state: WorkspaceAppWindowState,
  dividerIndex: number,
  deltaPx: number,
  stackHeight = DEFAULT_VIEWPORT.height,
): WorkspaceAppWindowState {
  if (state.dockedRightOrder.length < 2) return state;
  const nextRatios = resizeDockedStackRatios(
    state.dockedRightRatios,
    dividerIndex,
    deltaPx,
    stackHeight,
  );
  return setDockedRightRatios(state, nextRatios, stackHeight);
}

export function setAppWindowMode(
  state: WorkspaceAppWindowState,
  appId: string,
  workspaceId: string,
  mode: WorkspaceAppWindowMode,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
): WorkspaceAppWindowState {
  if (mode === "docked") {
    return dockAppRight(state, appId, workspaceId, undefined, viewport);
  }

  const existing = state.entries[appId];
  const nextEntries: Record<string, WorkspaceAppWindowEntry> = { ...state.entries };
  let nextZIndex = state.nextZIndex;

  const dockedIdx = state.dockedRightOrder.indexOf(appId);
  const nextDockedOrder =
    dockedIdx >= 0
      ? state.dockedRightOrder.filter((id) => id !== appId)
      : state.dockedRightOrder;
  const nextDockedRatios =
    dockedIdx >= 0
      ? removeRatioAt(state.dockedRightRatios, dockedIdx, nextDockedOrder.length, viewport.height)
      : state.dockedRightRatios;

  const baseRect = existing
    ? clampFloatingRect(existing.floating, viewport)
    : defaultFloatingRect(viewport, countFloating(nextEntries, appId));

  if (mode === "floating") {
    nextEntries[appId] = {
      appId,
      workspaceId,
      mode: "floating",
      floating: {
        ...baseRect,
        zIndex: nextZIndex,
      },
    };
    nextZIndex += 1;
  } else {
    nextEntries[appId] = {
      appId,
      workspaceId,
      mode,
      floating: {
        ...baseRect,
        zIndex: existing?.floating.zIndex ?? FLOATING_BASE_Z_INDEX,
      },
    };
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

export function undockAppToTab(
  state: WorkspaceAppWindowState,
  appId: string,
  workspaceId?: string,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
): WorkspaceAppWindowState {
  const wsId = workspaceId ?? state.entries[appId]?.workspaceId ?? "";
  return setAppWindowMode(state, appId, wsId, "full", viewport);
}

export function detachAppToOsWindow(
  state: WorkspaceAppWindowState,
  appId: string,
  workspaceId?: string,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
): WorkspaceAppWindowState {
  const wsId = workspaceId ?? state.entries[appId]?.workspaceId ?? "";
  return setAppWindowMode(state, appId, wsId, "detached", viewport);
}

export function updateFloatingRect(
  state: WorkspaceAppWindowState,
  appId: string,
  rect: FloatingAppRect,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
): WorkspaceAppWindowState {
  const existing = state.entries[appId];
  if (!existing) return state;
  const clamped = clampFloatingRect(rect, viewport);
  if (
    existing.floating.x === clamped.x &&
    existing.floating.y === clamped.y &&
    existing.floating.width === clamped.width &&
    existing.floating.height === clamped.height
  ) {
    return state;
  }
  return {
    ...state,
    entries: {
      ...state.entries,
      [appId]: {
        ...existing,
        floating: {
          ...existing.floating,
          ...clamped,
        },
      },
    },
  };
}

export function bringFloatingToFront(
  state: WorkspaceAppWindowState,
  appId: string,
): WorkspaceAppWindowState {
  const existing = state.entries[appId];
  if (!existing || existing.mode !== "floating") return state;
  const hasHigherOrEqualPeer = Object.values(state.entries).some(
    (entry) =>
      entry.mode === "floating" &&
      entry.appId !== appId &&
      entry.floating.zIndex >= existing.floating.zIndex,
  );
  if (!hasHigherOrEqualPeer) return state;
  const nextEntries: Record<string, WorkspaceAppWindowEntry> = {
    ...state.entries,
    [appId]: {
      ...existing,
      floating: {
        ...existing.floating,
        zIndex: state.nextZIndex,
      },
    },
  };
  const compacted = compactFloatingZIndices(nextEntries, state.nextZIndex + 1);
  return {
    ...state,
    entries: compacted.entries,
    nextZIndex: compacted.nextZIndex,
  };
}

export function setDetachedWindowBounds(
  state: WorkspaceAppWindowState,
  appId: string,
  bounds: DetachedAppBounds,
): WorkspaceAppWindowState {
  const existing = state.detachedBounds[appId];
  const nextBounds: DetachedAppBounds = {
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
      [appId]: nextBounds,
    },
  };
}

export function setSplitWidth(
  state: WorkspaceAppWindowState,
  width: number,
  viewportWidth: number,
): WorkspaceAppWindowState {
  const clamped = clampSplitWidth(width, viewportWidth);
  if (clamped === state.splitWidth) return state;
  return {
    ...state,
    splitWidth: clamped,
  };
}

export function removeAppWindow(
  state: WorkspaceAppWindowState,
  appId: string,
): WorkspaceAppWindowState {
  const dockedIdx = state.dockedRightOrder.indexOf(appId);
  if (!(appId in state.entries) && dockedIdx < 0) return state;
  const nextEntries = { ...state.entries };
  delete nextEntries[appId];
  const nextDockedOrder =
    dockedIdx >= 0
      ? state.dockedRightOrder.filter((id) => id !== appId)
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

export function pruneClosedAppWindows(
  state: WorkspaceAppWindowState,
  workspaceId: string,
  activeAppIds: ReadonlySet<string> | readonly string[],
): WorkspaceAppWindowState {
  const activeSet = activeAppIds instanceof Set ? activeAppIds : new Set(activeAppIds);
  const removed = new Set<string>();
  const nextEntries: Record<string, WorkspaceAppWindowEntry> = {};
  for (const [appId, entry] of Object.entries(state.entries)) {
    if (entry.workspaceId === workspaceId && !activeSet.has(appId)) {
      removed.add(appId);
      continue;
    }
    nextEntries[appId] = entry;
  }
  if (removed.size === 0) return state;
  const nextDocked = removeDockedIds(state.dockedRightOrder, state.dockedRightRatios, removed);
  return {
    ...state,
    entries: nextEntries,
    dockedRightOrder: nextDocked.order,
    dockedRightRatios: nextDocked.ratios,
  };
}

export function clampAllWindowGeometry(
  state: WorkspaceAppWindowState,
  viewport: ViewportSize,
): WorkspaceAppWindowState {
  const nextSplit = clampSplitWidth(state.splitWidth, viewport.width);
  const nextRatios = normalizeDockedRatios(
    state.dockedRightRatios,
    state.dockedRightOrder.length,
    viewport.height,
  );
  const ratiosChanged =
    nextRatios.length !== state.dockedRightRatios.length ||
    nextRatios.some((value, idx) => Math.abs(value - state.dockedRightRatios[idx]) > 1e-6);
  let changed = nextSplit !== state.splitWidth || ratiosChanged;
  const nextEntries: Record<string, WorkspaceAppWindowEntry> = {};
  for (const [appId, entry] of Object.entries(state.entries)) {
    const clamped = clampFloatingRect(entry.floating, viewport);
    if (
      clamped.x !== entry.floating.x ||
      clamped.y !== entry.floating.y ||
      clamped.width !== entry.floating.width ||
      clamped.height !== entry.floating.height
    ) {
      changed = true;
      nextEntries[appId] = {
        ...entry,
        floating: { ...entry.floating, ...clamped },
      };
    } else {
      nextEntries[appId] = entry;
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
