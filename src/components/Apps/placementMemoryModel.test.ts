import { describe, expect, it } from "vitest";
import {
  paneHiddenState,
  rememberIdentity,
  rememberRemoved,
  resetWorkspaceLayout,
  restoreLastPlacement,
  type RestoreGeometry,
} from "./placementMemoryModel";
import { insertSplitLeaf, MAIN_LEAF, solveSplitLayout, splitKeys } from "./splitTreeModel";
import { placeSurfaceInSplit } from "./splitWindowModel";
import {
  appSurface,
  createInitialWindowState,
  dockSurface,
  parsePersistedDockLayout,
  removeSurfaceWindow,
  serializePersistedDockLayout,
  setSurfaceHiddenInDock,
  solveDockLayout,
  unsnapDockedSurfaceToFloating,
  type SurfaceWindowState,
} from "./surfaceWindowModel";

const VP = { width: 1600, height: 1000 };
const SHELL = { left: 0, top: 0, width: 1600, height: 1000 };
const geometry = (liveKeys: string[], width = 1600): RestoreGeometry => ({
  shell: { ...SHELL, width },
  sidebarWidth: 0,
  viewport: { ...VP, width },
  liveKeys: new Set(liveKeys),
});

const empty = () => createInitialWindowState(null, VP, undefined, "ws");

/** main | (a over b) */
function stacked(): SurfaceWindowState {
  let state = placeSurfaceInSplit(empty(), appSurface("a"), "ws", MAIN_LEAF, "right", VP);
  state = placeSurfaceInSplit(state, appSurface("b"), "ws", "a", "bottom", VP);
  state = rememberIdentity(state, "a", "slug:alpha");
  return rememberIdentity(state, "b", "slug:beta");
}

const close = (state: SurfaceWindowState, id: string) =>
  rememberRemoved(state, removeSurfaceWindow(state, appSurface(id)));

const reload = (state: SurfaceWindowState) =>
  createInitialWindowState(
    parsePersistedDockLayout(JSON.parse(JSON.stringify(serializePersistedDockLayout(state)))),
    VP,
    undefined,
    "ws",
  );

describe("last placement", () => {
  it("returns a reopened app to its split slot under a new instance id, across reload", () => {
    const closed = reload(close(stacked(), "b"));
    expect(splitKeys(closed.zones.split)).toEqual([MAIN_LEAF, "a"]);

    const result = restoreLastPlacement(closed, appSurface("b2"), "ws", "slug:beta", geometry(["a"]))!;
    expect(result.placed).toBe("split");
    expect(result.state.zones.split).toMatchObject({
      dir: "row",
      children: [{ key: MAIN_LEAF }, { dir: "column", children: [{ key: "a" }, { key: "b2" }] }],
    });
  });

  it("follows a neighbour that was itself closed and reopened", () => {
    const closed = close(close(stacked(), "b"), "a");
    const first = restoreLastPlacement(closed, appSurface("a2"), "ws", "slug:alpha", geometry([]))!;
    const second = restoreLastPlacement(first.state, appSurface("b2"), "ws", "slug:beta", geometry(["a2"]))!;
    expect(second.state.zones.split).toMatchObject({
      children: [{ key: MAIN_LEAF }, { dir: "column", children: [{ key: "a2" }, { key: "b2" }] }],
    });
  });

  it("opens as main when the old slot no longer fits, and only once", () => {
    const closed = close(stacked(), "b");
    const result = restoreLastPlacement(closed, appSurface("b2"), "ws", "slug:beta", geometry(["a"], 500))!;
    expect(result.placed).toBe("main");
    expect(result.state.entries.b2.mode).toBe("full");
    expect(restoreLastPlacement(result.state, appSurface("b2"), "ws", "slug:beta", geometry(["a"]))).toBeNull();
  });

  it("restores a dock side and a floating rect", () => {
    let state = dockSurface(empty(), appSurface("d"), "ws", "bottom", { viewport: VP });
    state = unsnapDockedSurfaceToFloating(state, appSurface("f"), "ws", { x: 200, y: 150, width: 500, height: 400 }, VP);
    state = close(close(state, "d"), "f");

    const docked = restoreLastPlacement(state, appSurface("d"), "ws", "d", geometry([]))!;
    expect(docked.state.zones.bottom.order).toEqual(["d"]);
    const floating = restoreLastPlacement(docked.state, appSurface("f"), "ws", "f", geometry(["d"]))!;
    expect(floating.state.entries.f).toMatchObject({ mode: "floating", floating: { x: 200, y: 150, width: 500 } });
  });

  it("never moves an app that already has a window", () => {
    const state = stacked();
    expect(restoreLastPlacement(state, appSurface("b"), "ws", "slug:beta", geometry(["a", "b"]))).toBeNull();
  });
});

describe("hidden panes", () => {
  const shown = (state: SurfaceWindowState, width: number) =>
    solveDockLayout({ ...geometry([], width), zones: state.zones, liveKeys: new Set(["a", "b"]) }).slotsByKey;

  it("brings an auto-hidden pane back when room appears, from a smaller window or a closed pane", () => {
    let tree = insertSplitLeaf(empty().zones.split, MAIN_LEAF, "a", "right");
    tree = insertSplitLeaf(tree, "a", "b", "right");
    const narrow = { left: 0, top: 0, width: 700, height: 800 };
    expect(solveSplitLayout(tree, narrow).autoHiddenKeys).toEqual(["b"]);
    expect(solveSplitLayout(tree, { ...narrow, width: 1400 }).leafRects.has("b")).toBe(true);

    const state = stacked();
    expect(shown(state, 500).has("b")).toBe(false);
    expect(shown(state, 1600).has("b")).toBe(true);
    expect(shown(close(state, "a"), 700).has("b")).toBe(true);
  });

  it("tells an explicit hide, which persists, from a pane with no room", () => {
    const state = setSurfaceHiddenInDock(stacked(), appSurface("a"), true);
    expect(paneHiddenState(reload(state), "a", new Set(["a"]))).toBe("hidden");
    expect(shown(state, 1600).has("a")).toBe(false);
    expect(paneHiddenState(state, "b", new Set(["b"]))).toBe("no-room");
    expect(paneHiddenState(state, "b", new Set())).toBeNull();
  });
});

describe("reset layout", () => {
  it("returns every in-app pane to main, forgets records and keeps the apps", () => {
    let state = dockSurface(close(stacked(), "b"), appSurface("d"), "ws", "right", { viewport: VP });
    state = reload(resetWorkspaceLayout(state, "ws").state);
    expect(splitKeys(state.zones.split)).toEqual([MAIN_LEAF]);
    expect(state.zones.right.order).toEqual([]);
    expect([state.entries.a.mode, state.entries.d.mode]).toEqual(["full", "full"]);
    expect(restoreLastPlacement(state, appSurface("b2"), "ws", "slug:beta", geometry([]))).toBeNull();
  });
});
