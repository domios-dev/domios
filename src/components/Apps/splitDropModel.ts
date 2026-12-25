import {
  insertSplitLeaf,
  removeSplitLeaf,
  splitKeys,
  SPLIT_MAX_PANES,
  MAIN_LEAF,
  solveSplitLayout,
  splitMinSize,
  type SplitDrop,
  type SplitDropRegion,
  type SplitEdge,
  type SplitNode,
  type SplitRect,
} from "./splitTreeModel";
import { t } from "../../i18n";

/** Fraction of each side of a pane that selects an edge; the middle is the centre drop. */
export const SPLIT_EDGE_FRACTION = 0.25;
export const SPLIT_HYSTERESIS = 0.03;

const EDGES: readonly SplitEdge[] = ["left", "right", "top", "bottom"];

export type SplitDropBlock = "max-panes" | "too-deep" | "too-small";

/** A refused insert is either the pane count or the depth limit; the count is checked first. */
function refusedInsertReason(tree: SplitNode, key: string): SplitDropBlock {
  return splitKeys(removeSplitLeaf(tree, key)).length >= SPLIT_MAX_PANES ? "max-panes" : "too-deep";
}

function regionAt(nx: number, ny: number, previous: SplitDropRegion | null): SplitDropRegion {
  const distance: Record<SplitEdge, number> = { left: nx, right: 1 - nx, top: ny, bottom: 1 - ny };
  const nearest = EDGES.reduce((best, edge) => (distance[edge] < distance[best] ? edge : best));
  const margin =
    previous === null ? 0 : previous === "center" ? -SPLIT_HYSTERESIS : SPLIT_HYSTERESIS;
  if (distance[nearest] >= SPLIT_EDGE_FRACTION + margin) return "center";
  if (previous && previous !== "center" && distance[previous] <= distance[nearest] + SPLIT_HYSTERESIS) {
    return previous;
  }
  return nearest;
}

/** Pointer and rects share one coordinate space. Null when the pointer is over no pane. */
export function resolveSplitDrop(
  pointer: { x: number; y: number },
  leafRects: ReadonlyMap<string, SplitRect>,
  previous?: SplitDrop | null,
): SplitDrop | null {
  for (const [targetKey, rect] of leafRects) {
    if (rect.width <= 0 || rect.height <= 0) continue;
    const nx = (pointer.x - rect.left) / rect.width;
    const ny = (pointer.y - rect.top) / rect.height;
    if (nx < 0 || ny < 0 || nx > 1 || ny > 1) continue;
    return { targetKey, region: regionAt(nx, ny, previous?.targetKey === targetKey ? previous.region : null) };
  }
  return null;
}

/** Why `key` cannot split `targetKey` toward `edge`, or null when it can. */
export function splitBlockReason(
  tree: SplitNode,
  area: SplitRect,
  targetKey: string,
  key: string,
  edge: SplitEdge,
  liveKeys?: ReadonlySet<string>,
): SplitDropBlock | null {
  if (insertSplitLeaf(tree, targetKey, key, edge) === tree) return refusedInsertReason(tree, key);
  const visible = solveSplitLayout(tree, area, liveKeys).tree;
  const next = insertSplitLeaf(visible, targetKey, key, edge);
  if (next === visible) return refusedInsertReason(visible, key);
  const min = splitMinSize(next);
  return min.width > area.width || min.height > area.height ? "too-small" : null;
}

export function splitBlockLabel(reason: SplitDropBlock): string {
  return reason === "max-panes" ? t("Pane limit reached") : reason === "too-deep" ? t("Can't split this pane further") : t("Not enough room");
}

export interface SplitDropPreview extends SplitDrop {
  previewRect: SplitRect;
}

/** Why the edge drop under the pointer is refused, with the rect of the pane it aimed at. */
export function refusedSplitDrop(input: Parameters<typeof computeSplitDrop>[0]): {
  reason: SplitDropBlock;
  targetRect: SplitRect;
} | null {
  const { pointer, tree, area, movingKey, liveKeys, previous } = input;
  const { leafRects } = solveSplitLayout(tree, area, liveKeys);
  const drop = resolveSplitDrop(pointer, leafRects, previous);
  if (!drop || drop.region === "center" || drop.targetKey === movingKey) return null;
  const reason = splitBlockReason(tree, area, drop.targetKey, movingKey, drop.region, liveKeys);
  const targetRect = leafRects.get(drop.targetKey);
  return reason && targetRect ? { reason, targetRect } : null;
}

/** Full drop decision for a drag: the region under the pointer and the rect the surface would get. */
export function computeSplitDrop(input: {
  pointer: { x: number; y: number };
  tree: SplitNode;
  area: SplitRect;
  movingKey: string;
  liveKeys?: ReadonlySet<string>;
  previous?: SplitDrop | null;
}): SplitDropPreview | null {
  const { pointer, tree, area, movingKey, liveKeys, previous } = input;
  const current = solveSplitLayout(tree, area, liveKeys);
  const drop = resolveSplitDrop(pointer, current.leafRects, previous);
  if (!drop || drop.targetKey === movingKey) return null;
  const targetRect = current.leafRects.get(drop.targetKey);
  if (!targetRect) return null;
  if (drop.region === "center") return { ...drop, previewRect: targetRect };
  if (splitBlockReason(tree, area, drop.targetKey, movingKey, drop.region, liveKeys)) return null;
  const nextLive = liveKeys ? new Set([...liveKeys, movingKey, MAIN_LEAF]) : undefined;
  const next = solveSplitLayout(insertSplitLeaf(current.tree, drop.targetKey, movingKey, drop.region), area, nextLive);
  const previewRect = next.leafRects.get(movingKey);
  return previewRect ? { ...drop, previewRect } : null;
}
