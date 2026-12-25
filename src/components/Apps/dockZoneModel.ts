import { msg } from "../../i18n";
import {
  DOCKED_STACK_DIVIDER_HEIGHT,
  equalDockedRatios,
  finiteOr,
  MAIN_MIN_HEIGHT,
  MAIN_MIN_WIDTH,
  MIN_DOCKED_PANE_HEIGHT,
  normalizeDockedRatios,
  resizeDockedStackRatios,
  SPLIT_DIVIDER_WIDTH,
  type ShellBounds,
  type ViewportSize,
} from "./surfaceWindowGeometry";
import {
  createMainSplit,
  MAIN_LEAF,
  removeSplitLeaf,
  solveSplitLayout,
  splitMinSize,
  visibleSplitTree,
  type SplitDividerSpec,
  type SplitNode,
} from "./splitTreeModel";

export type DockZone = "top" | "right" | "bottom" | "bottom-right";
export type DockZoneAxis = "horizontal" | "vertical";
export type DockPlacementAction = "dock" | "undock" | "focus";
export type DockPlacementActor = "agent" | "owner";
export type UndockTarget = "tab" | "floating";

export const DOCK_ZONES: readonly DockZone[] = ["top", "right", "bottom", "bottom-right"];
export const CLAMP_SHRINK_ORDER: readonly DockZone[] = ["bottom-right", "top", "bottom", "right"];

export const ZONE_MAX_SURFACES: Readonly<Record<DockZone, number>> = {
  top: 3,
  right: 3,
  bottom: 3,
  "bottom-right": 2,
};

/** Only live keys take a slot: a closed or undocked surface's stale key never blocks a dock. */
export function zoneHasRoomFor(
  zone: DockZone,
  order: readonly string[],
  key: string,
  isLiveKey: (key: string) => boolean,
): boolean {
  if (order.includes(key)) return true;
  let live = 0;
  for (const k of order) if (isLiveKey(k)) live += 1;
  return live < ZONE_MAX_SURFACES[zone];
}

export const ZONE_AXIS: Readonly<Record<DockZone, DockZoneAxis>> = {
  top: "horizontal",
  right: "vertical",
  bottom: "horizontal",
  "bottom-right": "vertical",
};

export const ZONE_LABELS: Readonly<Record<DockZone, string>> = {
  top: msg("Top"),
  right: msg("Right"),
  bottom: msg("Bottom"),
  "bottom-right": msg("Bottom-right"),
};

export const DOCK_DIVIDER_SIZE = SPLIT_DIVIDER_WIDTH;
export const CROSS_JUNCTION_SIZE = 9;

export const MIN_TOP_HEIGHT = 120;
export const DEFAULT_TOP_MIN_HEIGHT = 140;
export const DEFAULT_TOP_MAX_HEIGHT = 240;
export const DEFAULT_TOP_HEIGHT_RATIO = 0.2;

export const MIN_RIGHT_WIDTH = 320;

export const MIN_BOTTOM_HEIGHT = 140;
export const DEFAULT_BOTTOM_MIN_HEIGHT = 200;
export const DEFAULT_BOTTOM_MAX_HEIGHT = 320;
export const DEFAULT_BOTTOM_HEIGHT_RATIO = 0.28;

export const MIN_CORNER_HEIGHT = 140;
export const DEFAULT_CORNER_ONLY_HEIGHT = 260;

export const MIN_HORIZONTAL_PANE_WIDTH = 320;
export const MIN_VERTICAL_PANE_HEIGHT = MIN_DOCKED_PANE_HEIGHT;

export const DOCK_SNAP_BAND_PX = 32;
export const CORNER_SNAP_SIZE_PX = 64;

const VALID_DOCK_ZONES = new Set<string>(DOCK_ZONES);

export function isDockZone(value: unknown): value is DockZone {
  return typeof value === "string" && VALID_DOCK_ZONES.has(value);
}

export function normalizeDockZone(value: unknown): DockZone | null {
  if (value === "corner") return "bottom-right";
  return isDockZone(value) ? value : null;
}

export interface DockZoneState {
  zone: DockZone;
  order: string[];
  ratios: number[];
  size: number | null;
  hidden: string[];
  openedAt: number;
}

/** One workspace's layout: the edge docks plus the split tree of the centre cell. */
export type DockZonesMap = Record<DockZone, DockZoneState> & { split: SplitNode };

export function createEmptyDockZone(zone: DockZone): DockZoneState {
  return {
    zone,
    order: [],
    ratios: [],
    size: null,
    hidden: [],
    openedAt: 0,
  };
}

export function createEmptyDockZones(): DockZonesMap {
  return {
    top: createEmptyDockZone("top"),
    right: createEmptyDockZone("right"),
    bottom: createEmptyDockZone("bottom"),
    "bottom-right": createEmptyDockZone("bottom-right"),
    split: createMainSplit(),
  };
}

export function cloneDockZones(zones: DockZonesMap): DockZonesMap {
  return {
    top: {
      ...zones.top,
      order: [...zones.top.order],
      ratios: [...zones.top.ratios],
      hidden: [...zones.top.hidden],
    },
    right: {
      ...zones.right,
      order: [...zones.right.order],
      ratios: [...zones.right.ratios],
      hidden: [...zones.right.hidden],
    },
    bottom: {
      ...zones.bottom,
      order: [...zones.bottom.order],
      ratios: [...zones.bottom.ratios],
      hidden: [...zones.bottom.hidden],
    },
    "bottom-right": {
      ...zones["bottom-right"],
      order: [...zones["bottom-right"].order],
      ratios: [...zones["bottom-right"].ratios],
      hidden: [...zones["bottom-right"].hidden],
    },
    split: zones.split,
  };
}

