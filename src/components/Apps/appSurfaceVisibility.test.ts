import { describe, expect, it } from "vitest";
import { appSurfaceVisible, type AppSurfaceVisibilityInput } from "./appSurfaceVisibility";

const ready: AppSurfaceVisibilityInput = {
  mode: "floating",
  navigationReady: true,
  workspaceViewShown: true,
  hasDockSlot: true,
  selected: true,
};

describe("appSurfaceVisible", () => {
  it("shows no app, floating included, while the host shows its loading screen", () => {
    for (const mode of ["floating", "docked", "full"] as const) {
      expect(appSurfaceVisible({ ...ready, mode, navigationReady: false })).toBe(false);
    }
  });

  it("keeps a floating app on screen outside the workspace view", () => {
    expect(appSurfaceVisible({ ...ready, workspaceViewShown: false })).toBe(true);
  });

  it("shows a docked app only in its slot and a tab app only while selected, in the workspace view", () => {
    expect(appSurfaceVisible({ ...ready, mode: "docked" })).toBe(true);
    expect(appSurfaceVisible({ ...ready, mode: "docked", hasDockSlot: false })).toBe(false);
    expect(appSurfaceVisible({ ...ready, mode: "full", selected: false })).toBe(false);
    expect(appSurfaceVisible({ ...ready, mode: "full", workspaceViewShown: false })).toBe(false);
  });
});
