export type StickyEdgeAnchor = "left" | "top" | "bottom" | "top-left" | "bottom-left";

export interface ShellBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface DetachedSurfaceBounds {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

export type DetachedAppBounds = DetachedSurfaceBounds;

export interface FloatingSurfaceRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type FloatingAppRect = FloatingSurfaceRect;

export interface FloatingWindowState extends FloatingSurfaceRect {
  zIndex: number;
}

export interface ViewportSize {
  width: number;
  height: number;
}

export const MAX_DOCKED_RIGHT_SURFACES = 3;
export const MAX_DOCKED_RIGHT_APPS = MAX_DOCKED_RIGHT_SURFACES;
export const MAX_PERSISTED_SURFACE_LAYOUTS = 32;
export const MAX_PERSISTED_APP_LAYOUTS = MAX_PERSISTED_SURFACE_LAYOUTS;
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

const VALID_STICKY_ANCHORS = new Set<string>(["left", "top", "bottom", "top-left", "bottom-left"]);

export function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

export function isStickyEdgeAnchor(value: unknown): value is StickyEdgeAnchor {
  return typeof value === "string" && VALID_STICKY_ANCHORS.has(value);
}

export function shellBoundsFromViewport(viewport: ViewportSize): ShellBounds {
  return {
    left: 0,
    top: 0,
    width: Math.max(1, finiteOr(viewport.width, DEFAULT_VIEWPORT.width)),
    height: Math.max(1, finiteOr(viewport.height, DEFAULT_VIEWPORT.height)),
  };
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

export function removeRatioAt(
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

export function removeDockedKeys(
  order: readonly string[],
  ratios: readonly number[],
  removedKeys: ReadonlySet<string>,
  stackHeight = DEFAULT_VIEWPORT.height,
): { order: string[]; ratios: number[] } {
  const nextOrder: string[] = [];
  const nextRatios: number[] = [];
  const aligned = ratios.length === order.length;
  for (let i = 0; i < order.length; i += 1) {
    const key = order[i];
    if (removedKeys.has(key)) continue;
    nextOrder.push(key);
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
  rect: FloatingSurfaceRect,
  viewport: ViewportSize,
): FloatingSurfaceRect {
  const vw = Math.max(
    MIN_FLOATING_WIDTH,
    Math.round(finiteOr(viewport.width, DEFAULT_VIEWPORT.width)),
  );
  const vh = Math.max(
    MIN_FLOATING_HEIGHT,
    Math.round(finiteOr(viewport.height, DEFAULT_VIEWPORT.height)),
  );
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

export function computeFlushFloatingRect(
  rect: FloatingSurfaceRect,
  anchor: StickyEdgeAnchor,
  shellRect: ShellBounds,
): FloatingSurfaceRect {
  const shellLeft = Math.round(finiteOr(shellRect.left, 0));
  const shellTop = Math.round(finiteOr(shellRect.top, 0));
  const shellW = Math.max(
    MIN_FLOATING_WIDTH,
    Math.round(finiteOr(shellRect.width, DEFAULT_VIEWPORT.width)),
  );
  const shellH = Math.max(
    MIN_FLOATING_HEIGHT,
    Math.round(finiteOr(shellRect.height, DEFAULT_VIEWPORT.height)),
  );

  const width = Math.max(
    MIN_FLOATING_WIDTH,
    Math.min(shellW, Math.round(finiteOr(rect.width, DEFAULT_FLOATING_WIDTH))),
  );
  const height = Math.max(
    MIN_FLOATING_HEIGHT,
    Math.min(shellH, Math.round(finiteOr(rect.height, DEFAULT_FLOATING_HEIGHT))),
  );

  const maxX = Math.max(shellLeft, shellLeft + shellW - width);
  const maxY = Math.max(shellTop, shellTop + shellH - height);
  let x = Math.max(shellLeft, Math.min(maxX, Math.round(finiteOr(rect.x, shellLeft))));
  let y = Math.max(shellTop, Math.min(maxY, Math.round(finiteOr(rect.y, shellTop))));

  if (anchor === "left" || anchor === "top-left" || anchor === "bottom-left") {
    x = shellLeft;
  }
  if (anchor === "top" || anchor === "top-left") {
    y = shellTop;
  }
  if (anchor === "bottom" || anchor === "bottom-left") {
    y = maxY;
  }

  return { x, y, width, height };
}

export function clampFloatingRectForAnchor(
  rect: FloatingSurfaceRect,
  anchor: StickyEdgeAnchor | null,
  viewport: ViewportSize,
  shellRect?: ShellBounds,
): FloatingSurfaceRect {
  if (anchor) {
    return computeFlushFloatingRect(rect, anchor, shellRect ?? shellBoundsFromViewport(viewport));
  }
  return clampFloatingRect(rect, viewport);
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
): FloatingSurfaceRect {
  const vw = Math.max(
    MIN_FLOATING_WIDTH,
    Math.round(finiteOr(viewport.width, DEFAULT_VIEWPORT.width)),
  );
  const step = (existingFloatingCount % 5) * 28;
  const x = vw - DEFAULT_FLOATING_WIDTH - 48 - step;
  const y = 56 + step;
  return clampFloatingRect(
    { x, y, width: DEFAULT_FLOATING_WIDTH, height: DEFAULT_FLOATING_HEIGHT },
    viewport,
  );
}
