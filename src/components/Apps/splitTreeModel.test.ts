import { describe, expect, it } from "vitest";
import { computeSplitDrop, refusedSplitDrop, resolveSplitDrop, splitBlockReason } from "./splitDropModel";
import { placeSurfaceInSplit, revealDockedSurface } from "./splitWindowModel";
import {
  appSurface,
  createInitialWindowState,
  parsePersistedDockLayout,
  serializePersistedDockLayout,
  toggleSurfaceHiddenInDock,
} from "./surfaceWindowModel";
import {
  createMainSplit,
  insertSplitLeaf,
  MAIN_LEAF,
  normalizeSplitTree,
  parseSplitTree,
  removeSplitLeaf,
  replaceSplitLeaf,
  resizeSplit,
  solveSplitLayout,
  SPLIT_DIVIDER_SIZE,
  SPLIT_MIN_PANE_WIDTH,
  splitKeys,
  type SplitNode,
} from "./splitTreeModel";

const AREA = { left: 0, top: 0, width: 1400, height: 800 };
const rightOfMain = () => insertSplitLeaf(createMainSplit(), MAIN_LEAF, "a", "right");

describe("resolveSplitDrop", () => {
  const rects = new Map([["main", { left: 100, top: 50, width: 400, height: 200 }]]);
  const at = (x: number, y: number) => resolveSplitDrop({ x, y }, rects)?.region;

  it("maps the pointer to the nearest edge or the centre", () => {
    expect(at(120, 150)).toBe("left");
    expect(at(480, 150)).toBe("right");
    expect(at(300, 60)).toBe("top");
    expect(at(300, 240)).toBe("bottom");
    expect(at(300, 150)).toBe("center");
    expect(at(90, 150)).toBeUndefined();
  });

  it("holds the previous region across a boundary", () => {
    const justInsideCentre = { x: 100 + 400 * 0.26, y: 150 };
    expect(resolveSplitDrop(justInsideCentre, rects)?.region).toBe("center");
    expect(resolveSplitDrop(justInsideCentre, rects, { targetKey: "main", region: "left" })?.region).toBe("left");
  });
});

describe("hidden split panes", () => {
  const VP = { width: 1600, height: 1000 };

  it("hides a leaf in place, persists it, and reveal brings it back", () => {
    let state = createInitialWindowState(null, VP, undefined, "ws-1");
    state = placeSurfaceInSplit(state, appSurface("a"), "ws-1", MAIN_LEAF, "right", VP);

    const hidden = toggleSurfaceHiddenInDock(state, appSurface("a"));
    expect(splitKeys(hidden.zones.split)).toEqual([MAIN_LEAF, "a"]);
    expect(solveSplitLayout(hidden.zones.split, AREA).leafRects).toEqual(new Map([[MAIN_LEAF, AREA]]));

    const saved = parsePersistedDockLayout(JSON.parse(JSON.stringify(serializePersistedDockLayout(hidden))));
    const restored = createInitialWindowState(saved, VP, undefined, "ws-1");
    expect(solveSplitLayout(restored.zones.split, AREA).leafRects.has("a")).toBe(false);

    const revealed = revealDockedSurface(restored, appSurface("a"));
    expect(solveSplitLayout(revealed.zones.split, AREA).leafRects.has("a")).toBe(true);
  });

  it("explains an edge drop refused at the pane cap", () => {
    let tree = insertSplitLeaf(rightOfMain(), "a", "b", "bottom");
    tree = insertSplitLeaf(tree, MAIN_LEAF, "c", "bottom");
    const drop = { pointer: { x: 10, y: 100 }, tree, area: AREA, movingKey: "d" };
    expect(computeSplitDrop(drop)).toBeNull();
    expect(refusedSplitDrop(drop)?.reason).toBe("max-panes");
  });
});

