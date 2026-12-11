import { describe, expect, it } from "vitest";
import { buildStoreAppItems, filterFlatStoreApps, type MuxContextSnapshot, type StoreAppsListResponse } from "./storeModel";
import {
  canAddStoreAppToGeneral,
  isStoreAppHiddenFromAllScopes,
  isStoreAppInstalledInScope,
  shouldShowAddToGeneralCardAction,
  storeAppInstallTargets,
} from "./storeAppScopeModel";

const MUX: MuxContextSnapshot = {
  workspaces: [
    { id: "ws-general", name: "General", protected: true } as MuxContextSnapshot["workspaces"][number],
    { id: "ws-proj", name: "Project", protected: false } as MuxContextSnapshot["workspaces"][number],
  ],
  teams: [
    { id: "team-alpha", name: "Alpha", workspace_id: "ws-proj" } as MuxContextSnapshot["teams"][number],
    { id: "team-beta", name: "Beta", workspace_id: "ws-proj" } as MuxContextSnapshot["teams"][number],
  ],
  tabs: {},
  activeWorkspaceId: "ws-general",
};

function makeResponse(overrides?: Partial<StoreAppsListResponse>): StoreAppsListResponse {
  return {
    active: [],
    saved: [
      {
        id: "core:canvas",
        slug: "canvas",
        workspace_id: "ws-general",
        scope: { kind: "general" },
        installed_scopes: [{ kind: "general" }],
        core: true,
        title: "Canvas",
        description: "Visual board",
        icon: "layout",
        source: { kind: "core", slug: "canvas", entry: "index.html" },
        protocol_version: 1,
        created_at: 0,
        updated_at: 0,
      },
      {
        id: "surface:browser:browser",
        slug: "browser",
        workspace_id: "ws-general",
        scope: { kind: "general" },
        installed_scopes: [{ kind: "general" }],
        bundled_by_plugin: "browser",
        bundled_by_plugin_name: "Browser",
        title: "Browser",
        description: "Native browser",
        icon: "globe",
        source: { kind: "surface", plugin_id: "browser", surface_id: "browser" },
        protocol_version: 1,
        created_at: 0,
        updated_at: 0,
      },
      {
        id: "saved:office",
        slug: "office",
        workspace_id: "ws-proj",
        scope: { kind: "team", team_id: "team-alpha" },
        installed_scopes: [{ kind: "team", team_id: "team-alpha" }],
        bundled_by_team: "team-alpha",
        title: "Agent Office",
        description: "Team office",
        icon: "sparkles",
        source: { kind: "dir", path: "/apps/office" },
        protocol_version: 1,
        created_at: 0,
        updated_at: 0,
      },
      {
        id: "builtin:live-transcript",
        slug: "live-transcript",
        workspace_id: "ws-general",
        scope: { kind: "general" },
        installed_scopes: [],
        title: "Live Transcript",
        description: "Transcript",
        icon: "audio-lines",
        source: { kind: "builtin", id: "live-transcript" },
        protocol_version: 1,
        created_at: 0,
        updated_at: 0,
      },
    ],
    ...overrides,
  };
}

