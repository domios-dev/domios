import { describe, expect, it } from "vitest";
import { appSelectionLeftBehind } from "./workspaceAppsSelection";

const tabInPr = { activeAppId: "app_calm", activeAppWorkspaceId: "ws_pr" };

describe("appSelectionLeftBehind", () => {
  it("closes an app tab when the user switches to another workspace", () => {
    expect(appSelectionLeftBehind(tabInPr, "ws_pr", "ws_ot")).toBe(true);
  });

  it("keeps it when the switch lands on its own workspace (opening an app elsewhere)", () => {
    expect(appSelectionLeftBehind(tabInPr, "ws_ot", "ws_pr")).toBe(false);
  });

  it("keeps it without a real switch, before the first workspace, and for apps of a peer", () => {
    expect(appSelectionLeftBehind(tabInPr, "ws_pr", "ws_pr")).toBe(false);
    expect(appSelectionLeftBehind(tabInPr, null, "ws_ot")).toBe(false);
    expect(appSelectionLeftBehind({ ...tabInPr, activeAppPeerId: "air" }, "ws_pr", "ws_ot")).toBe(false);
    expect(appSelectionLeftBehind({ activeAppId: null, activeAppWorkspaceId: null }, "ws_pr", "ws_ot")).toBe(false);
  });
});