describe("split tree operations", () => {
  it("flattens same-direction splits and nests across directions", () => {
    const row = insertSplitLeaf(rightOfMain(), "a", "b", "right");
    expect(row).toMatchObject({ type: "split", dir: "row", ratios: [0.5, 0.25, 0.25] });
    const nested = insertSplitLeaf(row, "a", "c", "bottom");
    expect(splitKeys(nested)).toEqual([MAIN_LEAF, "a", "c", "b"]);
  });

  it("caps panes but still allows moving an existing one", () => {
    let tree = insertSplitLeaf(rightOfMain(), "a", "b", "bottom");
    tree = insertSplitLeaf(tree, MAIN_LEAF, "c", "bottom");
    expect(insertSplitLeaf(tree, MAIN_LEAF, "d", "left")).toBe(tree);
    expect(splitKeys(insertSplitLeaf(tree, "a", "b", "left"))).toEqual([MAIN_LEAF, "c", "b", "a"]);
    // Moving it where it would nest a third level is refused.
    expect(insertSplitLeaf(tree, MAIN_LEAF, "b", "left")).toBe(tree);
  });

  it("removes and replaces panes but never the main leaf", () => {
    const tree = insertSplitLeaf(rightOfMain(), "a", "b", "bottom");
    expect(removeSplitLeaf(tree, MAIN_LEAF)).toBe(tree);
    expect(splitKeys(removeSplitLeaf(tree, "a"))).toEqual([MAIN_LEAF, "b"]);
    expect(splitKeys(replaceSplitLeaf(tree, "a", "z"))).toEqual([MAIN_LEAF, "z", "b"]);
    expect(splitKeys(replaceSplitLeaf(tree, "a", "b"))).toEqual([MAIN_LEAF, "b"]);
    expect(replaceSplitLeaf(tree, MAIN_LEAF, "z")).toBe(tree);
  });

  it("normalizes dead keys down to the main leaf", () => {
    expect(normalizeSplitTree(rightOfMain(), new Set())).toEqual(createMainSplit());
  });

  it("resizes a divider and clamps at the minimum pane width", () => {
    const { dividers } = solveSplitLayout(rightOfMain(), AREA);
    const [divider] = dividers;
    const squeezed = resizeSplit(rightOfMain(), divider.beforeKey, divider.afterKey, 5000, divider.usableSpan);
    expect(solveSplitLayout(squeezed, AREA).leafRects.get("a")?.width).toBe(SPLIT_MIN_PANE_WIDTH);
  });

  it("tiles the area and hides the newest pane when it no longer fits", () => {
    const tree = insertSplitLeaf(rightOfMain(), "a", "b", "right");
    const full = solveSplitLayout(tree, AREA);
    const widths = [...full.leafRects.values()].reduce((sum, r) => sum + r.width, 0);
    expect(widths + 2 * SPLIT_DIVIDER_SIZE).toBe(AREA.width);
    const narrow = solveSplitLayout(tree, { ...AREA, width: 700 });
    expect(narrow.autoHiddenKeys).toEqual(["b"]);
    expect([...narrow.leafRects.keys()]).toEqual([MAIN_LEAF, "a"]);
  });
});

describe("parseSplitTree", () => {
  it("round-trips a saved tree", () => {
    const tree = insertSplitLeaf(rightOfMain(), "a", "b", "bottom");
    expect(parseSplitTree(JSON.parse(JSON.stringify(tree)))).toEqual(tree);
  });

  it("rejects junk and repairs a tree without a main leaf or with duplicates", () => {
    expect(parseSplitTree({ type: "split", dir: "diagonal" })).toBeNull();
    const leaf: SplitNode = { type: "leaf", key: "a", seq: 1 };
    const repaired = parseSplitTree({ type: "split", dir: "column", ratios: ["x"], children: [leaf, leaf] });
    expect(repaired && splitKeys(repaired)).toEqual([MAIN_LEAF, "a"]);
  });
});

describe("computeSplitDrop", () => {
  it("previews exactly the rect the surface gets after the drop", () => {
    const preview = computeSplitDrop({ pointer: { x: 1390, y: 400 }, tree: createMainSplit(), area: AREA, movingKey: "a" });
    expect(preview?.region).toBe("right");
    expect(preview?.previewRect).toEqual(solveSplitLayout(rightOfMain(), AREA).leafRects.get("a"));
  });

  it("offers no edge that would not fit, and no drop on itself", () => {
    const small = { ...AREA, width: 500 };
    expect(splitBlockReason(createMainSplit(), small, MAIN_LEAF, "a", "right")).toBe("too-small");
    expect(computeSplitDrop({ pointer: { x: 495, y: 400 }, tree: createMainSplit(), area: small, movingKey: "a" })).toBeNull();
    expect(computeSplitDrop({ pointer: { x: 1300, y: 400 }, tree: rightOfMain(), area: AREA, movingKey: "a" })).toBeNull();
  });
});
