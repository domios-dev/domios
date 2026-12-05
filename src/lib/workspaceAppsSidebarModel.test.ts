import { describe, expect, it } from "vitest";
import {
  borrowedSlugsForScope,
  buildScopedAppItems,
  canRemoveAppFromScope,
  dropClosedSurfaceInstances,
  filterAppsForSidebarScope,
  findRunningInstanceInScope,
  findStaleSurfaceAppIds,
  hasUnlistedSurfaceTab,
  resolveSidebarAppRowState,
  scopeAgentTabIds,
  shouldBreatheDot,
  sidebarAppRowAriaLabel,
  sidebarAppsGroupSummary,
  sidebarScopeRemoveLabel,
} from "./workspaceAppsSidebarModel";
import {
  isSurfaceWorkspaceApp,
  surfaceTabIdFromAppId,
  surfaceTabIdOfApp,
  type ActiveAppInstance,
  type AppScope,
  type SavedWorkspaceApp,
} from "./workspaceAppsTypes";
import { partitionWorkspaceAppsByController } from "./workspaceApps";

function makeActive(overrides: Partial<ActiveAppInstance> = {}): ActiveAppInstance {
  return {
    app_id: "app-1",
    slug: "office",
    workspace_id: "ws-1",
    title: "Agent Office 3D",
    icon: "sparkles",
    saved: true,
    source: { kind: "dir", path: "/apps/office" },
    serve_url: "http://127.0.0.1:45000/index.html",
    controller_tab_id: null,
    scope: { kind: "team", team_id: "team-1" },
    revision: 1,
    created_at: 1000,
    ...overrides,
  };
}

function makeSaved(overrides: Partial<SavedWorkspaceApp> = {}): SavedWorkspaceApp {
  return {
    id: "saved-1",
    slug: "office",
    workspace_id: "ws-1",
    title: "Agent Office 3D",
    icon: "sparkles",
    source: { kind: "dir", path: "/apps/office" },
    protocol_version: 1,
    scope: { kind: "team", team_id: "team-1" },
    installed_scopes: [{ kind: "team", team_id: "team-1" }],
    created_at: 1000,
    updated_at: 2000,
    ...overrides,
  };
}