describe("storeAppScopeModel", () => {
  it("tracks General installation and re-add eligibility for Core, Surface, Team-bundled, and Builtin apps", () => {
    const items = buildStoreAppItems(makeResponse(), MUX);
    const canvas = items.find((i) => i.slug === "canvas")!;
    const browser = items.find((i) => i.slug === "browser")!;
    const office = items.find((i) => i.slug === "office")!;
    const transcript = items.find((i) => i.slug === "live-transcript")!;

    expect(isStoreAppInstalledInScope(canvas, { kind: "general" })).toBe(true);
    expect(canAddStoreAppToGeneral(canvas)).toBe(false);
    expect(shouldShowAddToGeneralCardAction(canvas)).toBe(false);
    expect(storeAppInstallTargets(canvas, MUX).map((t) => t.key)).toEqual(["team:team-alpha", "team:team-beta"]);

    expect(isStoreAppInstalledInScope(browser, { kind: "general" })).toBe(true);
    expect(canAddStoreAppToGeneral(browser)).toBe(false);
    expect(storeAppInstallTargets(browser, MUX).map((t) => t.key)).toEqual(["team:team-alpha", "team:team-beta"]);

    // Team-bundled app not in General can be added to General, but keeps Open on its card because it is still installed in Alpha.
    expect(isStoreAppInstalledInScope(office, { kind: "team", team_id: "team-alpha" })).toBe(true);
    expect(canAddStoreAppToGeneral(office)).toBe(true);
    expect(isStoreAppHiddenFromAllScopes(office)).toBe(false);
    expect(shouldShowAddToGeneralCardAction(office)).toBe(false);
    expect(storeAppInstallTargets(office, MUX).map((t) => t.key)).toEqual(["general", "team:team-beta"]);

    // Builtin tab-only app never offers scope install targets.
    expect(canAddStoreAppToGeneral(transcript)).toBe(false);
    expect(storeAppInstallTargets(transcript, MUX)).toEqual([]);
  });

  it("offers Add to General on the Store card and Detail Sheet when Canvas or Browser is removed from General", () => {
    const base = makeResponse();
    const removed = makeResponse({
      saved: base.saved.map((app) =>
        app.slug === "canvas" || app.slug === "browser" ? { ...app, installed_scopes: [] } : app,
      ),
    });
    const items = buildStoreAppItems(removed, MUX);
    const canvas = items.find((i) => i.slug === "canvas")!;
    const browser = items.find((i) => i.slug === "browser")!;

    for (const app of [canvas, browser]) {
      expect(isStoreAppInstalledInScope(app, { kind: "general" })).toBe(false);
      expect(isStoreAppHiddenFromAllScopes(app)).toBe(true);
      expect(canAddStoreAppToGeneral(app)).toBe(true);
      expect(shouldShowAddToGeneralCardAction(app)).toBe(true);
      expect(storeAppInstallTargets(app, MUX).map((t) => t.key)).toEqual([
        "general",
        "team:team-alpha",
        "team:team-beta",
      ]);
    }

    // Removed apps stay visible under Store -> All, and disappear from Store -> General until re-added.
    expect(filterFlatStoreApps(items, "all", "").map((i) => i.slug)).toContain("canvas");
    expect(filterFlatStoreApps(items, "all", "").map((i) => i.slug)).toContain("browser");
    expect(filterFlatStoreApps(items, "general", "").map((i) => i.slug)).not.toContain("canvas");
    expect(filterFlatStoreApps(items, "general", "").map((i) => i.slug)).not.toContain("browser");
  });

  it("keeps Open on the Store card while a removed app still has a running instance, and offers Add to General in menu/sheet", () => {
    const base = makeResponse();
    const runningRemoved = makeResponse({
      active: [
        {
          app_id: "app-canvas-live",
          slug: "canvas",
          workspace_id: "ws-general",
          scope: { kind: "general" },
          core: true,
          title: "Canvas",
          description: "Visual board",
          icon: "layout",
          saved: true,
          source: { kind: "core", slug: "canvas", entry: "index.html" },
          serve_url: "http://127.0.0.1:45000/index.html", frame_url: "http://127.0.0.1:45000/index.html",
          controller_tab_id: null,
          revision: 1,
          created_at: 1000,
        },
      ],
      saved: base.saved.map((app) => (app.slug === "canvas" ? { ...app, installed_scopes: [] } : app)),
    });
    const items = buildStoreAppItems(runningRemoved, MUX);
    const canvas = items.find((i) => i.slug === "canvas")!;
    expect(canAddStoreAppToGeneral(canvas)).toBe(true);
    expect(shouldShowAddToGeneralCardAction(canvas)).toBe(false);
  });
});
