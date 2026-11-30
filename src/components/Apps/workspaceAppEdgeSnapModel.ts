import {
  clampSplitWidth,
  computeFlushFloatingRect,
  DEFAULT_FLOATING_HEIGHT,
  DEFAULT_FLOATING_WIDTH,
  DOCKED_STACK_DIVIDER_HEIGHT,
  equalDockedRatios,
  FLOATING_HEADER_HEIGHT,
  isStickyEdgeAnchor,
  MAX_DOCKED_RIGHT_APPS,
  MIN_FLOATING_HEIGHT,
  MIN_FLOATING_WIDTH,
  normalizeDockedRatios,
  RIGHT_DOCK_SNAP_EDGE_PX,
  shellBoundsFromViewport,
  surfaceSupportsDetachedWindow,
  type DockRightPosition,
  type FloatingAppRect,
  type ShellBounds,
  type StickyEdgeAnchor,
  type SurfaceKind,
} from "./workspaceAppWindowModel";

export {
  computeFlushFloatingRect,
  isStickyEdgeAnchor,
  shellBoundsFromViewport,
  type ShellBounds,
  type StickyEdgeAnchor,
};

export type EdgeSnapSource = "floating" | "detached";

export interface SnapPointer {
  x: number;
  y: number;
}

export interface SnapPreviewRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface DockSnapContext {
  splitWidth: number;
  dockedCount: number;
  dockedRatios: readonly number[];
}

export type EdgeSnapResult =
  | { kind: "none" }
  | {
      kind: "dock-right";
      position: DockRightPosition;
      previewRect: SnapPreviewRect;
    }
  | {
      kind: "stick";
      anchor: StickyEdgeAnchor;
      rect: FloatingAppRect;
      previewRect: SnapPreviewRect;
    };

export const EDGE_SNAP_THRESHOLD_PX = 28;
export const WINDOW_EDGE_SNAP_THRESHOLD_PX = 16;
export const DETACHED_OUTER_MARGIN_PX = 24;
export const UNSNAP_DRAG_THRESHOLD_PX = 8;
export const TEAR_OFF_MARGIN_PX = 28;

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

export function computeRightDockPreviewRect(
  shellRect: ShellBounds,
  dock: DockSnapContext,
  position: DockRightPosition,
): SnapPreviewRect {
  const dockWidth = clampSplitWidth(dock.splitWidth, shellRect.width);
  const shellRight = shellRect.left + shellRect.width;
  const shellBottom = shellRect.top + shellRect.height;
  const left = Math.round(shellRight - dockWidth);
  const width = Math.round(dockWidth);

  const existingCount = Math.max(0, Math.min(MAX_DOCKED_RIGHT_APPS, Math.floor(dock.dockedCount)));
  if (existingCount === 0) {
    return {
      left,
      top: Math.round(shellRect.top),
      width,
      height: Math.max(1, Math.round(shellRect.height)),
    };
  }

  const nextCount = Math.min(MAX_DOCKED_RIGHT_APPS, existingCount + 1);
  const nextRatios =
    existingCount < MAX_DOCKED_RIGHT_APPS
      ? equalDockedRatios(nextCount)
      : normalizeDockedRatios(dock.dockedRatios, MAX_DOCKED_RIGHT_APPS, shellRect.height);

  const totalDividerPx = Math.max(0, nextCount - 1) * DOCKED_STACK_DIVIDER_HEIGHT;
  const usableHeight = Math.max(1, shellRect.height - totalDividerPx);

  if (position === "top") {
    const height = Math.max(1, Math.round(usableHeight * (nextRatios[0] ?? 1 / nextCount)));
    return {
      left,
      top: Math.round(shellRect.top),
      width,
      height,
    };
  }

  const bottomRatio = nextRatios[nextCount - 1] ?? 1 / nextCount;
  const height = Math.max(1, Math.round(usableHeight * bottomRatio));
  return {
    left,
    top: Math.max(Math.round(shellRect.top), Math.round(shellBottom - height)),
    width,
    height,
  };
}

