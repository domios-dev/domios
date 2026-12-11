import { describe, expect, it } from "vitest";
import {
  applyPlacementRequest,
  appSurface,
  createInitialWindowState,
  dockSurface,
  parsePersistedDockLayout,
  serializePersistedDockLayout,
  setActiveWorkspace,
  setSurfaceWindowMode,
  tabSurface,
  type SurfaceWindowState,
} from "./surfaceWindowModel";
import { placeSurfaceInSplit } from "./splitWindowModel";
import { MAIN_LEAF, splitKeys } from "./splitTreeModel";
import { isLiveDockKey, pruneClosedDockKeys, type OpenSurfaces } from "./dockLiveness";

const VP = { width: 1600, height: 1000 };

function dockAll(state: SurfaceWindowState, ids: string[], zone: "right" | "bottom-right"): SurfaceWindowState {
  return ids.reduce((s, id) => dockSurface(s, appSurface(id), "ws-1", zone, { viewport: VP }), state);
}

function openApps(...ids: string[]): OpenSurfaces {
  return { apps: new Set(ids), tabs: null };
}

function dockRequest(state: SurfaceWindowState, appId: string, open: OpenSurfaces) {
  return applyPlacementRequest(state, {
    action: "dock",
    appId,
    workspaceId: "ws-1",
    zone: "right",
    actor: "agent",
    authorized: true,
    viewport: VP,
    isLiveKey: (key) => isLiveDockKey(state, open, key),
  });
}

describe("dock zone liveness", () => {
  it("a closed app's stale key never blocks docking a new app", () => {
    const full = dockAll(createInitialWindowState(null, VP, undefined, "ws-1"), ["a", "b", "c"], "right");
    const open = openApps("b", "c", "new");

    const result = dockRequest(full, "new", open);

    expect(result.ok).toBe(true);
    expect(result.state.zones.right.order).toContain("new");
    expect(result.state.entries.new.mode).toBe("docked");
  });

  it("capacity counts only open docked keys and a full zone refuses instead of reporting success", () => {
    const full = dockAll(createInitialWindowState(null, VP, undefined, "ws-1"), ["a", "b", "c"], "right");

    const refused = dockRequest(full, "new", openApps("a", "b", "c", "new"));
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error).toBe("zone_full");
    expect(refused.state).toBe(full);

    // An open app that left the dock for another mode no longer takes a slot.
    const floated = setSurfaceWindowMode(full, appSurface("a"), "ws-1", "floating", VP);
    const stale = { ...floated, zones: { ...floated.zones, right: full.zones.right } };
    expect(dockRequest(stale, "new", openApps("a", "b", "c", "new")).ok).toBe(true);
  });

  it("a key whose surface kind is not known yet still takes its slot", () => {
    const full = dockAll(createInitialWindowState(null, VP, undefined, "ws-1"), ["a", "b", "c"], "right");
    expect(dockRequest(full, "new", { apps: null, tabs: null }).ok).toBe(false);
  });
});

describe("pruneClosedDockKeys", () => {
  it("drops a closed app's key from every zone of every workspace and its split leaf", () => {
    let state = createInitialWindowState(null, VP, undefined, "ws-1");
    state = dockAll(state, ["gone", "kept"], "right");
    state = setActiveWorkspace(state, "ws-2");
    state = dockSurface(state, appSurface("gone2"), "ws-2", "bottom-right", { viewport: VP });
    state = placeSurfaceInSplit(state, appSurface("split-gone"), "ws-2", MAIN_LEAF, "right", VP);
    state = setActiveWorkspace(state, "ws-1");

    const pruned = pruneClosedDockKeys(state, openApps("kept"));

    expect(pruned.zones.right.order).toEqual(["kept"]);
    expect(pruned.zonesByWorkspace["ws-2"]["bottom-right"].order).toEqual([]);
    expect(splitKeys(pruned.zonesByWorkspace["ws-2"].split)).not.toContain("split-gone");
    expect(pruned.entries.gone).toBeUndefined();
    expect(pruned.entries.kept.mode).toBe("docked");
  });

  it("keeps keys of apps still open in another mode and of surfaces whose feed is unknown", () => {
    let state = createInitialWindowState(null, VP, undefined, "ws-1");
    state = dockAll(state, ["floater"], "right");
    state = dockSurface(state, tabSurface("t1"), "ws-1", "bottom-right", { viewport: VP });
    state = setSurfaceWindowMode(state, appSurface("other"), "ws-1", "floating", VP);
    const staleOrder = { ...state.zones.right, order: [...state.zones.right.order, "other"] };
    state = { ...state, zones: { ...state.zones, right: staleOrder } };

    const pruned = pruneClosedDockKeys(state, openApps("floater", "other"));

    expect(pruned).toBe(state);
    expect(pruned.entries.other.mode).toBe("floating");
  });

  it("on layout load keeps a live key persisted behind stale ones and prunes the closed apps", () => {
    let state = createInitialWindowState(null, VP, undefined, "ws-1");
    state = dockAll(state, ["d1", "d2", "d3"], "right");
    const persisted = serializePersistedDockLayout(state);
    const ws = Object.keys(persisted.byWorkspace)[0];
    const rightOrder = persisted.byWorkspace[ws].zones.right.order;
    rightOrder.push({ surfaceKind: "app", surfaceId: "live", appId: "live", workspaceId: "ws-1" });

    const parsed = parsePersistedDockLayout(JSON.parse(JSON.stringify(persisted)));
    const hydrated = createInitialWindowState(parsed, VP, undefined, "ws-1");
    expect(hydrated.zones.right.order).toEqual(["d1", "d2", "d3", "live"]);

    const pruned = pruneClosedDockKeys(hydrated, openApps("live"));
    expect(pruned.zones.right.order).toEqual(["live"]);
    expect(Object.keys(pruned.entries)).toEqual(["live"]);
    expect(dockRequest(pruned, "next", openApps("live", "next")).ok).toBe(true);
  });
});