describe("workspaceAppsSidebarModel", () => {
  const general: AppScope = { kind: "general" };
  const team1: AppScope = { kind: "team", team_id: "team-1" };
  const team2: AppScope = { kind: "team", team_id: "team-2" };
  const agentTab: AppScope = { kind: "tab", tab_id: "tab-a1" };

  it("keeps running and stopped rows in one stable slug-keyed order so Stop never moves the row", () => {
    const savedA = makeSaved({ id: "s-a", slug: "alpha", title: "Alpha" });
    const savedB = makeSaved({ id: "s-b", slug: "beta", title: "Beta" });
    const savedC = makeSaved({ id: "s-c", slug: "gamma", title: "Gamma" });
    const runningB = makeActive({ app_id: "app-b", slug: "beta", title: "Beta" });
    const slugless = makeActive({ app_id: "app-z", slug: null, title: "Scratch" });

    const beforeStop = buildScopedAppItems([runningB, slugless], [savedC, savedA, savedB]);
    expect(beforeStop.map((item) => [item.orderKey, item.running, item.key])).toEqual([
      ["alpha", false, "slug:alpha"],
      ["app-z", true, "active:app-z"],
      ["beta", true, "slug:beta"],
      ["gamma", false, "slug:gamma"],
    ]);

    const afterStop = buildScopedAppItems([slugless], [savedC, savedA, savedB]);
    expect(afterStop.map((item) => [item.orderKey, item.running, item.key])).toEqual([
      ["alpha", false, "slug:alpha"],
      ["app-z", true, "active:app-z"],
      ["beta", false, "slug:beta"],
      ["gamma", false, "slug:gamma"],
    ]);
    expect(beforeStop.findIndex((item) => item.slug === "beta")).toBe(
      afterStop.findIndex((item) => item.slug === "beta"),
    );

    const customOrder = ["gamma", "beta", "alpha"];
    const orderedRunning = buildScopedAppItems([runningB], [savedA, savedB, savedC], customOrder);
    const orderedStopped = buildScopedAppItems([], [savedA, savedB, savedC], customOrder);
    expect(orderedRunning.map((item) => item.slug)).toEqual(["gamma", "beta", "alpha"]);
    expect(orderedStopped.map((item) => item.slug)).toEqual(["gamma", "beta", "alpha"]);
  });

  it("hides home rows while borrowed by one of that scope's agents and restores them on stop", () => {
    const tabs = {
      "tab-main": { id: "tab-main", team_id: null },
      "tab-t1": { id: "tab-t1", team_id: "team-1" },
      "tab-t2": { id: "tab-t2", team_id: "team-2" },
      "tab-remote": { id: "tab-remote", team_id: "team-1", remote_peer_id: "peer-rog" },
    };

    expect(scopeAgentTabIds(team1, tabs)).toEqual(new Set(["tab-t1"]));
    expect(scopeAgentTabIds(general, tabs)).toEqual(new Set(["tab-main"]));
    expect(scopeAgentTabIds(agentTab, tabs)).toEqual(new Set());

    const officeSaved = makeSaved({
      slug: "office",
      installed_scopes: [team1, team2, general],
    });
    const borrowedByTeam1Agent = makeActive({
      app_id: "app-borrowed",
      slug: "office",
      controller_tab_id: "tab-t1",
      scope: { kind: "tab", tab_id: "tab-t1" },
    });

    expect(borrowedSlugsForScope([borrowedByTeam1Agent], team1, scopeAgentTabIds(team1, tabs))).toEqual(
      new Set(["office"]),
    );

    const team1WhileBorrowed = filterAppsForSidebarScope({
      active: [borrowedByTeam1Agent],
      saved: [officeSaved],
      scope: team1,
      scopeTabIds: scopeAgentTabIds(team1, tabs),
    });
    expect(team1WhileBorrowed.active).toEqual([]);
    expect(team1WhileBorrowed.saved).toEqual([]);

    const team2WhileTeam1Borrowed = filterAppsForSidebarScope({
      active: [borrowedByTeam1Agent],
      saved: [officeSaved],
      scope: team2,
      scopeTabIds: scopeAgentTabIds(team2, tabs),
    });
    expect(team2WhileTeam1Borrowed.saved.map((app) => app.slug)).toEqual(["office"]);

    const team1AfterStop = filterAppsForSidebarScope({
      active: [],
      saved: [officeSaved],
      scope: team1,
      scopeTabIds: scopeAgentTabIds(team1, tabs),
    });
    expect(team1AfterStop.saved.map((app) => app.slug)).toEqual(["office"]);
  });

  it("hides a General app while any agent holds it, and shows it again once it returns", () => {
    const studio = makeSaved({ slug: "studio", scope: general, installed_scopes: [general] });
    const heldByTeamAgent = makeActive({ app_id: "app-studio", slug: "studio", controller_tab_id: "tab-team-agent", scope: { kind: "tab", tab_id: "tab-team-agent" } });
    expect(filterAppsForSidebarScope({ active: [heldByTeamAgent], saved: [studio], scope: general, scopeTabIds: new Set(["tab-main"]) }).saved).toEqual([]);
    expect(filterAppsForSidebarScope({ active: [], saved: [studio], scope: general, scopeTabIds: new Set(["tab-main"]) }).saved.map((app) => app.slug)).toEqual(["studio"]);
  });

  it("shows running-only for observed remote scopes and agent scopes, and installed+running for local General and Team", () => {
    const genSaved = makeSaved({ id: "s-gen", slug: "notes", scope: general, installed_scopes: [general] });
    const teamBundled = makeSaved({
      id: "s-b",
      slug: "board",
      bundled_by_team: "team-1",
      installed_scopes: [],
      scope: undefined,
    });
    const runningTeam = makeActive({ app_id: "app-t", slug: "live", scope: team1 });

    const localGen = filterAppsForSidebarScope({ active: [], saved: [genSaved], scope: general });
    expect(localGen.saved.map((s) => s.slug)).toEqual(["notes"]);

    const localTeam = filterAppsForSidebarScope({ active: [runningTeam], saved: [teamBundled], scope: team1 });
    expect(localTeam.active.map((a) => a.app_id)).toEqual(["app-t"]);
    expect(localTeam.saved.map((s) => s.slug)).toEqual(["board"]);

    const remoteTeam = filterAppsForSidebarScope({
      active: [runningTeam],
      saved: [teamBundled],
      scope: team1,
      remote: true,
    });
    expect(remoteTeam.active.map((a) => a.app_id)).toEqual(["app-t"]);
    expect(remoteTeam.saved).toEqual([]);

    const underAgent = filterAppsForSidebarScope({
      active: [makeActive({ app_id: "app-a", slug: "notes", scope: agentTab, controller_tab_id: "tab-a1" })],
      saved: [genSaved],
      scope: agentTab,
    });
    expect(underAgent.active.map((a) => a.app_id)).toEqual(["app-a"]);
    expect(underAgent.saved).toEqual([]);
  });

  it("resolves row states, breathing dot with reduced motion, aria-labels, and visible group counts", () => {
    expect(resolveSidebarAppRowState({ running: true, starting: false, stopping: false })).toBe("running");
    expect(resolveSidebarAppRowState({ running: true, starting: false, stopping: true })).toBe("stopping");
    expect(resolveSidebarAppRowState({ running: false, starting: true, stopping: false })).toBe("starting");
    expect(resolveSidebarAppRowState({ running: false, starting: false, stopping: false })).toBe("stopped");

    expect(shouldBreatheDot("starting", false)).toBe(true);
    expect(shouldBreatheDot("stopping", false)).toBe(true);
    expect(shouldBreatheDot("running", false)).toBe(false);
    expect(shouldBreatheDot("stopped", false)).toBe(false);
    expect(shouldBreatheDot("starting", true)).toBe(false);
    expect(shouldBreatheDot("stopping", true)).toBe(false);

    expect(sidebarAppRowAriaLabel("Agent Office 3D", "running")).toBe("Agent Office 3D, running");
    expect(sidebarAppRowAriaLabel("Agent Office 3D", "stopping")).toBe("Agent Office 3D, stopping");
    expect(sidebarAppRowAriaLabel("Agent Office 3D", "stopped")).toBe("Agent Office 3D, stopped");
    expect(sidebarAppRowAriaLabel("Agent Office 3D", "starting")).toBe("Agent Office 3D, starting");

    const one = buildScopedAppItems([], [makeSaved()]);
    expect(sidebarAppsGroupSummary([], null, false)).toEqual({ count: 0, visible: false, expanded: true });
    expect(sidebarAppsGroupSummary([], null, true)).toEqual({ count: 0, visible: true, expanded: true });
    expect(sidebarAppsGroupSummary(one, null, false)).toEqual({ count: 1, visible: true, expanded: true });
    const four = buildScopedAppItems(
      [],
      [1, 2, 3, 4].map((n) => makeSaved({ id: `s-${n}`, slug: `app-${n}`, title: `App ${n}` })),
    );
    expect(sidebarAppsGroupSummary(four, null, false)).toEqual({ count: 4, visible: true, expanded: false });
    expect(sidebarAppsGroupSummary(four, true, false)).toEqual({ count: 4, visible: true, expanded: true });
  });

  it("governs scope-only Remove eligibility and labels", () => {
    expect(sidebarScopeRemoveLabel(team1)).toBe("Remove from Team");
    expect(sidebarScopeRemoveLabel(general)).toBe("Remove from General");
    expect(sidebarScopeRemoveLabel(agentTab)).toBeNull();

    expect(
      canRemoveAppFromScope({ scope: team1, slug: "office", installedInScope: true }),
    ).toBe(true);
    expect(
      canRemoveAppFromScope({ scope: general, slug: "office", installedInScope: true }),
    ).toBe(true);
    expect(
      canRemoveAppFromScope({ scope: general, slug: "canvas", sourceKind: "core", installedInScope: true }),
    ).toBe(true);
    expect(
      canRemoveAppFromScope({ scope: general, slug: "browser", bundledByPlugin: "browser", isSurface: true, sourceKind: "surface", installedInScope: true }),
    ).toBe(true);
    expect(
      canRemoveAppFromScope({ scope: general, slug: "bitwarden", bundledByPlugin: "bitwarden", sourceKind: "dir", installedInScope: true }),
    ).toBe(true);
    expect(
      canRemoveAppFromScope({ scope: general, slug: "live-transcript", sourceKind: "builtin", installedInScope: true }),
    ).toBe(false);
    expect(
      canRemoveAppFromScope({ scope: team1, slug: "office", bundledByTeam: "team-1", installedInScope: true }),
    ).toBe(false);
    expect(
      canRemoveAppFromScope({ scope: general, slug: "office", bundledByTeam: "team-1", installedInScope: true }),
    ).toBe(true);
    expect(
      canRemoveAppFromScope({ scope: team1, peerId: "peer-rog", slug: "office", installedInScope: true }),
    ).toBe(false);
    expect(
      canRemoveAppFromScope({ scope: agentTab, slug: "office", installedInScope: true }),
    ).toBe(false);
    expect(
      canRemoveAppFromScope({ scope: team1, slug: null, installedInScope: true }),
    ).toBe(false);
    expect(
      canRemoveAppFromScope({ scope: team1, slug: "office", installedInScope: false }),
    ).toBe(false);
  });

  it("finds an existing running instance by slug in a target scope", () => {
    const running = makeActive({ app_id: "app-existing", slug: "office", scope: agentTab, controller_tab_id: "tab-a1" });
    expect(findRunningInstanceInScope([running], "office", agentTab)?.app_id).toBe("app-existing");
    expect(findRunningInstanceInScope([running], "office", team1)).toBeNull();
    expect(findRunningInstanceInScope([running], null, agentTab)).toBeNull();
  });

  it("keeps native surface apps in General launcher, removable from scope, and out of agent app attachments", () => {
    const savedBrowser = makeSaved({
      id: "surface:browser:browser",
      slug: "browser",
      title: "Browser",
      icon: "globe",
      scope: general,
      installed_scopes: [general],
      bundled_by_plugin: "browser",
      source: { kind: "surface", plugin_id: "browser", surface_id: "browser" },
    });
    const agentBrowser = makeActive({
      app_id: "surface:tab-b1",
      slug: "browser",
      title: "Browser",
      icon: "globe",
      scope: { kind: "tab", tab_id: "tab-gen" },
      controller_tab_id: "tab-gen",
      bundled_by_plugin: "browser",
      source: { kind: "surface", plugin_id: "browser", surface_id: "browser", tab_id: "tab-b1" },
      serve_url: "",
    });

    expect(isSurfaceWorkspaceApp(savedBrowser)).toBe(true);
    expect(surfaceTabIdOfApp(agentBrowser)).toBe("tab-b1");
    expect(surfaceTabIdFromAppId("surface:tab-b1")).toBe("tab-b1");
    expect(surfaceTabIdFromAppId("app_12345678")).toBeNull();

    expect(borrowedSlugsForScope([agentBrowser], general, new Set(["tab-gen"])).has("browser")).toBe(false);
    const generalScoped = filterAppsForSidebarScope({
      active: [agentBrowser],
      saved: [savedBrowser],
      scope: general,
      allActive: [agentBrowser],
      scopeTabIds: new Set(["tab-gen"]),
    });
    expect(generalScoped.saved.map((s) => s.slug)).toEqual(["browser"]);

    expect(
      canRemoveAppFromScope({
        scope: general,
        slug: "browser",
        bundledByPlugin: "browser",
        isSurface: true,
        sourceKind: "surface",
        installedInScope: true,
      }),
    ).toBe(true);

    const partitioned = partitionWorkspaceAppsByController([agentBrowser], new Set(["tab-gen"]));
    expect(partitioned.boundByTab.size).toBe(0);
    expect(partitioned.ownerApps).toHaveLength(0);
  });

  it("drops closed surface instances from sidebar projection and restores the saved Browser entry", () => {
    const savedBrowser = makeSaved({
      id: "surface:browser:browser",
      slug: "browser",
      title: "Browser",
      icon: "globe",
      scope: general,
      installed_scopes: [general],
      bundled_by_plugin: "browser",
      source: { kind: "surface", plugin_id: "browser", surface_id: "browser" },
    });
    const runningBrowser = makeActive({
      app_id: "surface:37f54881",
      slug: "browser",
      title: "Browser",
      icon: "globe",
      scope: general,
      controller_tab_id: null,
      bundled_by_plugin: "browser",
      source: { kind: "surface", plugin_id: "browser", surface_id: "browser", tab_id: "37f54881" },
      serve_url: "",
    });
    const regularApp = makeActive({
      app_id: "app-canvas-1",
      slug: "canvas",
      title: "Canvas",
      scope: general,
    });

    // While tab 37f54881 is live, Browser shows as running with its surface instance.
    const live = new Set(["tab-main", "37f54881"]);
    expect(findStaleSurfaceAppIds([runningBrowser, regularApp], live)).toEqual([]);
    expect(hasUnlistedSurfaceTab([runningBrowser], new Set(["37f54881"]))).toBe(false);
    const liveScoped = filterAppsForSidebarScope({
      active: [runningBrowser, regularApp],
      saved: [savedBrowser],
      scope: general,
      liveTabIds: live,
    });
    const liveRows = buildScopedAppItems(liveScoped.active, liveScoped.saved);
    const liveBrowser = liveRows.find((r) => r.slug === "browser");
    expect(liveBrowser?.running).toBe(true);
    expect(liveBrowser?.activeInstance?.app_id).toBe("surface:37f54881");

    // Once tab 37f54881 closes, only non-surface apps remain active and Browser falls back to saved.
    const afterClose = new Set(["tab-main"]);
    expect(findStaleSurfaceAppIds([runningBrowser, regularApp], afterClose)).toEqual(["surface:37f54881"]);
    expect(dropClosedSurfaceInstances([runningBrowser, regularApp], afterClose).map((a) => a.app_id)).toEqual([
      "app-canvas-1",
    ]);
    const closedScoped = filterAppsForSidebarScope({
      active: [runningBrowser, regularApp],
      saved: [savedBrowser],
      scope: general,
      liveTabIds: afterClose,
    });
    const closedRows = buildScopedAppItems(closedScoped.active, closedScoped.saved);
    const closedBrowser = closedRows.find((r) => r.slug === "browser");
    expect(closedBrowser?.running).toBe(false);
    expect(closedBrowser?.activeInstance).toBeNull();
    expect(closedBrowser?.savedApp?.slug).toBe("browser");

    // A newly opened surface tab not yet listed in active triggers refresh detection.
    expect(hasUnlistedSurfaceTab([regularApp], new Set(["tab-new-browser"]))).toBe(true);
  });
});
