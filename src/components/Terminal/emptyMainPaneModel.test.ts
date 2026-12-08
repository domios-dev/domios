import { describe, expect, it } from "vitest";
import type { SurfaceWindowMode } from "../Apps/surfaceWindowModel";
import { EMPTY_PANE_TAB_LIMIT, resolveEmptyMainPane } from "./emptyMainPaneModel";

const modes = (entries: Record<string, SurfaceWindowMode>) => (tabId: string) => entries[tabId] ?? "full";

describe("resolveEmptyMainPane", () => {
  it("is null while the active tab fills the main pane", () => {
    expect(
      resolveEmptyMainPane({ workspaceId: "ws", tabIds: ["a", "b"], activeTabId: "a", modeOf: modes({}), visible: true }),
    ).toBeNull();
  });

  it("offers the tabs still in the main pane when the active tab is docked or floating", () => {
    for (const mode of ["docked", "floating"] as const) {
      const empty = resolveEmptyMainPane({
        workspaceId: "ws",
        tabIds: ["a", "b", "c"],
        activeTabId: "a",
        modeOf: modes({ a: mode, c: "floating" }),
        visible: true,
      });
      expect(empty?.candidates).toEqual([{ workspaceId: "ws", tabId: "b" }]);
    }
  });

  it("treats a missing active tab as an empty pane", () => {
    const empty = resolveEmptyMainPane({ workspaceId: "ws", tabIds: ["a"], activeTabId: "gone", modeOf: modes({}), visible: true });
    expect(empty?.candidates).toEqual([{ workspaceId: "ws", tabId: "a" }]);
  });

  it("caps the offer at the limit, in sidebar order", () => {
    const tabIds = Array.from({ length: EMPTY_PANE_TAB_LIMIT + 3 }, (_, i) => `t${i}`);
    const empty = resolveEmptyMainPane({ workspaceId: "ws", tabIds, activeTabId: null, modeOf: modes({}), visible: true });
    expect(empty?.candidates.map((c) => c.tabId)).toEqual(tabIds.slice(0, EMPTY_PANE_TAB_LIMIT));
  });

  it("stays hidden when the workspace is not on screen or has no tabs", () => {
    expect(
      resolveEmptyMainPane({ workspaceId: "ws", tabIds: ["a"], activeTabId: null, modeOf: modes({}), visible: false }),
    ).toBeNull();
    expect(resolveEmptyMainPane({ workspaceId: "ws", tabIds: [], activeTabId: null, modeOf: modes({}), visible: true })).toBeNull();
  });
});
