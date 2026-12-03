import { describe, expect, it } from "vitest";
import { BROWSER_SURFACE_CHROME } from "../Surface/browserChrome";
import { buildWorkspaceAppMoreMenuModel } from "./workspaceAppChromeModel";
import {
  decideSurfaceHostOpenAction,
  isNativeSurfaceApp,
  isOwnerOpenedSurfaceTab,
  resolveHostedSurfaceOpenPlacement,
  resolveSurfaceAppCopyUrl,
  resolveSurfaceStreamOwner,
  resolveWorkspaceAppBodyKind,
  shouldShowTabInSidebarStrip,
  stripSurfaceAskChrome,
  surfaceAppIdForTab,
} from "./workspaceAppHostModel";

describe("workspaceAppHostModel", () => {
  it("routes native surface sources to the surface body and iframe sources to iframe", () => {
    expect(
      resolveWorkspaceAppBodyKind({
        source: { kind: "surface", plugin_id: "browser", surface_id: "browser", tab_id: "t1" },
      }),
    ).toBe("surface");
    expect(isNativeSurfaceApp({ source: { kind: "surface", plugin_id: "browser", surface_id: "browser" } })).toBe(true);
    expect(resolveWorkspaceAppBodyKind({ source: { kind: "dir", path: "/tmp/app" } })).toBe("iframe");
    expect(resolveWorkspaceAppBodyKind({ source: { kind: "core", slug: "canvas" } })).toBe("iframe");
    expect(isNativeSurfaceApp(null)).toBe(false);
  });

  it("strips duplicate inner Ask buttons while preserving page toolbar and Take control", () => {
    const hosted = stripSurfaceAskChrome(BROWSER_SURFACE_CHROME);
    expect(hosted.snip).toBe(false);
    expect(hosted.pointAndAsk).toBe(false);
    expect(hosted.takeControl).toBe(true);
    expect(hosted.openExternal).toBe(true);
    expect(hosted.clipboard).toBe(true);
    expect(hosted.toolbar.map((item) => item.id)).toEqual([
      "back",
      "forward",
      "reload",
      "address",
      "profile",
    ]);
  });

  it("resolves stream owner label for agent-owned and owner-opened browsers", () => {
    expect(resolveSurfaceStreamOwner("Elgar", "tab-agent")).toBe("Elgar");
    expect(resolveSurfaceStreamOwner(null, null)).toBe("User");
    expect(resolveSurfaceStreamOwner("  ", null)).toBe("User");
    expect(resolveSurfaceStreamOwner(null, "tab-agent")).toBe("");
  });

  it("resolves copy URL from live state first, then app.state.url", () => {
    expect(
      resolveSurfaceAppCopyUrl(
        { serve_url: "", state: { url: "https://stored.example" } },
        "https://live.example",
      ),
    ).toBe("https://live.example");
    expect(
      resolveSurfaceAppCopyUrl({ serve_url: "", state: { url: "https://stored.example" } }, ""),
    ).toBe("https://stored.example");
    expect(resolveSurfaceAppCopyUrl({ serve_url: "", state: { url: "   " } }, null)).toBeNull();
  });

  it("hides owner-opened surface tabs from the loose sidebar tab strip while keeping agent-owned tethered tabs", () => {
    const ownerBrowserTab = {
      backing: {
        kind: "surface" as const,
        plugin_id: "browser",
        surface_id: "browser",
        instance_id: "inst-1",
      },
      parent_tab_id: null,
    };
    const agentBrowserTab = {
      backing: {
        kind: "surface" as const,
        plugin_id: "browser",
        surface_id: "browser",
        instance_id: "inst-2",
      },
      parent_tab_id: "tab-agent-1",
    };
    const regularAgentTab = {
      backing: { kind: "chat_backend" as const, plugin_id: "claude", session_id: "s1" },
      parent_tab_id: null,
    };

    expect(isOwnerOpenedSurfaceTab(ownerBrowserTab)).toBe(true);
    expect(shouldShowTabInSidebarStrip(ownerBrowserTab)).toBe(false);

    expect(isOwnerOpenedSurfaceTab(agentBrowserTab)).toBe(false);
    expect(shouldShowTabInSidebarStrip(agentBrowserTab)).toBe(true);

    expect(isOwnerOpenedSurfaceTab(regularAgentTab)).toBe(false);
    expect(shouldShowTabInSidebarStrip(regularAgentTab)).toBe(true);
  });

  it("maps Compass's click decision into an app-host focus action instead of a separate tab", () => {
    expect(surfaceAppIdForTab("tab-b1")).toBe("surface:tab-b1");
    expect(
      decideSurfaceHostOpenAction({
        decision: { action: "focus", tabId: "tab-b1", workspaceId: "ws-2" },
        workspaceId: "ws-1",
      }),
    ).toEqual({
      kind: "focus-app",
      appId: "surface:tab-b1",
      workspaceId: "ws-2",
      peerId: null,
    });
    expect(
      decideSurfaceHostOpenAction({
        decision: { action: "focus", tabId: "tab-b1", workspaceId: "" },
        workspaceId: "ws-1",
        peerId: "peer-rog",
      }),
    ).toEqual({
      kind: "focus-app",
      appId: "surface:tab-b1",
      workspaceId: "ws-1",
      peerId: "peer-rog",
    });
    expect(
      decideSurfaceHostOpenAction({
        decision: { action: "open_new" },
        workspaceId: "ws-1",
      }),
    ).toEqual({
      kind: "launch",
      workspaceId: "ws-1",
    });
  });

  it("honors current and remembered placement modes when opening Browser", () => {
    expect(
      resolveHostedSurfaceOpenPlacement({
        currentMode: "detached",
        isDockHidden: false,
        rememberedMode: "full",
      }),
    ).toEqual({ kind: "focus-detached" });
    expect(
      resolveHostedSurfaceOpenPlacement({
        currentMode: "docked",
        isDockHidden: true,
        rememberedMode: "full",
      }),
    ).toEqual({ kind: "focus-docked", unhide: true });
    expect(
      resolveHostedSurfaceOpenPlacement({
        currentMode: "floating",
        isDockHidden: false,
        rememberedMode: "full",
      }),
    ).toEqual({ kind: "focus-floating" });
    expect(
      resolveHostedSurfaceOpenPlacement({
        currentMode: undefined,
        isDockHidden: false,
        rememberedMode: "docked",
      }),
    ).toEqual({ kind: "dock-right" });
    expect(
      resolveHostedSurfaceOpenPlacement({
        currentMode: undefined,
        isDockHidden: false,
        rememberedMode: "floating",
      }),
    ).toEqual({ kind: "open-floating" });
    expect(
      resolveHostedSurfaceOpenPlacement({
        currentMode: undefined,
        isDockHidden: false,
        rememberedMode: null,
      }),
    ).toEqual({ kind: "open-full" });
  });

  it("builds surface more-menu with all window mode actions and omits iframe-only app actions", () => {
    const fullMenu = buildWorkspaceAppMoreMenuModel({
      mode: "full",
      showPopOut: true,
      isBound: false,
      isSaved: true,
      canDisconnect: true,
      openHandlesCount: 0,
      isSurface: true,
    });
    expect(fullMenu.windowGroup.map((item) => item.id)).toEqual(["float"]);
    expect(fullMenu.appGroup.map((item) => item.id)).toEqual(["copy-link", "stop"]);

    const dockedMenu = buildWorkspaceAppMoreMenuModel({
      mode: "docked",
      showPopOut: true,
      isBound: true,
      isSaved: true,
      canDisconnect: true,
      openHandlesCount: 0,
      isSurface: true,
    });
    expect(dockedMenu.windowGroup.map((item) => item.id)).toEqual([
      "move-to",
      "float",
      "open-as-tab",
      "pop-out",
      "close",
    ]);
    expect(dockedMenu.appGroup.map((item) => item.id)).toEqual(["copy-link", "stop"]);

    const detachedMenu = buildWorkspaceAppMoreMenuModel({
      mode: "detached",
      showPopOut: false,
      isBound: true,
      isSaved: true,
      canDisconnect: true,
      openHandlesCount: 0,
      isSurface: true,
    });
    expect(detachedMenu.windowGroup.map((item) => item.id)).toEqual(["dock-right-in-domios"]);
    expect(detachedMenu.appGroup.map((item) => item.id)).toEqual(["copy-link", "stop"]);
  });
});
