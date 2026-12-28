import { describe, expect, it } from "vitest";
import {
  ASSISTANT_MESSAGE_MAX_HEIGHT_PX,
  collapseScrollTopAdjustment,
  collapsibleBarView,
  collapsibleBodyLayout,
  shouldCollapseMessage,
} from "./collapsibleMessageModel";

describe("collapsibleMessageModel", () => {
  it("caps assistant messages strictly above the configured limit with a 1px subpixel tolerance", () => {
    const cap = ASSISTANT_MESSAGE_MAX_HEIGHT_PX;
    expect(shouldCollapseMessage(0)).toBe(false);
    expect(shouldCollapseMessage(450)).toBe(false);
    expect(shouldCollapseMessage(cap)).toBe(false);
    expect(shouldCollapseMessage(cap + 1)).toBe(false);
    expect(shouldCollapseMessage(cap + 2)).toBe(true);
    expect(shouldCollapseMessage(3400)).toBe(true);
    expect(shouldCollapseMessage(Number.NaN)).toBe(false);
    expect(shouldCollapseMessage(600, 500)).toBe(true);
  });

  it("caps and clips content only while collapsed", () => {
    const collapsed = collapsibleBodyLayout(1100, true);
    const collapsedCap = Number.parseFloat(collapsed.maxHeight ?? "");
    expect(Number.isFinite(collapsedCap)).toBe(true);
    expect(collapsedCap).toBeGreaterThan(0);
    expect(collapsed.overflowY).toBe("hidden");

    const expanded = collapsibleBodyLayout(1100, false);
    expect(expanded.maxHeight).toBeUndefined();
    expect(expanded.overflowY).toBeUndefined();

    const preMeasureCap = collapsibleBodyLayout(1100, false, true);
    const preMeasureHeight = Number.parseFloat(preMeasureCap.maxHeight ?? "");
    expect(Number.isFinite(preMeasureHeight)).toBe(true);
    expect(preMeasureHeight).toBeGreaterThan(0);
    expect(preMeasureCap.overflowY).toBe("hidden");
  });

  it("derives the disclosure control only from overflow and explicit expansion", () => {
    expect(collapsibleBarView({ overflowing: false, expanded: false })).toEqual({
      visible: false,
      isCollapsed: false,
      toggleLabel: "Full view",
    });

    expect(collapsibleBarView({ overflowing: false, expanded: true })).toEqual({
      visible: true,
      isCollapsed: false,
      toggleLabel: "Collapse",
    });

    expect(collapsibleBarView({ overflowing: true, expanded: false })).toEqual({
      visible: true,
      isCollapsed: true,
      toggleLabel: "Full view",
    });

    expect(collapsibleBarView({ overflowing: true, expanded: true })).toEqual({
      visible: true,
      isCollapsed: false,
      toggleLabel: "Collapse",
    });
  });

  it("computes scrollTop compensation only when collapsing shifts the control upward", () => {
    expect(collapseScrollTopAdjustment({ beforeButtonTop: 600, afterButtonTop: -900, scrollTop: 3000 })).toBe(1500);
    expect(collapseScrollTopAdjustment({ beforeButtonTop: 600, afterButtonTop: -900, scrollTop: 400 })).toBe(0);
    expect(collapseScrollTopAdjustment({ beforeButtonTop: 600, afterButtonTop: 600, scrollTop: 3000 })).toBeNull();
    expect(collapseScrollTopAdjustment({ beforeButtonTop: 600, afterButtonTop: 720, scrollTop: 3000 })).toBeNull();
    expect(collapseScrollTopAdjustment({ beforeButtonTop: 600, afterButtonTop: -900, scrollTop: 0 })).toBeNull();
  });
});
