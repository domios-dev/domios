export type WorkspaceAppWindowMode = "full" | "docked" | "floating" | "detached";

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

export interface WorkspaceAppWindowState {
  entries: Record<string, WorkspaceAppWindowEntry>;
  dockedAppId: string | null;
  detachedBounds: Record<string, DetachedAppBounds>;
  splitWidth: number;
  nextZIndex: number;
}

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
): WorkspaceAppWindowState {
  return {
    entries: {},
    dockedAppId: null,
    detachedBounds: {},
    splitWidth: clampSplitWidth(splitWidth, DEFAULT_VIEWPORT.width),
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

export function setAppWindowMode(
  state: WorkspaceAppWindowState,
  appId: string,
  workspaceId: string,
  mode: WorkspaceAppWindowMode,
  viewport: ViewportSize = DEFAULT_VIEWPORT,
): WorkspaceAppWindowState {
  const existing = state.entries[appId];
  let nextEntries: Record<string, WorkspaceAppWindowEntry> = { ...state.entries };
  let dockedAppId = state.dockedAppId;
  let nextZIndex = state.nextZIndex;

  if (mode === "docked") {
    if (dockedAppId && dockedAppId !== appId) {
      const prevDocked = nextEntries[dockedAppId];
      if (prevDocked) {
        const swappedRect = clampFloatingRect(prevDocked.floating, viewport);
        nextEntries[dockedAppId] = {
          ...prevDocked,
          mode: "floating",
          floating: {
            ...swappedRect,
            zIndex: nextZIndex,
          },
        };
        nextZIndex += 1;
      }
    }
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
    dockedAppId = appId;
  } else if (mode === "floating") {
    if (dockedAppId === appId) dockedAppId = null;
    const baseRect = existing
      ? clampFloatingRect(existing.floating, viewport)
      : defaultFloatingRect(viewport, countFloating(nextEntries, appId));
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
  } else if (mode === "detached") {
    if (dockedAppId === appId) dockedAppId = null;
    const baseRect = existing
      ? clampFloatingRect(existing.floating, viewport)
      : defaultFloatingRect(viewport, countFloating(nextEntries, appId));
    nextEntries[appId] = {
      appId,
      workspaceId,
      mode: "detached",
      floating: {
        ...baseRect,
        zIndex: existing?.floating.zIndex ?? FLOATING_BASE_Z_INDEX,
      },
    };
  } else {
    if (dockedAppId === appId) dockedAppId = null;
    const baseRect = existing
      ? clampFloatingRect(existing.floating, viewport)
      : defaultFloatingRect(viewport, countFloating(nextEntries, appId));
    nextEntries[appId] = {
      appId,
      workspaceId,
      mode: "full",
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
    dockedAppId,
    nextZIndex: compacted.nextZIndex,
  };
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
  let maxZ = existing.floating.zIndex;
  for (const entry of Object.values(state.entries)) {
    if (entry.mode === "floating" && entry.appId !== appId && entry.floating.zIndex >= maxZ) {
      maxZ = entry.floating.zIndex;
    }
  }
  const hasHigherOrEqualPeer = Object.values(state.entries).some(
    (entry) => entry.mode === "floating" && entry.appId !== appId && entry.floating.zIndex >= existing.floating.zIndex,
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
  if (!(appId in state.entries) && state.dockedAppId !== appId) return state;
  const nextEntries = { ...state.entries };
  delete nextEntries[appId];
  return {
    ...state,
    entries: nextEntries,
    dockedAppId: state.dockedAppId === appId ? null : state.dockedAppId,
  };
}

export function pruneClosedAppWindows(
  state: WorkspaceAppWindowState,
  workspaceId: string,
  activeAppIds: ReadonlySet<string> | readonly string[],
): WorkspaceAppWindowState {
  const activeSet = activeAppIds instanceof Set ? activeAppIds : new Set(activeAppIds);
  let changed = false;
  const nextEntries: Record<string, WorkspaceAppWindowEntry> = {};
  for (const [appId, entry] of Object.entries(state.entries)) {
    if (entry.workspaceId === workspaceId && !activeSet.has(appId)) {
      changed = true;
      continue;
    }
    nextEntries[appId] = entry;
  }
  if (!changed) return state;
  const dockedStillPresent = state.dockedAppId !== null && state.dockedAppId in nextEntries;
  return {
    ...state,
    entries: nextEntries,
    dockedAppId: dockedStillPresent ? state.dockedAppId : null,
  };
}

export function clampAllWindowGeometry(
  state: WorkspaceAppWindowState,
  viewport: ViewportSize,
): WorkspaceAppWindowState {
  const nextSplit = clampSplitWidth(state.splitWidth, viewport.width);
  let changed = nextSplit !== state.splitWidth;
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
    entries: nextEntries,
  };
}