export function findSurfaceZone(zones: DockZonesMap, key: string): DockZone | null {
  for (const zone of DOCK_ZONES) {
    if (zones[zone].order.includes(key)) return zone;
  }
  return null;
}

export function isSurfaceHiddenInZones(zones: DockZonesMap, key: string): boolean {
  const zone = findSurfaceZone(zones, key);
  if (!zone) return false;
  return zones[zone].hidden.includes(key);
}

export function minPaneSizeForZone(zone: DockZone): number {
  return ZONE_AXIS[zone] === "horizontal" ? MIN_HORIZONTAL_PANE_WIDTH : MIN_VERTICAL_PANE_HEIGHT;
}

export function normalizeZoneRatios(
  zone: DockZone,
  ratios: readonly number[],
  count: number,
  axisSpanPx: number,
): number[] {
  if (count <= 0) return [];
  if (count === 1) return [1];
  const minPanePx = minPaneSizeForZone(zone);
  const safeSpan = Math.max(1, finiteOr(axisSpanPx, minPanePx * count));
  const usable = Math.max(1, safeSpan - (count - 1) * DOCKED_STACK_DIVIDER_HEIGHT);
  const minRatio = Math.min(1 / count, minPanePx / usable);

  const valid =
    ratios.length === count &&
    ratios.every((value) => typeof value === "number" && Number.isFinite(value) && value > 0);
  const raw = valid ? [...ratios] : equalDockedRatios(count);
  const sum = raw.reduce((acc, value) => acc + value, 0);
  const result = sum > 0 ? raw.map((value) => value / sum) : equalDockedRatios(count);
  const locked = new Array<boolean>(count).fill(false);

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

export function resizeZoneRatios(
  zone: DockZone,
  ratios: readonly number[],
  dividerIndex: number,
  deltaPx: number,
  axisSpanPx: number,
): number[] {
  if (ZONE_AXIS[zone] === "vertical") {
    return resizeDockedStackRatios(ratios, dividerIndex, deltaPx, axisSpanPx);
  }
  const count = ratios.length;
  if (count < 2 || dividerIndex < 0 || dividerIndex >= count - 1) {
    return normalizeZoneRatios(zone, ratios, count, axisSpanPx);
  }
  const base = normalizeZoneRatios(zone, ratios, count, axisSpanPx);
  const safeSpan = Math.max(1, finiteOr(axisSpanPx, MIN_HORIZONTAL_PANE_WIDTH * count));
  const usable = Math.max(1, safeSpan - (count - 1) * DOCKED_STACK_DIVIDER_HEIGHT);
  const minRatio = Math.min(1 / count, MIN_HORIZONTAL_PANE_WIDTH / usable);
  const deltaRatio = finiteOr(deltaPx, 0) / usable;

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

export function defaultRightColWidth(viewportWidth: number): number {
  const safe = finiteOr(viewportWidth, 1440);
  if (safe <= 1360) return 400;
  if (safe >= 1680) return 520;
  return 440;
}

export function defaultTopHeight(shellHeight: number): number {
  const safe = Math.max(MIN_TOP_HEIGHT, finiteOr(shellHeight, 800));
  const target = Math.round(safe * DEFAULT_TOP_HEIGHT_RATIO);
  return Math.max(DEFAULT_TOP_MIN_HEIGHT, Math.min(DEFAULT_TOP_MAX_HEIGHT, target));
}

export function defaultBottomRowHeight(shellHeight: number): number {
  const safe = Math.max(MIN_BOTTOM_HEIGHT, finiteOr(shellHeight, 800));
  const target = Math.round(safe * DEFAULT_BOTTOM_HEIGHT_RATIO);
  return Math.max(DEFAULT_BOTTOM_MIN_HEIGHT, Math.min(DEFAULT_BOTTOM_MAX_HEIGHT, target));
}

// Track sizes keep only their own minimum; the span bound just rejects garbage. The layout
// solver limits each track by the minimums of the panes across its divider.
function clampTrackSize(size: number, fallback: number, min: number, span: number): number {
  const upper = Number.isFinite(span) ? Math.max(min, Math.round(span)) : Number.POSITIVE_INFINITY;
  return Math.max(min, Math.min(upper, Math.round(finiteOr(size, fallback))));
}

export function clampTopHeight(height: number, shellHeight: number): number {
  return clampTrackSize(height, defaultTopHeight(shellHeight), MIN_TOP_HEIGHT, shellHeight);
}

export function clampRightColWidth(width: number, viewportWidth: number): number {
  return clampTrackSize(width, defaultRightColWidth(viewportWidth), MIN_RIGHT_WIDTH, viewportWidth);
}

export function clampBottomRowHeight(height: number, shellHeight: number): number {
  return clampTrackSize(height, defaultBottomRowHeight(shellHeight), MIN_BOTTOM_HEIGHT, shellHeight);
}

/** Smallest span a docked stack of `count` panes needs along its zone axis. */
export function zoneStackMinSpan(zone: DockZone, count: number): number {
  if (count <= 0) return 0;
  return count * minPaneSizeForZone(zone) + (count - 1) * DOCK_DIVIDER_SIZE;
}

/** Clamps a dragged outer-divider value to the bounds the current layout allows. */
export function clampOuterDividerValue(
  divider: Pick<OuterDividerSpec, "min" | "max" | "value">,
  value: number,
): number {
  return Math.max(divider.min, Math.min(divider.max, Math.round(finiteOr(value, divider.value))));
}

export interface LayoutRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface DockedZoneSlot {
  key: string;
  zone: DockZone | "split";
  axis: DockZoneAxis;
  index: number;
  count: number;
  rect: LayoutRect;
  /** Viewport-relative coordinates (shellBounds.left + rect.left, shellBounds.top + rect.top). */
  leftPx: number;
  topPx: number;
  widthPx: number;
  heightPx: number;
  /** Compatibility fields for CSS relative offsets inside right-only consumers. */
  topCss: string;
  heightCss: string;
}

export type OuterDividerTrack = "top" | "right" | "bottom";

export interface OuterDividerSpec {
  id: string;
  track: OuterDividerTrack;
  orientation: "horizontal" | "vertical";
  rect: LayoutRect;
  value: number;
  min: number;
  max: number;
}

export interface InnerDividerSpec {
  id: string;
  zone: DockZone;
  dividerIndex: number;
  orientation: "horizontal" | "vertical";
  rect: LayoutRect;
  upperRatio: number;
  pairTotal: number;
  minRatio: number;
}

export interface CrossJunctionSpec {
  rect: LayoutRect;
  centerX: number;
  centerY: number;
}

export interface DockLayoutInput {
  shell: ShellBounds;
  sidebarWidth: number;
  zones: DockZonesMap;
  liveKeys: ReadonlySet<string>;
  viewport: ViewportSize;
}

export interface DockLayoutSolution {
  autoHiddenZones: Set<DockZone>;
  effectiveSizes: {
    topHeight: number;
    rightColWidth: number;
    bottomRowHeight: number;
  };
  visibleKeysByZone: Record<DockZone, string[]>;
  visibleRatiosByZone: Record<DockZone, number[]>;
  zoneRects: Record<DockZone, LayoutRect | null>;
  /** The whole centre cell; `mainRect` is the main pane inside it. */
  centerRect: LayoutRect;
  mainRect: LayoutRect;
  splitDividers: SplitDividerSpec[];
  autoHiddenSplitKeys: string[];
  sidebarRect: LayoutRect;
  slotsByKey: Map<string, DockedZoneSlot>;
  outerDividers: OuterDividerSpec[];
  innerDividers: InnerDividerSpec[];
  crossJunction: CrossJunctionSpec | null;
  /** True when Bottom-right corner is the only active zone below Top and renders as right column. */
  cornerFallbackAsRight: boolean;
}

function visibleKeysInZone(zone: DockZoneState, liveKeys: ReadonlySet<string>): {
  keys: string[];
  ratios: number[];
} {
  const hiddenSet = new Set(zone.hidden);
  const keys: string[] = [];
  const rawRatios: number[] = [];
  const aligned = zone.ratios.length === zone.order.length;
  for (let i = 0; i < zone.order.length; i += 1) {
    const key = zone.order[i];
    if (!liveKeys.has(key) || hiddenSet.has(key)) continue;
    keys.push(key);
    if (aligned) rawRatios.push(zone.ratios[i]);
  }
  return {
    keys,
    ratios: aligned ? rawRatios : equalDockedRatios(keys.length),
  };
}

function pickMostRecentZone(candidates: DockZone[], zones: DockZonesMap): DockZone | null {
  if (candidates.length === 0) return null;
  let chosen = candidates[0];
  let bestOpened = zones[chosen].openedAt;
  let bestTie = CLAMP_SHRINK_ORDER.indexOf(chosen);
  for (let i = 1; i < candidates.length; i += 1) {
    const z = candidates[i];
    const opened = zones[z].openedAt;
    const tie = CLAMP_SHRINK_ORDER.indexOf(z);
    if (opened > bestOpened || (opened === bestOpened && tie < bestTie)) {
      chosen = z;
      bestOpened = opened;
      bestTie = tie;
    }
  }
  return chosen;
}

export function solveDockLayout(input: DockLayoutInput): DockLayoutSolution {
  const shellW = Math.max(1, Math.round(finiteOr(input.shell.width, input.viewport.width)));
  const shellH = Math.max(1, Math.round(finiteOr(input.shell.height, input.viewport.height)));
  const shellLeft = Math.round(finiteOr(input.shell.left, 0));
  const shellTop = Math.round(finiteOr(input.shell.top, 0));
  const sidebarW = Math.max(0, Math.min(shellW, Math.round(finiteOr(input.sidebarWidth, 0))));

  const areaLeft = sidebarW;
  const areaW = Math.max(1, shellW - areaLeft);

  const baseVisible: Record<DockZone, { keys: string[]; ratios: number[] }> = {
    top: visibleKeysInZone(input.zones.top, input.liveKeys),
    right: visibleKeysInZone(input.zones.right, input.liveKeys),
    bottom: visibleKeysInZone(input.zones.bottom, input.liveKeys),
    "bottom-right": visibleKeysInZone(input.zones["bottom-right"], input.liveKeys),
  };

  const splitLiveKeys = new Set([...input.liveKeys, MAIN_LEAF]);
  const splitMin = splitMinSize(visibleSplitTree(input.zones.split, splitLiveKeys));
  // Docks shrink to keep the centre cell's split panes visible; only Main's own minimum hides docks.
  const centerMinW = Math.max(MAIN_MIN_WIDTH, splitMin.width);
  const centerMinH = Math.max(MAIN_MIN_HEIGHT, splitMin.height);

  const autoHiddenZones = new Set<DockZone>();
  let hasTop = false;
  let hasRight = false;
  let hasBottom = false;
  let hasCorner = false;
  let topH = 0;
  let rightW = 0;
  let bottomH = 0;

  for (let attempt = 0; attempt <= DOCK_ZONES.length; attempt += 1) {
    hasTop = !autoHiddenZones.has("top") && baseVisible.top.keys.length > 0;
    hasRight = !autoHiddenZones.has("right") && baseVisible.right.keys.length > 0;
    hasBottom = !autoHiddenZones.has("bottom") && baseVisible.bottom.keys.length > 0;
    hasCorner = !autoHiddenZones.has("bottom-right") && baseVisible["bottom-right"].keys.length > 0;

    topH = hasTop
      ? clampTopHeight(input.zones.top.size ?? defaultTopHeight(shellH), shellH)
      : 0;

    const needsRightTrack = hasRight || hasCorner;
    rightW = needsRightTrack
      ? clampRightColWidth(
          input.zones.right.size ?? defaultRightColWidth(input.viewport.width),
          input.viewport.width,
        )
      : 0;

    if (hasBottom) {
      bottomH = clampBottomRowHeight(
        input.zones.bottom.size ?? defaultBottomRowHeight(shellH),
        shellH,
      );
    } else if (hasRight && hasCorner) {
      const savedCornerH = input.zones.bottom.size ?? input.zones["bottom-right"].size;
      const desired = savedCornerH ?? DEFAULT_CORNER_ONLY_HEIGHT;
      const bodyAvail = Math.max(
        MIN_CORNER_HEIGHT,
        shellH - (hasTop ? topH + DOCK_DIVIDER_SIZE : 0) - DOCK_DIVIDER_SIZE - MIN_VERTICAL_PANE_HEIGHT,
      );
      bottomH = Math.max(MIN_CORNER_HEIGHT, Math.min(bodyAvail, Math.round(desired)));
    } else {
      bottomH = 0;
    }

    // Horizontal clamping (shrink corner/right toward MIN_RIGHT_WIDTH).
    const bottomAndCornerOnly = !hasRight && hasBottom && hasCorner;
    if (needsRightTrack) {
      const minLeftShare = bottomAndCornerOnly ? MIN_HORIZONTAL_PANE_WIDTH : centerMinW;
      const leftShare = areaW - rightW - DOCK_DIVIDER_SIZE;
      if (leftShare < minLeftShare) {
        const shrinkable = Math.max(0, rightW - MIN_RIGHT_WIDTH);
        rightW -= Math.min(shrinkable, minLeftShare - leftShare);
      }
    }

    // Vertical clamping in Iris §2 order: corner -> top -> bottom -> right.
    const topOverhead = hasTop ? topH + DOCK_DIVIDER_SIZE : 0;
    const bottomOverhead = hasBottom ? bottomH + DOCK_DIVIDER_SIZE : 0;
    let mainH = shellH - topOverhead - bottomOverhead;

    if (mainH < centerMinH) {
      let deficit = centerMinH - mainH;
      if (hasTop && deficit > 0) {
        const cut = Math.min(deficit, Math.max(0, topH - MIN_TOP_HEIGHT));
        topH -= cut;
        deficit -= cut;
      }
      if (hasBottom && deficit > 0) {
        const cut = Math.min(deficit, Math.max(0, bottomH - MIN_BOTTOM_HEIGHT));
        bottomH -= cut;
        deficit -= cut;
      }
      mainH = shellH - (hasTop ? topH + DOCK_DIVIDER_SIZE : 0) - (hasBottom ? bottomH + DOCK_DIVIDER_SIZE : 0);
    }

    // Right + corner without Bottom: ensure both Right and Corner keep MIN_VERTICAL_PANE_HEIGHT (140).
    let rightCornerTight = false;
    if (hasRight && hasCorner && !hasBottom) {
      let bodyH = shellH - (hasTop ? topH + DOCK_DIVIDER_SIZE : 0);
      const maxCorner = bodyH - DOCK_DIVIDER_SIZE - MIN_VERTICAL_PANE_HEIGHT;
      if (bottomH > maxCorner) {
        bottomH = Math.max(MIN_CORNER_HEIGHT, maxCorner);
      }
      if (bodyH - DOCK_DIVIDER_SIZE - bottomH < MIN_VERTICAL_PANE_HEIGHT && hasTop) {
        const needed = MIN_VERTICAL_PANE_HEIGHT + DOCK_DIVIDER_SIZE + bottomH - bodyH;
        const cut = Math.min(needed, Math.max(0, topH - MIN_TOP_HEIGHT));
        topH -= cut;
        bodyH = shellH - (topH + DOCK_DIVIDER_SIZE);
      }
      rightCornerTight = bodyH - DOCK_DIVIDER_SIZE < MIN_VERTICAL_PANE_HEIGHT + MIN_CORNER_HEIGHT;
    }

    const leftShareAfter = needsRightTrack ? areaW - rightW - DOCK_DIVIDER_SIZE : areaW;
    const minLeftRequired = bottomAndCornerOnly ? MIN_HORIZONTAL_PANE_WIDTH : MAIN_MIN_WIDTH;
    const horizontalViolated = needsRightTrack && leftShareAfter < minLeftRequired;
    const verticalViolated = mainH < MAIN_MIN_HEIGHT || rightCornerTight;

    if (!horizontalViolated && !verticalViolated) {
      break;
    }

    const contributors: DockZone[] = [];
    if (horizontalViolated) {
      if (hasRight) contributors.push("right");
      if (hasCorner) contributors.push("bottom-right");
    }
    if (verticalViolated) {
      if (hasTop) contributors.push("top");
      if (hasBottom) contributors.push("bottom");
      if (rightCornerTight) {
        if (hasRight && !contributors.includes("right")) contributors.push("right");
        if (hasCorner && !contributors.includes("bottom-right")) contributors.push("bottom-right");
      }
    }

    const toHide = pickMostRecentZone(contributors, input.zones);
    if (!toHide) break;
    autoHiddenZones.add(toHide);
  }

  const zoneRects: Record<DockZone, LayoutRect | null> = {
    top: null,
    right: null,
    bottom: null,
    "bottom-right": null,
  };
  const outerDividers: OuterDividerSpec[] = [];
  let crossJunction: CrossJunctionSpec | null = null;

  const bodyTop = hasTop ? topH + DOCK_DIVIDER_SIZE : 0;
  const bodyH = Math.max(1, shellH - bodyTop);

  // No fixed caps: each divider moves until the panes across it reach their own minimums.
  const cornerFallbackAsRight = !hasRight && !hasBottom && hasCorner;
  const stackMin = (zone: DockZone): number => zoneStackMinSpan(zone, baseVisible[zone].keys.length);
  const leftOfRightMin = Math.max(
    hasRight || cornerFallbackAsRight ? centerMinW : 0,
    hasBottom ? stackMin("bottom") : 0,
  );
  const rightMax = Math.max(MIN_RIGHT_WIDTH, rightW, areaW - DOCK_DIVIDER_SIZE - leftOfRightMin);
  const aboveBottomMin = Math.max(centerMinH, hasRight && hasCorner ? stackMin("right") : 0);
  const bottomMax = Math.max(MIN_BOTTOM_HEIGHT, bottomH, bodyH - DOCK_DIVIDER_SIZE - aboveBottomMin);
  const cornerMax = Math.max(MIN_CORNER_HEIGHT, bottomH, bodyH - DOCK_DIVIDER_SIZE - stackMin("right"));
  const mainColumnMin = centerMinH + (hasBottom ? bottomH + DOCK_DIVIDER_SIZE : 0);
  const sideColumnMin = hasRight
    ? stackMin("right") + (hasCorner ? DOCK_DIVIDER_SIZE + bottomH : 0)
    : cornerFallbackAsRight
      ? stackMin("bottom-right")
      : 0;
  const topMax = Math.max(
    MIN_TOP_HEIGHT,
    topH,
    shellH - DOCK_DIVIDER_SIZE - Math.max(mainColumnMin, sideColumnMin),
  );

  if (hasTop) {
    zoneRects.top = { left: 0, top: 0, width: shellW, height: topH };
    outerDividers.push({
      id: "outer-top",
      track: "top",
      orientation: "horizontal",
      rect: { left: 0, top: topH, width: shellW, height: DOCK_DIVIDER_SIZE },
      value: topH,
      min: MIN_TOP_HEIGHT,
      max: topMax,
    });
  }

  const sidebarRect: LayoutRect = {
    left: 0,
    top: bodyTop,
    width: areaLeft,
    height: bodyH,
  };

  let mainRect: LayoutRect;

  if (!hasRight && !hasBottom && !hasCorner) {
    mainRect = { left: areaLeft, top: bodyTop, width: areaW, height: bodyH };
  } else if (hasRight && !hasBottom && !hasCorner) {
    const mainW = Math.max(1, areaW - rightW - DOCK_DIVIDER_SIZE);
    const actualRightW = Math.max(1, areaW - mainW - DOCK_DIVIDER_SIZE);
    mainRect = { left: areaLeft, top: bodyTop, width: mainW, height: bodyH };
    zoneRects.right = {
      left: areaLeft + mainW + DOCK_DIVIDER_SIZE,
      top: bodyTop,
      width: actualRightW,
      height: bodyH,
    };
    outerDividers.push({
      id: "outer-right",
      track: "right",
      orientation: "vertical",
      rect: { left: areaLeft + mainW, top: bodyTop, width: DOCK_DIVIDER_SIZE, height: bodyH },
      value: actualRightW,
      min: MIN_RIGHT_WIDTH,
      max: rightMax,
    });
  } else if (!hasRight && hasBottom && !hasCorner) {
    const mainH = Math.max(1, bodyH - bottomH - DOCK_DIVIDER_SIZE);
    const actualBottomH = Math.max(1, bodyH - mainH - DOCK_DIVIDER_SIZE);
    mainRect = { left: areaLeft, top: bodyTop, width: areaW, height: mainH };
    zoneRects.bottom = {
      left: areaLeft,
      top: bodyTop + mainH + DOCK_DIVIDER_SIZE,
      width: areaW,
      height: actualBottomH,
    };
    outerDividers.push({
      id: "outer-bottom",
      track: "bottom",
      orientation: "horizontal",
      rect: { left: areaLeft, top: bodyTop + mainH, width: areaW, height: DOCK_DIVIDER_SIZE },
      value: actualBottomH,
      min: MIN_BOTTOM_HEIGHT,
      max: bottomMax,
    });
  } else if (cornerFallbackAsRight) {
    const mainW = Math.max(1, areaW - rightW - DOCK_DIVIDER_SIZE);
    const actualRightW = Math.max(1, areaW - mainW - DOCK_DIVIDER_SIZE);
    mainRect = { left: areaLeft, top: bodyTop, width: mainW, height: bodyH };
    zoneRects["bottom-right"] = {
      left: areaLeft + mainW + DOCK_DIVIDER_SIZE,
      top: bodyTop,
      width: actualRightW,
      height: bodyH,
    };
    outerDividers.push({
      id: "outer-right",
      track: "right",
      orientation: "vertical",
      rect: { left: areaLeft + mainW, top: bodyTop, width: DOCK_DIVIDER_SIZE, height: bodyH },
      value: actualRightW,
      min: MIN_RIGHT_WIDTH,
      max: rightMax,
    });
  } else if (hasRight && hasBottom && !hasCorner) {
    const mainW = Math.max(1, areaW - rightW - DOCK_DIVIDER_SIZE);
    const actualRightW = Math.max(1, areaW - mainW - DOCK_DIVIDER_SIZE);
    const mainH = Math.max(1, bodyH - bottomH - DOCK_DIVIDER_SIZE);
    const actualBottomH = Math.max(1, bodyH - mainH - DOCK_DIVIDER_SIZE);
    mainRect = { left: areaLeft, top: bodyTop, width: mainW, height: mainH };
    zoneRects.bottom = {
      left: areaLeft,
      top: bodyTop + mainH + DOCK_DIVIDER_SIZE,
      width: mainW,
      height: actualBottomH,
    };
    zoneRects.right = {
      left: areaLeft + mainW + DOCK_DIVIDER_SIZE,
      top: bodyTop,
      width: actualRightW,
      height: bodyH,
    };
    outerDividers.push(
      {
        id: "outer-right",
        track: "right",
        orientation: "vertical",
        rect: { left: areaLeft + mainW, top: bodyTop, width: DOCK_DIVIDER_SIZE, height: bodyH },
        value: actualRightW,
        min: MIN_RIGHT_WIDTH,
        max: rightMax,
      },
      {
        id: "outer-bottom",
        track: "bottom",
        orientation: "horizontal",
        rect: { left: areaLeft, top: bodyTop + mainH, width: mainW, height: DOCK_DIVIDER_SIZE },
        value: actualBottomH,
        min: MIN_BOTTOM_HEIGHT,
        max: bottomMax,
      },
    );
  } else if (hasRight && !hasBottom && hasCorner) {
    const mainW = Math.max(1, areaW - rightW - DOCK_DIVIDER_SIZE);
    const actualRightW = Math.max(1, areaW - mainW - DOCK_DIVIDER_SIZE);
    const rightH = Math.max(1, bodyH - bottomH - DOCK_DIVIDER_SIZE);
    const actualCornerH = Math.max(1, bodyH - rightH - DOCK_DIVIDER_SIZE);
    const rightLeft = areaLeft + mainW + DOCK_DIVIDER_SIZE;
    mainRect = { left: areaLeft, top: bodyTop, width: mainW, height: bodyH };
    zoneRects.right = { left: rightLeft, top: bodyTop, width: actualRightW, height: rightH };
    zoneRects["bottom-right"] = {
      left: rightLeft,
      top: bodyTop + rightH + DOCK_DIVIDER_SIZE,
      width: actualRightW,
      height: actualCornerH,
    };
    outerDividers.push(
      {
        id: "outer-right",
        track: "right",
        orientation: "vertical",
        rect: { left: areaLeft + mainW, top: bodyTop, width: DOCK_DIVIDER_SIZE, height: bodyH },
        value: actualRightW,
        min: MIN_RIGHT_WIDTH,
        max: rightMax,
      },
      {
        id: "outer-bottom",
        track: "bottom",
        orientation: "horizontal",
        rect: { left: rightLeft, top: bodyTop + rightH, width: actualRightW, height: DOCK_DIVIDER_SIZE },
        value: actualCornerH,
        min: MIN_CORNER_HEIGHT,
        max: cornerMax,
      },
    );
  } else if (!hasRight && hasBottom && hasCorner) {
    const mainH = Math.max(1, bodyH - bottomH - DOCK_DIVIDER_SIZE);
    const actualBottomH = Math.max(1, bodyH - mainH - DOCK_DIVIDER_SIZE);
    const bottomW = Math.max(1, areaW - rightW - DOCK_DIVIDER_SIZE);
    const actualCornerW = Math.max(1, areaW - bottomW - DOCK_DIVIDER_SIZE);
    const bottomTop = bodyTop + mainH + DOCK_DIVIDER_SIZE;
    mainRect = { left: areaLeft, top: bodyTop, width: areaW, height: mainH };
    zoneRects.bottom = { left: areaLeft, top: bottomTop, width: bottomW, height: actualBottomH };
    zoneRects["bottom-right"] = {
      left: areaLeft + bottomW + DOCK_DIVIDER_SIZE,
      top: bottomTop,
      width: actualCornerW,
      height: actualBottomH,
    };
    outerDividers.push(
      {
        id: "outer-bottom",
        track: "bottom",
        orientation: "horizontal",
        rect: { left: areaLeft, top: bodyTop + mainH, width: areaW, height: DOCK_DIVIDER_SIZE },
        value: actualBottomH,
        min: MIN_BOTTOM_HEIGHT,
        max: bottomMax,
      },
      {
        id: "outer-right",
        track: "right",
        orientation: "vertical",
        rect: {
          left: areaLeft + bottomW,
          top: bottomTop,
          width: DOCK_DIVIDER_SIZE,
          height: actualBottomH,
        },
        value: actualCornerW,
        min: MIN_RIGHT_WIDTH,
        max: rightMax,
      },
    );
  } else {
    // Full 2x2: Right + Bottom + Corner.
    const mainW = Math.max(1, areaW - rightW - DOCK_DIVIDER_SIZE);
    const actualRightW = Math.max(1, areaW - mainW - DOCK_DIVIDER_SIZE);
    const mainH = Math.max(1, bodyH - bottomH - DOCK_DIVIDER_SIZE);
    const actualBottomH = Math.max(1, bodyH - mainH - DOCK_DIVIDER_SIZE);
    const rightLeft = areaLeft + mainW + DOCK_DIVIDER_SIZE;
    const bottomTop = bodyTop + mainH + DOCK_DIVIDER_SIZE;
    mainRect = { left: areaLeft, top: bodyTop, width: mainW, height: mainH };
    zoneRects.right = { left: rightLeft, top: bodyTop, width: actualRightW, height: mainH };
    zoneRects.bottom = { left: areaLeft, top: bottomTop, width: mainW, height: actualBottomH };
    zoneRects["bottom-right"] = {
      left: rightLeft,
      top: bottomTop,
      width: actualRightW,
      height: actualBottomH,
    };
    outerDividers.push(
      {
        id: "outer-right",
        track: "right",
        orientation: "vertical",
        rect: { left: areaLeft + mainW, top: bodyTop, width: DOCK_DIVIDER_SIZE, height: bodyH },
        value: actualRightW,
        min: MIN_RIGHT_WIDTH,
        max: rightMax,
      },
      {
        id: "outer-bottom",
        track: "bottom",
        orientation: "horizontal",
        rect: { left: areaLeft, top: bodyTop + mainH, width: areaW, height: DOCK_DIVIDER_SIZE },
        value: actualBottomH,
        min: MIN_BOTTOM_HEIGHT,
        max: bottomMax,
      },
    );
    const centerX = areaLeft + mainW + Math.floor(DOCK_DIVIDER_SIZE / 2);
    const centerY = bodyTop + mainH + Math.floor(DOCK_DIVIDER_SIZE / 2);
    const half = Math.floor(CROSS_JUNCTION_SIZE / 2);
    crossJunction = {
      centerX,
      centerY,
      rect: {
        left: centerX - half,
        top: centerY - half,
        width: CROSS_JUNCTION_SIZE,
        height: CROSS_JUNCTION_SIZE,
      },
    };
  }

  const visibleKeysByZone: Record<DockZone, string[]> = {
    top: hasTop ? baseVisible.top.keys : [],
    right: hasRight ? baseVisible.right.keys : [],
    bottom: hasBottom ? baseVisible.bottom.keys : [],
    "bottom-right": hasCorner ? baseVisible["bottom-right"].keys : [],
  };
  const visibleRatiosByZone: Record<DockZone, number[]> = {
    top: [],
    right: [],
    bottom: [],
    "bottom-right": [],
  };
  const slotsByKey = new Map<string, DockedZoneSlot>();
  const innerDividers: InnerDividerSpec[] = [];

  for (const zone of DOCK_ZONES) {
    const rect = zoneRects[zone];
    const keys = visibleKeysByZone[zone];
    if (!rect || keys.length === 0) continue;
    const axis = ZONE_AXIS[zone];
    const span = axis === "horizontal" ? rect.width : rect.height;
    const ratios = normalizeZoneRatios(zone, baseVisible[zone].ratios, keys.length, span);
    visibleRatiosByZone[zone] = ratios;

    const totalDividerPx = Math.max(0, keys.length - 1) * DOCK_DIVIDER_SIZE;
    const usableSpan = Math.max(1, span - totalDividerPx);
    const minPanePx = minPaneSizeForZone(zone);
    const minRatio = keys.length <= 1 ? 1 : Math.min(1 / keys.length, minPanePx / usableSpan);

    let cursor = axis === "horizontal" ? rect.left : rect.top;
    const endCoord = axis === "horizontal" ? rect.left + rect.width : rect.top + rect.height;
    let prefix = 0;

    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      const ratio = ratios[i] ?? 1 / keys.length;
      const paneSpan =
        i === keys.length - 1
          ? Math.max(1, endCoord - cursor)
          : Math.max(1, Math.round(usableSpan * ratio));
      const paneRect: LayoutRect =
        axis === "horizontal"
          ? { left: cursor, top: rect.top, width: paneSpan, height: rect.height }
          : { left: rect.left, top: cursor, width: rect.width, height: paneSpan };

      slotsByKey.set(key, {
        key,
        zone,
        axis,
        index: i,
        count: keys.length,
        rect: paneRect,
        leftPx: shellLeft + paneRect.left,
        topPx: shellTop + paneRect.top,
        widthPx: paneRect.width,
        heightPx: paneRect.height,
        topCss: `${paneRect.top}px`,
        heightCss: `${paneRect.height}px`,
      });

      cursor += paneSpan;
      prefix += ratio;
      if (i < keys.length - 1) {
        const dividerRect: LayoutRect =
          axis === "horizontal"
            ? { left: cursor, top: rect.top, width: DOCK_DIVIDER_SIZE, height: rect.height }
            : { left: rect.left, top: cursor, width: rect.width, height: DOCK_DIVIDER_SIZE };
        innerDividers.push({
          id: `inner-${zone}-${i}`,
          zone,
          dividerIndex: i,
          orientation: axis === "horizontal" ? "vertical" : "horizontal",
          rect: dividerRect,
          upperRatio: ratio,
          pairTotal: ratio + (ratios[i + 1] ?? 1 / keys.length),
          minRatio,
        });
        cursor += DOCK_DIVIDER_SIZE;
      }
    }
  }

  const split = solveSplitLayout(input.zones.split, mainRect, splitLiveKeys);
  for (const [key, paneRect] of split.leafRects) {
    if (key === MAIN_LEAF) continue;
    slotsByKey.set(key, {
      key,
      zone: "split",
      axis: "horizontal",
      index: 0,
      count: 1,
      rect: paneRect,
      leftPx: shellLeft + paneRect.left,
      topPx: shellTop + paneRect.top,
      widthPx: paneRect.width,
      heightPx: paneRect.height,
      topCss: `${paneRect.top}px`,
      heightCss: `${paneRect.height}px`,
    });
  }

  return {
    centerRect: mainRect,
    splitDividers: split.dividers,
    autoHiddenSplitKeys: split.autoHiddenKeys,
    autoHiddenZones,
    effectiveSizes: {
      topHeight: hasTop ? topH : clampTopHeight(input.zones.top.size ?? defaultTopHeight(shellH), shellH),
      rightColWidth:
        hasRight || hasCorner
          ? rightW
          : clampRightColWidth(
              input.zones.right.size ?? defaultRightColWidth(input.viewport.width),
              input.viewport.width,
            ),
      bottomRowHeight:
        hasBottom || (hasRight && hasCorner)
          ? bottomH
          : clampBottomRowHeight(
              input.zones.bottom.size ?? defaultBottomRowHeight(shellH),
              shellH,
            ),
    },
    visibleKeysByZone,
    visibleRatiosByZone,
    zoneRects,
    mainRect: split.leafRects.get(MAIN_LEAF) ?? mainRect,
    sidebarRect,
    slotsByKey,
    outerDividers,
    innerDividers,
    crossJunction,
    cornerFallbackAsRight,
  };
}

export interface ZoneDropTarget {
  zone: DockZone;
  insertIndex: number;
  full: boolean;
  previewRect: LayoutRect;
}

/**
 * Computes the exact final geometry rectangle for dropping `movingKey` into `zone`
 * at `insertIndex` (viewport-relative coordinates matching `WorkspaceAppSnapPreview`).
 */
export function computeZoneDropPreview(input: {
  shell: ShellBounds;
  sidebarWidth: number;
  zones: DockZonesMap;
  liveKeys: ReadonlySet<string>;
  viewport: ViewportSize;
  zone: DockZone;
  movingKey: string;
  insertIndex?: number;
}): ZoneDropTarget {
  const { shell, sidebarWidth, zones, liveKeys, viewport, zone, movingKey } = input;
  const existingOrder = zones[zone].order;
  const full = !zoneHasRoomFor(zone, existingOrder, movingKey, (k) => liveKeys.has(k));

  if (full) {
    const currentSolution = solveDockLayout({ shell, sidebarWidth, zones, liveKeys, viewport });
    const rect = currentSolution.zoneRects[zone] ?? {
      left: 0,
      top: 0,
      width: Math.min(360, shell.width),
      height: Math.min(200, shell.height),
    };
    return {
      zone,
      insertIndex: existingOrder.length,
      full: true,
      previewRect: {
        left: Math.round(shell.left + rect.left),
        top: Math.round(shell.top + rect.top),
        width: rect.width,
        height: rect.height,
      },
    };
  }

  const simulated = cloneDockZones(zones);
  simulated.split = removeSplitLeaf(simulated.split, movingKey);
  for (const z of DOCK_ZONES) {
    const idx = simulated[z].order.indexOf(movingKey);
    if (idx >= 0) {
      simulated[z].order.splice(idx, 1);
      simulated[z].ratios = normalizeDockedRatios(
        simulated[z].ratios.filter((_, i) => i !== idx),
        simulated[z].order.length,
      );
      simulated[z].hidden = simulated[z].hidden.filter((k) => k !== movingKey);
    }
  }
  const targetOrder = simulated[zone].order;
  const clampedIndex = Math.max(
    0,
    Math.min(targetOrder.length, input.insertIndex ?? targetOrder.length),
  );
  targetOrder.splice(clampedIndex, 0, movingKey);
  simulated[zone].ratios = equalDockedRatios(targetOrder.length);
  simulated[zone].openedAt = Math.max(...DOCK_ZONES.map((z) => simulated[z].openedAt)) + 1;

  const nextLive = new Set(liveKeys);
  nextLive.add(movingKey);
  const solution = solveDockLayout({
    shell,
    sidebarWidth,
    zones: simulated,
    liveKeys: nextLive,
    viewport,
  });
  const slot = solution.slotsByKey.get(movingKey);
  if (slot) {
    return {
      zone,
      insertIndex: clampedIndex,
      full: false,
      previewRect: {
        left: slot.leftPx,
        top: slot.topPx,
        width: slot.widthPx,
        height: slot.heightPx,
      },
    };
  }

  const fallback = solution.zoneRects[zone] ?? solution.mainRect;
  return {
    zone,
    insertIndex: clampedIndex,
    full: false,
    previewRect: {
      left: Math.round(shell.left + fallback.left),
      top: Math.round(shell.top + fallback.top),
      width: fallback.width,
      height: fallback.height,
    },
  };
}

/**
 * Resolves the insertion index inside an occupied zone by splitting hovered panes in halves.
 */
export function resolveZoneInsertIndex(
  pointer: { x: number; y: number },
  zone: DockZone,
  solution: DockLayoutSolution,
  movingKey?: string,
): number {
  const keys = solution.visibleKeysByZone[zone].filter((k) => k !== movingKey);
  if (keys.length === 0) return 0;
  const axis = ZONE_AXIS[zone];
  for (let i = 0; i < keys.length; i += 1) {
    const slot = solution.slotsByKey.get(keys[i]);
    if (!slot) continue;
    const mid =
      axis === "horizontal"
        ? slot.leftPx + slot.widthPx / 2
        : slot.topPx + slot.heightPx / 2;
    const coord = axis === "horizontal" ? pointer.x : pointer.y;
    if (coord < mid) return i;
  }
  return keys.length;
}
