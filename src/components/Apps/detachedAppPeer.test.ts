import { afterEach, describe, expect, it } from "vitest";
import { workspaceAppsSelectionStore } from "../../lib/workspaceApps";
import { detachedAppOwnerPeer, readDetachedAppPeer, rememberDetachedAppPeer } from "./detachedAppPeer";
import { __setNativeAppWindowsAdapterForTest, openWorkspaceAppWindow, type NativeAppWindowsAdapter } from "./workspaceAppNativeWindows";

afterEach(() => {
  localStorage.clear();
  workspaceAppsSelectionStore.resetForTest();
  __setNativeAppWindowsAdapterForTest(null);
});

describe("detached app peer", () => {
  it("round-trips the owning machine through a pop-out and clears it for a local one", async () => {
    __setNativeAppWindowsAdapterForTest({ supported: true, openWindow: async () => null } as unknown as NativeAppWindowsAdapter);
    workspaceAppsSelectionStore.rememberAppPeer("app", "rog");
    await openWorkspaceAppWindow({ appId: "app", workspaceId: "ws", title: "App" });
    workspaceAppsSelectionStore.resetForTest();
    expect(readDetachedAppPeer("app")).toBe("rog");
    expect(detachedAppOwnerPeer("app")).toBe("rog");

    await openWorkspaceAppWindow({ appId: "app", workspaceId: "ws", title: "App", peerId: null });
    expect(readDetachedAppPeer("app")).toBeNull();
  });

  it("ignores malformed storage", () => {
    localStorage.setItem("codeterm.detachedWorkspaceAppPeers.v1", "{nope");
    expect(readDetachedAppPeer("app")).toBeNull();
    rememberDetachedAppPeer("app", "rog");
    expect(readDetachedAppPeer("app")).toBe("rog");
  });
});
