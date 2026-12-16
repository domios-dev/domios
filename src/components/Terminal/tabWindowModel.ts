import {
  DEFAULT_FLOATING_HEIGHT,
  DEFAULT_FLOATING_WIDTH,
  DOCKED_STACK_DIVIDER_HEIGHT,
  FLOATING_HEADER_HEIGHT,
  MIN_FLOATING_HEIGHT,
  MIN_FLOATING_WIDTH,
  clampFloatingRect,
  normalizeDockedRatios,
  type FloatingSurfaceRect,
  type ShellBounds,
  type SurfaceWindowMode,
  type SurfaceWindowState,
  type ViewportSize,
  getSurfaceEntry,
  tabSurface,
} from "../Apps/surfaceWindowModel";
import {
  UNSNAP_DRAG_THRESHOLD_PX,
  resolveEdgeSnap,
  type DockSnapContext,
  type EdgeSnapResult,
  type SnapPointer,
} from "../Apps/workspaceAppEdgeSnapModel";

export const TAB_BAR_NARROW_PILLS_PX = 560;
export const TAB_BAR_NARROW_USAGE_PX = 460;

export interface TabLayerVisibilityInput {
  mode: SurfaceWindowMode;
  isActiveTab: boolean;
  workspaceViewActive: boolean;
  workspaceCanvasVisible: boolean;
  coveredByOverlay: boolean;
  mainCovered?: boolean;
}

export interface TabLayerVisibility {
  isVisible: boolean;
  inert: boolean;
  dataLayerHidden: "true" | undefined;
  dataMotion: "paused" | undefined;
}

export function resolveTabLayerVisibility(input: TabLayerVisibilityInput): TabLayerVisibility {
  if (input.mode === "floating") {
    return {
      isVisible: true,
      inert: false,
      dataLayerHidden: undefined,
      dataMotion: undefined,
    };
  }
  if (input.mode === "docked") {
    const isVisible = input.workspaceViewActive;
    return {
      isVisible,
      inert: !isVisible,
      dataLayerHidden: isVisible ? undefined : "true",
      dataMotion: isVisible ? undefined : "paused",
    };
  }
  const isVisible = input.workspaceViewActive && input.isActiveTab && !input.workspaceCanvasVisible;
  const covered = input.coveredByOverlay || Boolean(input.mainCovered);
  return {
    isVisible,
    inert: !isVisible || input.coveredByOverlay,
    dataLayerHidden: !isVisible || covered ? "true" : undefined,
    dataMotion: !isVisible || covered ? "paused" : undefined,
  };
}

export interface DockedSurfaceSlot {
  index: number;
  count: number;
  topCss: string;
  heightCss: string;
  leftPx: number;
  topPx: number;
  widthPx: number;
  heightPx: number;
}

export interface DockedSurfaceStackMetrics {
  ratios: number[];
  slotsByKey: Map<string, DockedSurfaceSlot>;
  dividerTops: string[];
}

export function computeDockedSurfaceSlots(
  orderedKeys: readonly string[],
  dockedRatios: readonly number[],
  shellBounds: ShellBounds,
  splitWidth: number,
): DockedSurfaceStackMetrics {
  const count = orderedKeys.length;
  const ratios = normalizeDockedRatios(dockedRatios, count, shellBounds.height);
  const totalDividerPx = Math.max(0, count - 1) * DOCKED_STACK_DIVIDER_HEIGHT;
  const usableHeight = Math.max(1, shellBounds.height - totalDividerPx);
  const slotsByKey = new Map<string, DockedSurfaceSlot>();
  const dividerTops: string[] = [];

  const leftPx = Math.round(shellBounds.left + shellBounds.width - splitWidth);
  const widthPx = Math.round(splitWidth);
  const shellTop = Math.round(shellBounds.top);
  const shellBottom = Math.round(shellBounds.top + shellBounds.height);

  let prefix = 0;
  for (let i = 0; i < count; i += 1) {
    const key = orderedKeys[i];
    const ratio = ratios[i] ?? 1 / Math.max(1, count);
    const topCss =
      i === 0
        ? "0px"
        : `calc((100% - ${totalDividerPx}px) * ${prefix} + ${i * DOCKED_STACK_DIVIDER_HEIGHT}px)`;
    const heightCss = `calc((100% - ${totalDividerPx}px) * ${ratio})`;
    const topPx =
      i === 0
        ? shellTop
        : shellTop + Math.round(usableHeight * prefix + i * DOCKED_STACK_DIVIDER_HEIGHT);
    const heightPx =
      i === count - 1
        ? Math.max(1, shellBottom - topPx)
        : Math.max(1, Math.round(usableHeight * ratio));
    slotsByKey.set(key, {
      index: i,
      count,
      topCss,
      heightCss,
      leftPx,
      topPx,
      widthPx,
      heightPx,
    });
    prefix += ratio;
    if (i < count - 1) {
      dividerTops.push(
        `calc((100% - ${totalDividerPx}px) * ${prefix} + ${i * DOCKED_STACK_DIVIDER_HEIGHT}px)`,
      );
    }
  }

  return { ratios, slotsByKey, dividerTops };
}

