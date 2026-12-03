import { finiteOr, SPLIT_DIVIDER_WIDTH } from "./surfaceWindowGeometry";

export const MAIN_LEAF = "main";
export const SPLIT_MAX_PANES = 4;
export const SPLIT_MIN_PANE_WIDTH = 320;
export const SPLIT_MIN_PANE_HEIGHT = 180;
export const SPLIT_DIVIDER_SIZE = SPLIT_DIVIDER_WIDTH;

export type SplitDirection = "row" | "column";
export type SplitEdge = "left" | "right" | "top" | "bottom";
export type SplitDropRegion = SplitEdge | "center";

export interface SplitLeaf {
  type: "leaf";
  key: string;
  /** Insertion order: the newest pane is hidden first when space runs out. */
  seq: number;
}

export interface SplitBranch {
  type: "split";
  dir: SplitDirection;
  ratios: number[];
  children: SplitNode[];
}

export type SplitNode = SplitLeaf | SplitBranch;

export interface SplitRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface SplitDividerSpec {
  id: string;
  /** Child indexes from the root to the branch that owns this divider. */
  path: number[];
  dividerIndex: number;
  orientation: "horizontal" | "vertical";
  rect: SplitRect;
  /** Pixels shared by all children of the owning branch, dividers excluded. */
  usableSpan: number;
  upperRatio: number;
  pairTotal: number;
}

export interface SplitLayout {
  leafRects: Map<string, SplitRect>;
  dividers: SplitDividerSpec[];
  autoHiddenKeys: string[];
}

export interface SplitDrop {
  targetKey: string;
  region: SplitDropRegion;
}

export function createMainSplit(): SplitNode {
  return { type: "leaf", key: MAIN_LEAF, seq: 0 };
}

export function splitLeaves(node: SplitNode): SplitLeaf[] {
  return node.type === "leaf" ? [node] : node.children.flatMap(splitLeaves);
}

export function splitKeys(node: SplitNode): string[] {
  return splitLeaves(node).map((leaf) => leaf.key);
}

export function hasSplitKey(node: SplitNode, key: string): boolean {
  return splitKeys(node).includes(key);
}

function normalizeRatios(ratios: readonly number[], count: number): number[] {
  const valid = ratios.length === count && ratios.every((r) => Number.isFinite(r) && r > 0);
  if (!valid) return new Array<number>(count).fill(1 / count);
  const sum = ratios.reduce((acc, r) => acc + r, 0);
  return ratios.map((r) => r / sum);
}

/** Drops rejected leaves, collapses single-child branches and flattens same-direction nesting. */
function prune(node: SplitNode, keep: (leaf: SplitLeaf) => boolean): SplitNode | null {
  if (node.type === "leaf") return keep(node) ? node : null;
  const base = normalizeRatios(node.ratios, node.children.length);
  const children: SplitNode[] = [];
  const ratios: number[] = [];
  node.children.forEach((child, i) => {
    const next = prune(child, keep);
    if (!next) return;
    if (next.type === "split" && next.dir === node.dir) {
      next.children.forEach((grand, j) => {
        children.push(grand);
        ratios.push(base[i] * next.ratios[j]);
      });
    } else {
      children.push(next);
      ratios.push(base[i]);
    }
  });
  if (children.length === 0) return null;
  if (children.length === 1) return children[0];
  return { type: "split", dir: node.dir, children, ratios: normalizeRatios(ratios, children.length) };
}

/** Always returns a tree with unique keys that contains the main leaf. */
export function normalizeSplitTree(node: SplitNode, liveKeys?: ReadonlySet<string>): SplitNode {
  const seen = new Set<string>();
  const next = prune(node, (leaf) => {
    if (seen.has(leaf.key)) return false;
    if (leaf.key !== MAIN_LEAF && liveKeys && !liveKeys.has(leaf.key)) return false;
    seen.add(leaf.key);
    return true;
  });
  if (!next) return createMainSplit();
  if (seen.has(MAIN_LEAF)) return next;
  return { type: "split", dir: "row", ratios: [0.5, 0.5], children: [createMainSplit(), next] };
}

export function removeSplitLeaf(tree: SplitNode, key: string): SplitNode {
  if (key === MAIN_LEAF || !hasSplitKey(tree, key)) return tree;
  return prune(tree, (leaf) => leaf.key !== key) ?? createMainSplit();
}

function mapLeaf(node: SplitNode, key: string, map: (leaf: SplitLeaf) => SplitNode): SplitNode {
  if (node.type === "leaf") return node.key === key ? map(node) : node;
  return { ...node, children: node.children.map((child) => mapLeaf(child, key, map)) };
}

function nextSeq(tree: SplitNode): number {
  return Math.max(...splitLeaves(tree).map((leaf) => leaf.seq)) + 1;
}