export function computeUnsnapFloatingRect(
  pointer: SnapPointer,
  grabRelativeX: number,
  grabOffsetY: number,
  floatingSize: { width: number; height: number },
  shellRect: ShellBounds,
): FloatingAppRect {
  const width = Math.max(
    MIN_FLOATING_WIDTH,
    Math.min(
      Math.max(MIN_FLOATING_WIDTH, Math.round(shellRect.width)),
      Math.round(finiteOr(floatingSize.width, DEFAULT_FLOATING_WIDTH)),
    ),
  );
  const height = Math.max(
    MIN_FLOATING_HEIGHT,
    Math.min(
      Math.max(MIN_FLOATING_HEIGHT, Math.round(shellRect.height)),
      Math.round(finiteOr(floatingSize.height, DEFAULT_FLOATING_HEIGHT)),
    ),
  );
  const clampedRelX = Math.max(0, Math.min(1, finiteOr(grabRelativeX, 0.5)));
  const clampedOffsetY = Math.max(0, Math.min(FLOATING_HEADER_HEIGHT, finiteOr(grabOffsetY, 16)));
  return {
    x: Math.round(pointer.x - clampedRelX * width),
    y: Math.round(pointer.y - clampedOffsetY),
    width,
    height,
  };
}

export function resolveEdgeSnap(input: {
  pointer: SnapPointer;
  windowRect: FloatingAppRect;
  shellRect: ShellBounds;
  dock: DockSnapContext;
  source?: EdgeSnapSource;
}): EdgeSnapResult {
  const { pointer, windowRect, shellRect, dock, source = "floating" } = input;
  if (
    !Number.isFinite(pointer.x) ||
    !Number.isFinite(pointer.y) ||
    !Number.isFinite(shellRect.left) ||
    !Number.isFinite(shellRect.top) ||
    !Number.isFinite(shellRect.width) ||
    !Number.isFinite(shellRect.height) ||
    shellRect.width <= 0 ||
    shellRect.height <= 0
  ) {
    return { kind: "none" };
  }

  const shellRight = shellRect.left + shellRect.width;
  const shellBottom = shellRect.top + shellRect.height;

  if (source === "detached") {
    const withinHorizontal =
      pointer.x >= -DETACHED_OUTER_MARGIN_PX && pointer.x <= shellRight + DETACHED_OUTER_MARGIN_PX;
    const withinVertical =
      pointer.y >= -DETACHED_OUTER_MARGIN_PX && pointer.y <= shellBottom + DETACHED_OUTER_MARGIN_PX;
    if (!withinHorizontal || !withinVertical) {
      return { kind: "none" };
    }
  }

  const inRightDockZone =
    pointer.x >= shellRight - RIGHT_DOCK_SNAP_EDGE_PX &&
    (source === "floating" || pointer.x <= shellRight + DETACHED_OUTER_MARGIN_PX) &&
    pointer.y >= (source === "detached" ? -DETACHED_OUTER_MARGIN_PX : shellRect.top - 48) &&
    pointer.y <= shellBottom + (source === "detached" ? DETACHED_OUTER_MARGIN_PX : 48);

  if (inRightDockZone) {
    const position: DockRightPosition =
      dock.dockedCount > 0 && pointer.y < shellRect.top + shellRect.height * 0.5
        ? "top"
        : "bottom";
    return {
      kind: "dock-right",
      position,
      previewRect: computeRightDockPreviewRect(shellRect, dock, position),
    };
  }

  let nearLeft = false;
  let nearTop = false;
  let nearBottom = false;

  if (source === "detached") {
    nearLeft =
      pointer.x <= EDGE_SNAP_THRESHOLD_PX ||
      Math.abs(pointer.x - shellRect.left) <= EDGE_SNAP_THRESHOLD_PX;
    nearTop = pointer.y <= shellRect.top + EDGE_SNAP_THRESHOLD_PX;
    nearBottom = pointer.y >= shellBottom - EDGE_SNAP_THRESHOLD_PX;
  } else {
    nearLeft =
      (pointer.x >= shellRect.left - EDGE_SNAP_THRESHOLD_PX &&
        pointer.x <= shellRect.left + EDGE_SNAP_THRESHOLD_PX) ||
      (windowRect.x >= shellRect.left - WINDOW_EDGE_SNAP_THRESHOLD_PX &&
        windowRect.x <= shellRect.left + WINDOW_EDGE_SNAP_THRESHOLD_PX);
    nearTop =
      (pointer.y >= shellRect.top - EDGE_SNAP_THRESHOLD_PX &&
        pointer.y <= shellRect.top + EDGE_SNAP_THRESHOLD_PX) ||
      (windowRect.y >= shellRect.top - WINDOW_EDGE_SNAP_THRESHOLD_PX &&
        windowRect.y <= shellRect.top + WINDOW_EDGE_SNAP_THRESHOLD_PX);
    const windowBottom = windowRect.y + windowRect.height;
    nearBottom =
      (pointer.y >= shellBottom - EDGE_SNAP_THRESHOLD_PX &&
        pointer.y <= shellBottom + EDGE_SNAP_THRESHOLD_PX) ||
      (windowBottom >= shellBottom - WINDOW_EDGE_SNAP_THRESHOLD_PX &&
        windowBottom <= shellBottom + WINDOW_EDGE_SNAP_THRESHOLD_PX);
  }

  let topChosen = nearTop;
  let bottomChosen = nearBottom;
  if (topChosen && bottomChosen) {
    if (Math.abs(pointer.y - shellRect.top) <= Math.abs(pointer.y - shellBottom)) {
      bottomChosen = false;
    } else {
      topChosen = false;
    }
  }

  let anchor: StickyEdgeAnchor | null = null;
  if (nearLeft && topChosen) anchor = "top-left";
  else if (nearLeft && bottomChosen) anchor = "bottom-left";
  else if (nearLeft) anchor = "left";
  else if (topChosen) anchor = "top";
  else if (bottomChosen) anchor = "bottom";

  if (!anchor) return { kind: "none" };

  const rect = computeFlushFloatingRect(windowRect, anchor, shellRect);
  return {
    kind: "stick",
    anchor,
    rect,
    previewRect: {
      left: rect.x,
      top: rect.y,
      width: rect.width,
      height: rect.height,
    },
  };
}

