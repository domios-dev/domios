import {
  clampFloatingRect,
  computeFlushFloatingRect,
  computeZoneDropPreview,
  CORNER_SNAP_SIZE_PX,
  DEFAULT_FLOATING_HEIGHT,
  DEFAULT_FLOATING_WIDTH,
  DOCK_SNAP_BAND_PX,
  FLOATING_HEADER_HEIGHT,
  isStickyEdgeAnchor,
  MIN_FLOATING_HEIGHT,
  MIN_FLOATING_WIDTH,
  resolveZoneInsertIndex,
  shellBoundsFromViewport,
  solveDockLayout,
  surfaceSupportsDetachedWindow,
  type DockZone,
  type DockZonesMap,
  type FloatingAppRect,
  type ShellBounds,
  type StickyEdgeAnchor,
  type SurfaceKind,
  type ViewportSize,
} from "./workspaceAppWindowModel";
import { DOCK_ZONES } from "./dockZoneModel";
import { computeSplitDrop, refusedSplitDrop, splitBlockLabel } from "./splitDropModel";
import { MAIN_LEAF, type SplitDropRegion } from "./splitTreeModel";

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
  zones: DockZonesMap;
  liveKeys: ReadonlySet<string>;
  sidebarWidth: number;
  viewport: ViewportSize;
  movingKey: string;
  /** False when the main area is not on screen, so there is nothing to split. */
  splitEnabled?: boolean;
}

