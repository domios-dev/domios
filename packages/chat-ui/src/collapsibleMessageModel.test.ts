import { describe, expect, it } from "vitest";
import {
  ASSISTANT_MESSAGE_MAX_HEIGHT_PX,
  collapseScrollTopAdjustment,
  collapsibleBarView,
  collapsibleBodyLayout,
  formatStreamingLength,
  shouldCollapseMessage,
} from "./collapsibleMessageModel";

describe("collapsibleMessageModel", () => {
  it("caps assistant messages strictly above 1100px with a 1px subpixel tolerance", () => {
    expect(ASSISTANT_MESSAGE_MAX_HEIGHT_PX).toBe(1100);
    expect(shouldCollapseMessage(0)).toBe(false);
    expect(shouldCollapseMessage(450)).toBe(false);
    expect(shouldCollapseMessage(1100)).toBe(false);
    expect(shouldCollapseMessage(1101)).toBe(false);
    expect(shouldCollapseMessage(1102)).toBe(true);
    expect(shouldCollapseMessage(3400)).toBe(true);
    expect(shouldCollapseMessage(Number.NaN)).toBe(false);
    expect(shouldCollapseMessage(600, 500)).toBe(true);
  });

  it("applies height cap and bottom fade mask only while collapsed", () => {
    const collapsed = collapsibleBodyLayout(1100, true);
    expect(collapsed.maxHeight).toBe("1100px");
    expect(collapsed.overflowY).toBe("hidden");
    expect(collapsed.maskImage).toContain("linear-gradient");
    expect(collapsed.WebkitMaskImage).toBe(collapsed.maskImage);

    expect(collapsibleBodyLayout(1100, false)).toEqual({});

    const preMeasureCap = collapsibleBodyLayout(1100, false, true);
    expect(preMeasureCap).toEqual({ maxHeight: "1100px", overflowY: "hidden" });
    expect(preMeasureCap.maskImage).toBeUndefined();
  });

  it("formats live streaming character counts compactly", () => {
    expect(formatStreamingLength(undefined)).toBeNull();
    expect(formatStreamingLength(0)).toBeNull();
    expect(formatStreamingLength(-5)).toBeNull();
    expect(formatStreamingLength(420)).toBe("420 chars");
    expect(formatStreamingLength(15000)).toBe("15.0k chars");
    expect(formatStreamingLength(15260)).toBe("15.3k chars");
  });

  it("derives bar visibility, toggle label, and streaming indicator from state", () => {
    expect(collapsibleBarView({ overflowing: false, expanded: false, streaming: true, contentLength: 400 })).toEqual({
      visible: false,
      isCollapsed: false,
      toggleLabel: "Full view",
      showStreamingIndicator: false,
      streamingDetail: null,
    });

    expect(collapsibleBarView({ overflowing: false, expanded: false, streaming: false, contentLength: 400 })).toEqual({
      visible: false,
      isCollapsed: false,
      toggleLabel: "Full view",
      showStreamingIndicator: false,
      streamingDetail: null,
    });

    expect(collapsibleBarView({ overflowing: true, expanded: false, streaming: true, contentLength: 15000 })).toEqual({
      visible: true,
      isCollapsed: true,
      toggleLabel: "Full view",
      showStreamingIndicator: true,
      streamingDetail: "15.0k chars",
    });

    expect(collapsibleBarView({ overflowing: true, expanded: true, streaming: true, contentLength: 15000 })).toEqual({
      visible: true,
      isCollapsed: false,
      toggleLabel: "Collapse",
      showStreamingIndicator: true,
      streamingDetail: "15.0k chars",
    });

    expect(collapsibleBarView({ overflowing: true, expanded: false, streaming: false, contentLength: 15000 })).toEqual({
      visible: true,
      isCollapsed: true,
      toggleLabel: "Full view",
      showStreamingIndicator: false,
      streamingDetail: null,
    });

    expect(collapsibleBarView({ overflowing: true, expanded: true, streaming: false, contentLength: 15000 })).toEqual({
      visible: true,
      isCollapsed: false,
      toggleLabel: "Collapse",
      showStreamingIndicator: false,
      streamingDetail: null,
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