export function edgeDirection(edge: SplitEdge): SplitDirection {
  return edge === "left" || edge === "right" ? "row" : "column";
}

/** Splits `targetKey` toward `edge`; moves `key` if it already has a pane. */
export function insertSplitLeaf(tree: SplitNode, targetKey: string, key: string, edge: SplitEdge): SplitNode {
  if (key === MAIN_LEAF || key === targetKey || !hasSplitKey(tree, targetKey)) return tree;
  const seq = nextSeq(tree);
  const without = removeSplitLeaf(tree, key);
  if (splitKeys(without).length >= SPLIT_MAX_PANES) return tree;
  const added: SplitLeaf = { type: "leaf", key, seq };
  const before = edge === "left" || edge === "top";
  const next = mapLeaf(without, targetKey, (target) => ({
    type: "split",
    dir: edgeDirection(edge),
    ratios: [0.5, 0.5],
    children: before ? [added, target] : [target, added],
  }));
  return normalizeSplitTree(next);
}

/** Centre drop on a pinned pane: `key` takes the slot and the previous surface leaves the layout. */
export function replaceSplitLeaf(tree: SplitNode, targetKey: string, key: string): SplitNode {
  if (targetKey === MAIN_LEAF || key === MAIN_LEAF || key === targetKey || !hasSplitKey(tree, targetKey)) {
    return tree;
  }
  const without = removeSplitLeaf(tree, key);
  return mapLeaf(without, targetKey, (target) => ({ type: "leaf", key, seq: target.seq }));
}

export function splitMinSize(node: SplitNode): { width: number; height: number } {
  if (node.type === "leaf") return { width: SPLIT_MIN_PANE_WIDTH, height: SPLIT_MIN_PANE_HEIGHT };
  const sizes = node.children.map(splitMinSize);
  const dividers = (node.children.length - 1) * SPLIT_DIVIDER_SIZE;
  const widths = sizes.map((s) => s.width);
  const heights = sizes.map((s) => s.height);
  const sum = (values: number[]) => values.reduce((acc, v) => acc + v, 0) + dividers;
  return node.dir === "row"
    ? { width: sum(widths), height: Math.max(...heights) }
    : { width: Math.max(...widths), height: sum(heights) };
}

function fitsInside(node: SplitNode, rect: SplitRect): boolean {
  const min = splitMinSize(node);
  return min.width <= rect.width && min.height <= rect.height;
}

/** Pixel spans per child: proportional to ratios, never below each child's minimum when it fits. */
function distribute(ratios: readonly number[], mins: readonly number[], usable: number): number[] {
  const spans = ratios.map((r) => r * usable);
  const locked = new Array<boolean>(ratios.length).fill(false);
  for (let pass = 0; pass < ratios.length; pass += 1) {
    let changed = false;
    spans.forEach((span, i) => {
      if (!locked[i] && span < mins[i]) {
        spans[i] = mins[i];
        locked[i] = true;
        changed = true;
      }
    });
    if (!changed) break;
    const lockedSum = spans.reduce((acc, s, i) => acc + (locked[i] ? s : 0), 0);
    const freeRatio = ratios.reduce((acc, r, i) => acc + (locked[i] ? 0 : r), 0);
    if (freeRatio <= 0) break;
    ratios.forEach((r, i) => {
      if (!locked[i]) spans[i] = Math.max(0, usable - lockedSum) * (r / freeRatio);
    });
  }
  return spans;
}

function place(node: SplitNode, rect: SplitRect, path: number[], out: SplitLayout): void {
  if (node.type === "leaf") {
    out.leafRects.set(node.key, rect);
    return;
  }
  const row = node.dir === "row";
  const count = node.children.length;
  const span = row ? rect.width : rect.height;
  const usable = Math.max(count, span - (count - 1) * SPLIT_DIVIDER_SIZE);
  const mins = node.children.map((child) => splitMinSize(child)[row ? "width" : "height"]);
  const ratios = normalizeRatios(node.ratios, count);
  const spans = distribute(ratios, mins, usable);
  const end = (row ? rect.left : rect.top) + span;
  let cursor = row ? rect.left : rect.top;
  node.children.forEach((child, i) => {
    const size = i === count - 1 ? Math.max(1, end - cursor) : Math.max(1, Math.round(spans[i]));
    const childRect = row
      ? { left: cursor, top: rect.top, width: size, height: rect.height }
      : { left: rect.left, top: cursor, width: rect.width, height: size };
    place(child, childRect, [...path, i], out);
    cursor += size;
    if (i === count - 1) return;
    out.dividers.push({
      id: `split-${[...path, i].join("-")}`,
      path,
      dividerIndex: i,
      orientation: row ? "vertical" : "horizontal",
      rect: row
        ? { left: cursor, top: rect.top, width: SPLIT_DIVIDER_SIZE, height: rect.height }
        : { left: rect.left, top: cursor, width: rect.width, height: SPLIT_DIVIDER_SIZE },
      usableSpan: usable,
      upperRatio: spans[i] / usable,
      pairTotal: (spans[i] + spans[i + 1]) / usable,
    });
    cursor += SPLIT_DIVIDER_SIZE;
  });
}

