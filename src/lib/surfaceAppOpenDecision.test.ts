import { describe, expect, it } from "vitest";
import type { Tab, Workspace } from "./types";
import type { ActiveAppInstance } from "./workspaceAppsTypes";
import {
  collectSurfaceTabCandidates,
  decideSurfaceAppOwnerClick,
  surfaceAppTargetOf,
  surfaceFocusTabId,
  type SurfaceTabCandidate,
} from "./surfaceAppOpenDecision";

const BROWSER_TARGET = { pluginId: "browser", surfaceId: "browser" } as const;

function makeCandidate(overrides: Partial<SurfaceTabCandidate> = {}): SurfaceTabCandidate {
  return {
    tabId: "tab-browser-1",
    workspaceId: "ws-general",
    pluginId: "browser",
    surfaceId: "browser",
    ownerTabId: null,
    lastActiveAtMs: 1000,
    closed: false,
    ...overrides,
  };
}

function makeSurfaceTab(overrides: Partial<Tab> = {}): Tab {
  return {
    id: "tab-browser-1",
    pty_id: null,
    tab_type: "Terminal",
    title: "Browser",
    cwd: null,
    workspace_id: "ws-general",
    parent_tab_id: null,
    last_active_at_ms: 1000,
    backing: {
      kind: "surface",
      plugin_id: "browser",
      surface_id: "browser",
      instance_id: "inst-1",
      owner_label: false,
    },
    ...overrides,
  };
}

function makeSurfaceApp(overrides: Partial<ActiveAppInstance> = {}): ActiveAppInstance {
  return {
    app_id: "surface:tab-browser-1",
    slug: "browser",
    workspace_id: "ws-general",
    title: "Browser",
    saved: true,
    source: {
      kind: "surface",
      plugin_id: "browser",
      surface_id: "browser",
      tab_id: "tab-browser-1",
    },
    serve_url: "", frame_url: "",
    controller_tab_id: null,
    revision: 1,
    created_at: 1000,
    ...overrides,
  };
}

describe("decideSurfaceAppOwnerClick", () => {
  it("opens a new browser tab when none is running in the workspace", () => {
    expect(
      decideSurfaceAppOwnerClick({
        candidates: [],
        target: BROWSER_TARGET,
        workspaceId: "ws-general",
      }),
    ).toEqual({ action: "open_new" });
  });

  it("focuses the running unowned browser tab", () => {
    expect(
      decideSurfaceAppOwnerClick({
        candidates: [makeCandidate({ tabId: "tab-unowned", ownerTabId: null })],
        target: BROWSER_TARGET,
        workspaceId: "ws-general",
      }),
    ).toEqual({ action: "focus", tabId: "tab-unowned", workspaceId: "ws-general" });
  });

  it("focuses an agent-owned running browser tab", () => {
    expect(
      decideSurfaceAppOwnerClick({
        candidates: [makeCandidate({ tabId: "tab-agent-browser", ownerTabId: "tab-agent-1" })],
        target: BROWSER_TARGET,
        workspaceId: "ws-general",
      }),
    ).toEqual({ action: "focus", tabId: "tab-agent-browser", workspaceId: "ws-general" });
  });

  it("focuses the most recently active tab when several are running", () => {
    const candidates = [
      makeCandidate({ tabId: "tab-old-unowned", ownerTabId: null, lastActiveAtMs: 1000 }),
      makeCandidate({ tabId: "tab-newest-agent", ownerTabId: "agent-a", lastActiveAtMs: 5000 }),
      makeCandidate({ tabId: "tab-mid-agent", ownerTabId: "agent-b", lastActiveAtMs: 3000 }),
    ];
    expect(
      decideSurfaceAppOwnerClick({
        candidates,
        target: BROWSER_TARGET,
        workspaceId: "ws-general",
      }),
    ).toEqual({ action: "focus", tabId: "tab-newest-agent", workspaceId: "ws-general" });
  });

  it("ignores closed tabs", () => {
    expect(
      decideSurfaceAppOwnerClick({
        candidates: [makeCandidate({ tabId: "tab-closed", closed: true, lastActiveAtMs: 9999 })],
        target: BROWSER_TARGET,
        workspaceId: "ws-general",
      }),
    ).toEqual({ action: "open_new" });

    expect(
      decideSurfaceAppOwnerClick({
        candidates: [
          makeCandidate({ tabId: "tab-closed", closed: true, lastActiveAtMs: 9999 }),
          makeCandidate({ tabId: "tab-live", closed: false, lastActiveAtMs: 1000 }),
        ],
        target: BROWSER_TARGET,
        workspaceId: "ws-general",
      }),
    ).toEqual({ action: "focus", tabId: "tab-live", workspaceId: "ws-general" });
  });

  it("scopes selection to the target workspace and surface identity", () => {
    const candidates = [
      makeCandidate({ tabId: "tab-other-ws", workspaceId: "ws-other", lastActiveAtMs: 9000 }),
      makeCandidate({ tabId: "tab-other-surface", pluginId: "other", surfaceId: "browser", lastActiveAtMs: 9000 }),
    ];
    expect(
      decideSurfaceAppOwnerClick({
        candidates,
        target: BROWSER_TARGET,
        workspaceId: "ws-general",
      }),
    ).toEqual({ action: "open_new" });
  });
});