export function edgeSnapResultsEqual(a: EdgeSnapResult, b: EdgeSnapResult): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "none" && b.kind === "none") return true;
  if (a.kind === "dock-right" && b.kind === "dock-right") {
    return (
      a.position === b.position &&
      a.previewRect.left === b.previewRect.left &&
      a.previewRect.top === b.previewRect.top &&
      a.previewRect.width === b.previewRect.width &&
      a.previewRect.height === b.previewRect.height
    );
  }
  if (a.kind === "stick" && b.kind === "stick") {
    return (
      a.anchor === b.anchor &&
      a.previewRect.left === b.previewRect.left &&
      a.previewRect.top === b.previewRect.top &&
      a.previewRect.width === b.previewRect.width &&
      a.previewRect.height === b.previewRect.height
    );
  }
  return false;
}

export function shouldTearOffToDetachedWindow(input: {
  pointer: SnapPointer;
  viewport: { width: number; height: number };
  nativeWindowsSupported: boolean;
  surfaceKind?: SurfaceKind;
}): boolean {
  if (!input.nativeWindowsSupported) return false;
  if (!surfaceSupportsDetachedWindow(input.surfaceKind ?? "app")) return false;
  const { pointer, viewport } = input;
  if (
    !Number.isFinite(pointer.x) ||
    !Number.isFinite(pointer.y) ||
    !Number.isFinite(viewport.width) ||
    !Number.isFinite(viewport.height) ||
    viewport.width <= 0 ||
    viewport.height <= 0
  ) {
    return false;
  }
  return (
    pointer.x < -TEAR_OFF_MARGIN_PX ||
    pointer.x > viewport.width + TEAR_OFF_MARGIN_PX ||
    pointer.y < -TEAR_OFF_MARGIN_PX ||
    pointer.y > viewport.height + TEAR_OFF_MARGIN_PX
  );
}

export function computeTearOffDetachedBounds(input: {
  pointerScreen: SnapPointer;
  grabOffsetX: number;
  grabOffsetY: number;
  floatingSize: { width: number; height: number };
}): { x: number; y: number; width: number; height: number } {
  const width = Math.max(
    MIN_FLOATING_WIDTH,
    Math.round(finiteOr(input.floatingSize.width, DEFAULT_FLOATING_WIDTH)),
  );
  const height = Math.max(
    MIN_FLOATING_HEIGHT,
    Math.round(finiteOr(input.floatingSize.height, DEFAULT_FLOATING_HEIGHT)),
  );
  const offsetX = Math.max(0, Math.min(width, finiteOr(input.grabOffsetX, width * 0.5)));
  const offsetY = Math.max(0, Math.min(FLOATING_HEADER_HEIGHT, finiteOr(input.grabOffsetY, 16)));
  return {
    x: Math.round(finiteOr(input.pointerScreen.x, 0) - offsetX),
    y: Math.round(finiteOr(input.pointerScreen.y, 0) - offsetY),
    width,
    height,
  };
}