export type EdgeSnapResult =
  /** `refusal` explains a split the pointer asked for; releasing there still drops nothing. */
  | { kind: "none"; refusal?: { label: string; rect: SnapPreviewRect } }
  | {
      kind: "dock";
      zone: DockZone;
      insertIndex: number;
      full: boolean;
      previewRect: SnapPreviewRect;
    }
  | {
      kind: "split";
      targetKey: string;
      region: SplitDropRegion;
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
export const SCREEN_EDGE_TEAR_OFF_ZONE_PX = 4;
export const SCREEN_EDGE_TOUCH_TOLERANCE_PX = 12;

export type ScreenEdge = "left" | "right" | "top" | "bottom";

export interface ScreenRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface WindowScreenMetrics {
  windowRect?: ScreenRect | null;
  screenRect?: ScreenRect | null;
  maximized?: boolean;
}

export interface ScreenEdgeContact {
  left: boolean;
  right: boolean;
  top: boolean;
  bottom: boolean;
}

export type TearOffDecision =
  | { kind: "none" }
  | { kind: "immediate"; edge: ScreenEdge }
  | { kind: "armed"; edge: ScreenEdge };

export interface TearOffEvaluationInput {
  pointer: SnapPointer;
  prevPointer?: SnapPointer | null;
  pointerScreen?: SnapPointer | null;
  prevPointerScreen?: SnapPointer | null;
  viewport: { width: number; height: number };
  nativeWindowsSupported: boolean;
  surfaceKind?: SurfaceKind;
  windowMetrics?: WindowScreenMetrics | null;
  wasArmed?: boolean;
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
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

function isPointInsideRect(pointer: SnapPointer, rect: SnapPreviewRect): boolean {
  return (
    pointer.x >= rect.left &&
    pointer.x <= rect.left + rect.width &&
    pointer.y >= rect.top &&
    pointer.y <= rect.top + rect.height
  );
}

function buildDockSnapResult(
  pointer: SnapPointer,
  shellRect: ShellBounds,
  dock: DockSnapContext,
  zone: DockZone,
): EdgeSnapResult {
  const currentSolution = solveDockLayout({
    shell: shellRect,
    sidebarWidth: dock.sidebarWidth,
    zones: dock.zones,
    liveKeys: dock.liveKeys,
    viewport: dock.viewport,
  });
  const insertIndex = resolveZoneInsertIndex(pointer, zone, currentSolution, dock.movingKey);
  const target = computeZoneDropPreview({
    shell: shellRect,
    sidebarWidth: dock.sidebarWidth,
    zones: dock.zones,
    liveKeys: dock.liveKeys,
    viewport: dock.viewport,
    zone,
    movingKey: dock.movingKey,
    insertIndex,
  });
  return {
    kind: "dock",
    zone: target.zone,
    insertIndex: target.insertIndex,
    full: target.full,
    previewRect: target.previewRect,
  };
}

function occupiedZoneUnderPointer(
  pointer: SnapPointer,
  shellRect: ShellBounds,
  dock: DockSnapContext,
): DockZone | null {
  const solution = solveDockLayout({
    shell: shellRect,
    sidebarWidth: dock.sidebarWidth,
    zones: dock.zones,
    liveKeys: dock.liveKeys,
    viewport: dock.viewport,
  });
  for (const zone of DOCK_ZONES) {
    const rect = solution.zoneRects[zone];
    if (!rect) continue;
    if (!solution.visibleKeysByZone[zone].some((key) => key !== dock.movingKey)) continue;
    if (isPointInsideRect(pointer, rect)) return zone;
  }
  return null;
}

/** Undefined when the pointer is outside the centre cell; "none", with any refusal, when it cannot drop. */
function resolveSplitSnap(
  pointer: SnapPointer,
  shellRect: ShellBounds,
  dock: DockSnapContext,
  activeSnap: EdgeSnapResult | null | undefined,
): EdgeSnapResult | undefined {
  const { centerRect } = solveDockLayout({ shell: shellRect, ...dock });
  const area = { ...centerRect, left: shellRect.left + centerRect.left, top: shellRect.top + centerRect.top };
  if (!isPointInsideRect(pointer, area)) return undefined;
  const input = {
    pointer,
    tree: dock.zones.split,
    area,
    movingKey: dock.movingKey,
    liveKeys: new Set([...dock.liveKeys, MAIN_LEAF]),
    previous: activeSnap?.kind === "split" ? activeSnap : null,
  };
  const drop = computeSplitDrop(input);
  if (drop) return { kind: "split", ...drop };
  const refused = refusedSplitDrop(input);
  return refused
    ? { kind: "none", refusal: { label: splitBlockLabel(refused.reason), rect: refused.targetRect } }
    : { kind: "none" };
}

export function resolveEdgeSnap(input: {
  pointer: SnapPointer;
  windowRect: FloatingAppRect;
  shellRect: ShellBounds;
  dock: DockSnapContext;
  source?: EdgeSnapSource;
  activeSnap?: EdgeSnapResult | null;
  /** This gesture may split the main area (see `dragSplits`). */
  split?: boolean;
}): EdgeSnapResult {
  const { pointer, windowRect, shellRect, dock, source = "floating", activeSnap } = input;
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

  const edgeSlack = source === "detached" ? DETACHED_OUTER_MARGIN_PX : 24;

  // 1. Bottom-right corner: the corner square wins overlap between Right and Bottom bands (Iris §5).
  const inCornerBand =
    pointer.x >= shellRight - CORNER_SNAP_SIZE_PX &&
    pointer.x <= shellRight + edgeSlack &&
    pointer.y >= shellBottom - CORNER_SNAP_SIZE_PX &&
    pointer.y <= shellBottom + edgeSlack;
  if (inCornerBand) {
    return buildDockSnapResult(pointer, shellRect, dock, "bottom-right");
  }

  // 2. Top: edge band under Titlebar spanning sidebar + main + right column.
  const inTopBand =
    pointer.y >= shellRect.top - edgeSlack &&
    pointer.y <= shellRect.top + DOCK_SNAP_BAND_PX &&
    pointer.x >= shellRect.left - edgeSlack &&
    pointer.x <= shellRight + edgeSlack;
  if (inTopBand) {
    return buildDockSnapResult(pointer, shellRect, dock, "top");
  }

  // 3. Right: edge band at the shell's right edge.
  const inRightBand =
    pointer.x >= shellRight - DOCK_SNAP_BAND_PX &&
    pointer.x <= shellRight + edgeSlack &&
    pointer.y >= shellRect.top - edgeSlack &&
    pointer.y <= shellBottom + edgeSlack;
  if (inRightBand) {
    return buildDockSnapResult(pointer, shellRect, dock, "right");
  }

  // 4. Bottom: edge band at the bottom under Main.
  const inBottomBand =
    pointer.y >= shellBottom - DOCK_SNAP_BAND_PX &&
    pointer.y <= shellBottom + edgeSlack &&
    pointer.x >= shellRect.left + dock.sidebarWidth &&
    pointer.x <= shellRight + edgeSlack;
  if (inBottomBand) {
    return buildDockSnapResult(pointer, shellRect, dock, "bottom");
  }

  // 5. Over an occupied docked panel: stack into its zone, before or after it by pointer half.
  const overZone = occupiedZoneUnderPointer(pointer, shellRect, dock);
  if (overZone) {
    return buildDockSnapResult(pointer, shellRect, dock, overZone);
  }

  if (input.split && dock.splitEnabled && source === "floating") {
    const split = resolveSplitSnap(pointer, shellRect, dock, activeSnap);
    if (split) return split;
  }

  // Keep active dock snap while pointer stays inside its preview rect (hysteresis).
  if (activeSnap && activeSnap.kind === "dock" && isPointInsideRect(pointer, activeSnap.previewRect)) {
    return buildDockSnapResult(pointer, shellRect, dock, activeSnap.zone);
  }

  // Left sticky edge for floating windows (when not inside a dock zone band).
  const mainLeft = shellRect.left + dock.sidebarWidth;
  const nearLeft =
    source === "detached"
      ? pointer.x <= EDGE_SNAP_THRESHOLD_PX || Math.abs(pointer.x - mainLeft) <= EDGE_SNAP_THRESHOLD_PX
      : (pointer.x >= mainLeft - EDGE_SNAP_THRESHOLD_PX &&
          pointer.x <= mainLeft + EDGE_SNAP_THRESHOLD_PX) ||
        (windowRect.x >= mainLeft - WINDOW_EDGE_SNAP_THRESHOLD_PX &&
          windowRect.x <= mainLeft + WINDOW_EDGE_SNAP_THRESHOLD_PX);

  if (nearLeft) {
    const contentShell: ShellBounds = {
      left: mainLeft,
      top: shellRect.top,
      width: Math.max(1, shellRight - mainLeft),
      height: shellRect.height,
    };
    const rect = computeFlushFloatingRect(windowRect, "left", contentShell);
    return {
      kind: "stick",
      anchor: "left",
      rect,
      previewRect: { left: rect.x, top: rect.y, width: rect.width, height: rect.height },
    };
  }

  if (activeSnap && activeSnap.kind === "stick" && isPointInsideRect(pointer, activeSnap.previewRect)) {
    return activeSnap;
  }

  return { kind: "none" };
}

/** A host refusal travels as kind "none", so it must still outrank the external snap. */
export function chooseDragOverlaySnap(host: EdgeSnapResult, external: EdgeSnapResult): EdgeSnapResult {
  return host.kind !== "none" || host.refusal ? host : external;
}

export function edgeSnapResultsEqual(a: EdgeSnapResult, b: EdgeSnapResult): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "none" && b.kind === "none") {
    return (
      a.refusal?.label === b.refusal?.label &&
      a.refusal?.rect.left === b.refusal?.rect.left &&
      a.refusal?.rect.top === b.refusal?.rect.top &&
      a.refusal?.rect.width === b.refusal?.rect.width &&
      a.refusal?.rect.height === b.refusal?.rect.height
    );
  }
  if (a.kind === "dock" && b.kind === "dock") {
    return (
      a.zone === b.zone &&
      a.insertIndex === b.insertIndex &&
      a.full === b.full &&
      a.previewRect.left === b.previewRect.left &&
      a.previewRect.top === b.previewRect.top &&
      a.previewRect.width === b.previewRect.width &&
      a.previewRect.height === b.previewRect.height
    );
  }
  if (a.kind === "split" && b.kind === "split") {
    return (
      a.targetKey === b.targetKey &&
      a.region === b.region &&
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

function isValidScreenRect(rect: ScreenRect | null | undefined): rect is ScreenRect {
  return Boolean(
    rect &&
      Number.isFinite(rect.left) &&
      Number.isFinite(rect.top) &&
      Number.isFinite(rect.width) &&
      Number.isFinite(rect.height) &&
      rect.width > 0 &&
      rect.height > 0,
  );
}

export function resolveWindowScreenEdgeContact(
  metrics?: WindowScreenMetrics | null,
): ScreenEdgeContact {
  if (metrics?.maximized) {
    return { left: true, right: true, top: true, bottom: true };
  }
  const win = metrics?.windowRect;
  const scr = metrics?.screenRect;
  if (!isValidScreenRect(win) || !isValidScreenRect(scr)) {
    return { left: false, right: false, top: false, bottom: false };
  }
  const tol = SCREEN_EDGE_TOUCH_TOLERANCE_PX;
  return {
    left: win.left <= scr.left + tol,
    right: win.left + win.width >= scr.left + scr.width - tol,
    top: win.top <= scr.top + tol,
    bottom: win.top + win.height >= scr.top + scr.height - tol,
  };
}

export function resolveTearOffDecision(input: TearOffEvaluationInput): TearOffDecision {
  if (!input.nativeWindowsSupported) return { kind: "none" };
  if (!surfaceSupportsDetachedWindow(input.surfaceKind ?? "app")) return { kind: "none" };
  const { pointer, viewport } = input;
  if (
    !Number.isFinite(pointer.x) ||
    !Number.isFinite(pointer.y) ||
    !Number.isFinite(viewport.width) ||
    !Number.isFinite(viewport.height) ||
    viewport.width <= 0 ||
    viewport.height <= 0
  ) {
    return { kind: "none" };
  }

  if (pointer.x < -TEAR_OFF_MARGIN_PX) return { kind: "immediate", edge: "left" };
  if (pointer.x > viewport.width + TEAR_OFF_MARGIN_PX) return { kind: "immediate", edge: "right" };
  if (pointer.y < -TEAR_OFF_MARGIN_PX) return { kind: "immediate", edge: "top" };
  if (pointer.y > viewport.height + TEAR_OFF_MARGIN_PX) return { kind: "immediate", edge: "bottom" };

  const contact = resolveWindowScreenEdgeContact(input.windowMetrics);
  if (!contact.left && !contact.right && !contact.top && !contact.bottom) {
    return { kind: "none" };
  }

  const hasScreenDelta = Boolean(
    input.pointerScreen &&
      input.prevPointerScreen &&
      Number.isFinite(input.pointerScreen.x) &&
      Number.isFinite(input.pointerScreen.y) &&
      Number.isFinite(input.prevPointerScreen.x) &&
      Number.isFinite(input.prevPointerScreen.y),
  );
  const hasClientDelta = Boolean(
    input.prevPointer &&
      Number.isFinite(input.prevPointer.x) &&
      Number.isFinite(input.prevPointer.y),
  );
  const hasDelta = hasScreenDelta || hasClientDelta;
  const dx = hasScreenDelta
    ? input.pointerScreen!.x - input.prevPointerScreen!.x
    : hasClientDelta
      ? pointer.x - input.prevPointer!.x
      : 0;
  const dy = hasScreenDelta
    ? input.pointerScreen!.y - input.prevPointerScreen!.y
    : hasClientDelta
      ? pointer.y - input.prevPointer!.y
      : 0;

  const scr = isValidScreenRect(input.windowMetrics?.screenRect)
    ? input.windowMetrics!.screenRect
    : null;
  const pScreen =
    input.pointerScreen &&
    Number.isFinite(input.pointerScreen.x) &&
    Number.isFinite(input.pointerScreen.y)
      ? input.pointerScreen
      : null;
  const wasArmed = Boolean(input.wasArmed);
  const zone = SCREEN_EDGE_TEAR_OFF_ZONE_PX;

  const inLeftZone =
    contact.left &&
    (pointer.x <= zone || (scr !== null && pScreen !== null && pScreen.x <= scr.left + zone));
  if (inLeftZone && (wasArmed || !hasDelta || dx < 0 || (dx === 0 && pointer.x <= 0))) {
    return { kind: "armed", edge: "left" };
  }

  const inRightZone =
    contact.right &&
    (pointer.x >= viewport.width - zone ||
      (scr !== null && pScreen !== null && pScreen.x >= scr.left + scr.width - zone));
  if (
    inRightZone &&
    (wasArmed || !hasDelta || dx > 0 || (dx === 0 && pointer.x >= viewport.width - 1))
  ) {
    return { kind: "armed", edge: "right" };
  }

  const inTopZone =
    contact.top &&
    (pointer.y <= zone || (scr !== null && pScreen !== null && pScreen.y <= scr.top + zone));
  if (inTopZone && (wasArmed || !hasDelta || dy < 0 || (dy === 0 && pointer.y <= 0))) {
    return { kind: "armed", edge: "top" };
  }

  const inBottomZone =
    contact.bottom &&
    (pointer.y >= viewport.height - zone ||
      (scr !== null && pScreen !== null && pScreen.y >= scr.top + scr.height - zone));
  if (
    inBottomZone &&
    (wasArmed || !hasDelta || dy > 0 || (dy === 0 && pointer.y >= viewport.height - 1))
  ) {
    return { kind: "armed", edge: "bottom" };
  }

  return { kind: "none" };
}

export function shouldTearOffToDetachedWindow(input: TearOffEvaluationInput): boolean {
  return resolveTearOffDecision(input).kind !== "none";
}

export type AppSidebarDragOutResolution =
  | { stage: "sidebar" }
  | { stage: "tear-off-immediate"; edge: ScreenEdge }
  | { stage: "tear-off-armed"; edge: ScreenEdge; floatingRect: FloatingAppRect }
  | { stage: "content"; snap: EdgeSnapResult; floatingRect: FloatingAppRect };

export function resolveAppSidebarDragOut(input: {
  pointer: SnapPointer;
  prevPointer?: SnapPointer | null;
  pointerScreen?: SnapPointer | null;
  prevPointerScreen?: SnapPointer | null;
  sidebarRight: number;
  shellRect: ShellBounds;
  viewport: ViewportSize;
  dock: DockSnapContext;
  nativeWindowsSupported: boolean;
  windowMetrics?: WindowScreenMetrics | null;
  wasDetachedFromSidebar?: boolean;
  wasTearOffArmed?: boolean;
  activeSnap?: EdgeSnapResult | null;
  floatingSize?: { width: number; height: number };
  grabOffset?: { x: number; y: number };
  split?: boolean;
}): AppSidebarDragOutResolution {
  const { pointer, sidebarRight, shellRect, viewport, dock } = input;
  if (
    !Number.isFinite(pointer.x) ||
    !Number.isFinite(pointer.y) ||
    !Number.isFinite(sidebarRight)
  ) {
    return { stage: "sidebar" };
  }

  const crossedIntoContent = pointer.x >= sidebarRight + UNSNAP_DRAG_THRESHOLD_PX;
  const tearOff = resolveTearOffDecision({
    pointer,
    prevPointer: input.prevPointer,
    pointerScreen: input.pointerScreen,
    prevPointerScreen: input.prevPointerScreen,
    viewport,
    nativeWindowsSupported: input.nativeWindowsSupported,
    surfaceKind: "app",
    windowMetrics: input.windowMetrics,
    wasArmed: input.wasTearOffArmed,
  });

  if (!crossedIntoContent) {
    if (!input.wasDetachedFromSidebar) {
      return { stage: "sidebar" };
    }
    if (tearOff.kind === "none") {
      return { stage: "sidebar" };
    }
  }

  if (tearOff.kind === "immediate") {
    return { stage: "tear-off-immediate", edge: tearOff.edge };
  }

  const width = Math.max(
    MIN_FLOATING_WIDTH,
    Math.round(finiteOr(input.floatingSize?.width ?? DEFAULT_FLOATING_WIDTH, DEFAULT_FLOATING_WIDTH)),
  );
  const height = Math.max(
    MIN_FLOATING_HEIGHT,
    Math.round(finiteOr(input.floatingSize?.height ?? DEFAULT_FLOATING_HEIGHT, DEFAULT_FLOATING_HEIGHT)),
  );
  const grabX = Math.max(
    0,
    Math.min(width, finiteOr(input.grabOffset?.x ?? Math.round(width * 0.35), Math.round(width * 0.35))),
  );
  const grabY = Math.max(0, Math.min(FLOATING_HEADER_HEIGHT, finiteOr(input.grabOffset?.y ?? 16, 16)));
  const floatingRect = clampFloatingRect(
    {
      x: Math.round(pointer.x - grabX),
      y: Math.round(pointer.y - grabY),
      width,
      height,
    },
    viewport,
  );

  if (tearOff.kind === "armed") {
    return { stage: "tear-off-armed", edge: tearOff.edge, floatingRect };
  }

  const snap = resolveEdgeSnap({
    pointer,
    windowRect: floatingRect,
    shellRect,
    dock,
    source: "floating",
    activeSnap: input.activeSnap,
    split: input.split,
  });
  return { stage: "content", snap, floatingRect };
}

export interface TearOffDragHandoff {
  grabOffsetX: number;
  grabOffsetY: number;
}

export function computeTearOffDragHandoff(input: {
  continueDrag: boolean;
  grabOffsetX: number;
  grabOffsetY: number;
  floatingSize: { width: number; height: number };
}): TearOffDragHandoff | undefined {
  if (!input.continueDrag) return undefined;
  const width = Math.max(
    MIN_FLOATING_WIDTH,
    Math.round(finiteOr(input.floatingSize.width, DEFAULT_FLOATING_WIDTH)),
  );
  return {
    grabOffsetX: Math.round(Math.max(0, Math.min(width, finiteOr(input.grabOffsetX, width * 0.5)))),
    grabOffsetY: Math.round(
      Math.max(0, Math.min(FLOATING_HEADER_HEIGHT, finiteOr(input.grabOffsetY, 16))),
    ),
  };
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