/**
 * Solves pane rects inside `rect`. Dead keys are skipped for this view only, and the newest
 * panes are hidden until the rest fit. Divider paths refer to the solved (pruned) tree.
 */
export function solveSplitLayout(
  tree: SplitNode,
  rect: SplitRect,
  liveKeys?: ReadonlySet<string>,
): SplitLayout & { tree: SplitNode } {
  let visible = normalizeSplitTree(tree, liveKeys);
  const autoHiddenKeys: string[] = [];
  while (!fitsInside(visible, rect)) {
    const candidates = splitLeaves(visible).filter((leaf) => leaf.key !== MAIN_LEAF);
    if (candidates.length === 0) break;
    const newest = candidates.reduce((a, b) => (b.seq > a.seq ? b : a));
    autoHiddenKeys.push(newest.key);
    visible = removeSplitLeaf(visible, newest.key);
  }
  const out: SplitLayout = { leafRects: new Map(), dividers: [], autoHiddenKeys };
  place(visible, rect, [], out);
  return { ...out, tree: visible };
}

/** Moves the divider identified by the keys on both sides, so it works on the unpruned tree. */
export function resizeSplit(
  tree: SplitNode,
  path: readonly number[],
  dividerIndex: number,
  deltaPx: number,
  usableSpan: number,
): SplitNode {
  if (tree.type === "leaf") return tree;
  if (path.length > 0) {
    const [head, ...rest] = path;
    if (!tree.children[head]) return tree;
    const children = tree.children.map((child, i) =>
      i === head ? resizeSplit(child, rest, dividerIndex, deltaPx, usableSpan) : child,
    );
    return children[head] === tree.children[head] ? tree : { ...tree, children };
  }
  if (dividerIndex < 0 || dividerIndex >= tree.children.length - 1) return tree;
  const usable = Math.max(1, finiteOr(usableSpan, 1));
  const axis = tree.dir === "row" ? "width" : "height";
  const ratios = normalizeRatios(tree.ratios, tree.children.length);
  const pair = ratios[dividerIndex] + ratios[dividerIndex + 1];
  const minFirst = Math.min(pair / 2, splitMinSize(tree.children[dividerIndex])[axis] / usable);
  const minSecond = Math.min(pair / 2, splitMinSize(tree.children[dividerIndex + 1])[axis] / usable);
  const first = Math.max(minFirst, Math.min(pair - minSecond, ratios[dividerIndex] + finiteOr(deltaPx, 0) / usable));
  if (Math.abs(first - ratios[dividerIndex]) < 1e-9) return tree;
  const next = [...ratios];
  next[dividerIndex] = first;
  next[dividerIndex + 1] = pair - first;
  return { ...tree, ratios: next };
}

/** Parses untrusted persisted data; returns null for anything without at least one pinned pane. */
export function parseSplitTree(raw: unknown): SplitNode | null {
  let leaves = 0;
  const read = (value: unknown, depth: number): SplitNode | null => {
    if (!value || typeof value !== "object" || depth > SPLIT_MAX_PANES) return null;
    const node = value as Record<string, unknown>;
    if (node.type === "leaf") {
      if (typeof node.key !== "string" || !node.key || leaves >= SPLIT_MAX_PANES * 2) return null;
      leaves += 1;
      return { type: "leaf", key: node.key, seq: typeof node.seq === "number" && Number.isFinite(node.seq) ? node.seq : 0 };
    }
    if (node.type !== "split" || (node.dir !== "row" && node.dir !== "column") || !Array.isArray(node.children)) {
      return null;
    }
    const rawRatios = Array.isArray(node.ratios) ? node.ratios : [];
    const children: SplitNode[] = [];
    const ratios: number[] = [];
    node.children.slice(0, SPLIT_MAX_PANES).forEach((item, i) => {
      const child = read(item, depth + 1);
      if (!child) return;
      children.push(child);
      ratios.push(Number(rawRatios[i]));
    });
    if (children.length === 0) return null;
    return { type: "split", dir: node.dir, children, ratios: normalizeRatios(ratios, children.length) };
  };
  const parsed = read(raw, 0);
  if (!parsed) return null;
  let tree = normalizeSplitTree(parsed);
  for (const key of splitKeys(tree).slice(SPLIT_MAX_PANES)) tree = removeSplitLeaf(tree, key);
  return splitKeys(tree).length > 1 ? tree : null;
}