describe("collectSurfaceTabCandidates and helpers", () => {
  it("ignores stale closed surface instances that are absent from live local tabs", () => {
    const liveTab = makeSurfaceTab({ id: "tab-live", last_active_at_ms: 2000, parent_tab_id: "agent-1" });
    const workspace: Workspace = {
      id: "ws-general",
      name: "General",
      tabs: ["tab-live"],
      active_tab_id: "tab-live",
      cwd: null,
    };
    const staleApp = makeSurfaceApp({
      app_id: "surface:tab-closed",
      source: { kind: "surface", plugin_id: "browser", surface_id: "browser", tab_id: "tab-closed" },
      created_at: 9000,
    });

    const candidates = collectSurfaceTabCandidates({
      tabs: { [liveTab.id]: liveTab },
      workspaces: [workspace],
      activeApps: [staleApp],
    });

    expect(
      decideSurfaceAppOwnerClick({
        candidates,
        target: BROWSER_TARGET,
        workspaceId: "ws-general",
      }),
    ).toEqual({ action: "focus", tabId: "tab-live", workspaceId: "ws-general" });
  });

  it("ignores attached remote surface tabs during local lookup and keeps peer tabs during remote lookup", () => {
    const remoteAttached = makeSurfaceTab({
      id: "mesh:peer-rog/tab-remote-b1",
      remote_peer_id: "peer-rog",
      remote_tab_id: "tab-remote-b1",
      workspace_id: "ws-general",
      last_active_at_ms: 5000,
    });
    const localCandidates = collectSurfaceTabCandidates({
      tabs: { [remoteAttached.id]: remoteAttached },
      workspaces: [{ id: "ws-general", name: "General", tabs: [remoteAttached.id], active_tab_id: null, cwd: null }],
      activeApps: [],
      remote: false,
    });
    expect(
      decideSurfaceAppOwnerClick({
        candidates: localCandidates,
        target: BROWSER_TARGET,
        workspaceId: "ws-general",
      }),
    ).toEqual({ action: "open_new" });

    const peerBrowser = makeSurfaceApp({
      app_id: "surface:tab-remote-b1",
      workspace_id: "ws-remote",
      controller_tab_id: "tab-remote-agent",
      source: { kind: "surface", plugin_id: "browser", surface_id: "browser", tab_id: "tab-remote-b1" },
      created_at: 4000,
    });
    const remoteCandidates = collectSurfaceTabCandidates({
      tabs: {},
      workspaces: [],
      activeApps: [peerBrowser],
      remote: true,
    });
    const decision = decideSurfaceAppOwnerClick({
      candidates: remoteCandidates,
      target: BROWSER_TARGET,
      workspaceId: "ws-remote",
    });
    expect(decision).toEqual({ action: "focus", tabId: "tab-remote-b1", workspaceId: "ws-remote" });
    expect(surfaceFocusTabId("tab-remote-b1", "peer-rog")).toBe("mesh:peer-rog/tab-remote-b1");
    expect(surfaceFocusTabId("tab-local-b1", null)).toBe("tab-local-b1");
  });

  it("extracts surface targets only for source.kind === surface", () => {
    expect(surfaceAppTargetOf(makeSurfaceApp())).toEqual(BROWSER_TARGET);
    expect(surfaceAppTargetOf({ source: { kind: "url", url: "https://example.com" } })).toBeNull();
  });
});
