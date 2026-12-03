// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { MAIN_LEAF, splitKeys } from "./splitTreeModel";
import { placeSurfaceInSplit, replaceSplitSurface, revealDockedSurface } from "./splitWindowModel";
import {
  appSurface,
  createInitialWindowState,
  parsePersistedDockLayout,
  serializePersistedDockLayout,
  setSurfaceWindowMode,
} from "./surfaceWindowModel";

const VP = { width: 1600, height: 1000 };

function twoPanes() {
  let state = createInitialWindowState(null, VP, undefined, "ws-1");
  state = placeSurfaceInSplit(state, appSurface("a1"), "ws-1", MAIN_LEAF, "right", VP);
  return placeSurfaceInSplit(state, appSurface("a2"), "ws-1", "a1", "bottom", VP);
}

describe("split panes in the window state", () => {
  it("persists the split per workspace and restores panes as docked", () => {
    const state = twoPanes();
    const persisted = parsePersistedDockLayout(serializePersistedDockLayout(state));
    const restored = createInitialWindowState(persisted, VP, undefined, "ws-1");
    expect(splitKeys(restored.zones.split)).toEqual(splitKeys(state.zones.split));
    expect(restored.entries.a1?.mode).toBe("docked");
    expect(restored.entries.a2?.mode).toBe("docked");
  });

  it("frees the pane when the surface leaves, and centre replace keeps the displaced app running", () => {
    const state = twoPanes();
    const floated = setSurfaceWindowMode(state, appSurface("a2"), "ws-1", "floating", VP);
    expect(splitKeys(floated.zones.split)).not.toContain("a2");

    const replaced = replaceSplitSurface(state, appSurface("a3"), "ws-1", "a1", VP);
    expect(splitKeys(replaced.zones.split)).toContain("a3");
    expect(splitKeys(replaced.zones.split)).not.toContain("a1");
    expect(replaced.entries.a1?.mode).toBe("full");
  });

  it("reveal moves the activated newest pane ahead, so another pane gives way first", () => {
    const state = twoPanes();
    const revealed = revealDockedSurface(state, appSurface("a2"));
    expect(revealed).not.toBe(state);
    expect(revealDockedSurface(revealed, appSurface("a2"))).toBe(revealed);
  });
});