export type TabSidebarClickBehavior = "focus-windowed" | "activate-full";

export function resolveTabSidebarClick(mode: SurfaceWindowMode | undefined): TabSidebarClickBehavior {
  return mode === "floating" || mode === "docked" ? "focus-windowed" : "activate-full";
}

export function resolveSidebarTabRowActive(input: {
  propIsActive: boolean;
  tabId: string;
  focusedTabId: string | null | undefined;
  windowState: SurfaceWindowState;
}): boolean {
  const { propIsActive, tabId, focusedTabId, windowState } = input;
  if (focusedTabId) {
    const focusedMode = getSurfaceEntry(windowState, tabSurface(focusedTabId))?.mode;
    if (focusedMode === "floating" || focusedMode === "docked") {
      return focusedTabId === tabId;
    }
  }
  const ownMode = getSurfaceEntry(windowState, tabSurface(tabId))?.mode;
  if (ownMode === "floating" || ownMode === "docked") {
    return false;
  }
  return propIsActive;
}

export type TabSidebarDragOutResolution =
  | { stage: "sidebar" }
  | { stage: "composer" }
  | {
      stage: "content";
      snap: EdgeSnapResult;
      floatingRect: FloatingSurfaceRect;
    };

export function resolveTabSidebarDragOut(input: {
  pointer: SnapPointer;
  sidebarRight: number;
  shellRect: ShellBounds;
  viewport: ViewportSize;
  overComposer: boolean;
  dock: DockSnapContext;
  activeSnap?: EdgeSnapResult | null;
  floatingSize?: { width: number; height: number };
  grabOffset?: { x: number; y: number };
  split?: boolean;
}): TabSidebarDragOutResolution {
  const { pointer, sidebarRight, shellRect, viewport, overComposer, dock } = input;
  if (
    !Number.isFinite(pointer.x) ||
    !Number.isFinite(pointer.y) ||
    !Number.isFinite(sidebarRight) ||
    pointer.x < sidebarRight + UNSNAP_DRAG_THRESHOLD_PX
  ) {
    return { stage: "sidebar" };
  }
  if (overComposer) {
    return { stage: "composer" };
  }

  const width = Math.max(
    MIN_FLOATING_WIDTH,
    Math.round(input.floatingSize?.width ?? DEFAULT_FLOATING_WIDTH),
  );
  const height = Math.max(
    MIN_FLOATING_HEIGHT,
    Math.round(input.floatingSize?.height ?? DEFAULT_FLOATING_HEIGHT),
  );
  const grabX = Math.max(0, Math.min(width, input.grabOffset?.x ?? Math.round(width * 0.35)));
  const grabY = Math.max(0, Math.min(FLOATING_HEADER_HEIGHT, input.grabOffset?.y ?? 16));

  const floatingRect = clampFloatingRect(
    {
      x: Math.round(pointer.x - grabX),
      y: Math.round(pointer.y - grabY),
      width,
      height,
    },
    viewport,
  );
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
