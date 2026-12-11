import { describe, expect, it, vi } from "vitest";
import {
  executeSidebarAppDrop,
  isSidebarAppDropTargetAllowed,
  resolveSidebarAppDrop,
  sidebarAppDropError,
  type SidebarAppDragSource,
  type SidebarAppDropDeps,
} from "./sidebarAppDropModel";
import type { ActiveAppInstance, AppScope } from "../../lib/workspaceApps";

const general: AppScope = { kind: "general" };
const team1: AppScope = { kind: "team", team_id: "team-1" };
const team2: AppScope = { kind: "team", team_id: "team-2" };
const agent1: AppScope = { kind: "tab", tab_id: "tab-a1" };
const agent2: AppScope = { kind: "tab", tab_id: "tab-a2" };

function makeRunningSource(overrides: Partial<Extract<SidebarAppDragSource, { kind: "running" }>> = {}): SidebarAppDragSource {
  return {
    kind: "running",
    appId: "app-1",
    slug: "office",
    title: "Agent Office 3D",
    scope: team1,
    workspaceId: "ws-1",
    peerId: null,
    bundledByTeam: null,
    installedInSourceScope: true,
    ...overrides,
  };
}

function makeStoppedSource(overrides: Partial<Extract<SidebarAppDragSource, { kind: "stopped" }>> = {}): SidebarAppDragSource {
  return {
    kind: "stopped",
    slug: "office",
    title: "Agent Office 3D",
    scope: team1,
    workspaceId: "ws-1",
    peerId: null,
    bundledByTeam: null,
    ...overrides,
  };
}

function makeActive(overrides: Partial<ActiveAppInstance> = {}): ActiveAppInstance {
  return {
    app_id: "app-1",
    slug: "office",
    workspace_id: "ws-1",
    title: "Agent Office 3D",
    saved: true,
    source: { kind: "dir", path: "/apps/office" },
    serve_url: "http://127.0.0.1:45000/index.html", frame_url: "http://127.0.0.1:45000/index.html",
    controller_tab_id: null,
    scope: team1,
    revision: 1,
    created_at: 1000,
    ...overrides,
  };
}

function makeDeps(overrides: Partial<SidebarAppDropDeps> = {}): SidebarAppDropDeps {
  return {
    install: vi.fn(async () => undefined),
    uninstall: vi.fn(async () => undefined),
    bind: vi.fn(async (appId, controllerTabId, scope) =>
      makeActive({ app_id: appId, controller_tab_id: controllerTabId, scope }),
    ),
    launch: vi.fn(async (slug, scope, wsId) =>
      makeActive({
        app_id: "app-launched",
        slug,
        workspace_id: wsId ?? "ws-1",
        controller_tab_id: scope.kind === "tab" ? scope.tab_id : null,
        scope,
      }),
    ),
    refresh: vi.fn(async () => undefined),
    peekActive: vi.fn(() => []),
    openApp: vi.fn(),
    markArrival: vi.fn(),
    notifyError: vi.fn(),
    ...overrides,
  };
}

describe("resolveSidebarAppDrop", () => {
  it("moves instance and installation for running home to other home, preserving bundled team rows", () => {
    expect(resolveSidebarAppDrop({ source: makeRunningSource(), targetScope: general })).toEqual({
      kind: "move-running-home",
      appId: "app-1",
      slug: "office",
      sourceScope: team1,
      targetScope: general,
      installTarget: true,
      uninstallSource: true,
    });

    expect(
      resolveSidebarAppDrop({
        source: makeRunningSource({ bundledByTeam: "team-1" }),
        targetScope: general,
      }),
    ).toEqual({
      kind: "move-running-home",
      appId: "app-1",
      slug: "office",
      sourceScope: team1,
      targetScope: general,
      installTarget: true,
      uninstallSource: false,
    });
  });

  it("lends running home app to an agent without uninstalling home, and rebinds running agent rows", () => {
    expect(resolveSidebarAppDrop({ source: makeRunningSource(), targetScope: agent1 })).toEqual({
      kind: "bind",
      appId: "app-1",
      targetScope: agent1,
    });

    const agentSource = makeRunningSource({ scope: agent1, installedInSourceScope: false });
    expect(resolveSidebarAppDrop({ source: agentSource, targetScope: team1 })).toEqual({
      kind: "bind",
      appId: "app-1",
      targetScope: team1,
    });
    expect(resolveSidebarAppDrop({ source: agentSource, targetScope: agent2 })).toEqual({
      kind: "bind",
      appId: "app-1",
      targetScope: agent2,
    });
  });

  it("moves installation only for stopped home to other home, and launches once for stopped to agent", () => {
    expect(resolveSidebarAppDrop({ source: makeStoppedSource(), targetScope: general })).toEqual({
      kind: "move-stopped-home",
      slug: "office",
      sourceScope: team1,
      targetScope: general,
      installTarget: true,
      uninstallSource: true,
    });

    expect(resolveSidebarAppDrop({ source: makeStoppedSource(), targetScope: team2 })).toEqual({
      kind: "move-stopped-home",
      slug: "office",
      sourceScope: team1,
      targetScope: team2,
      installTarget: true,
      uninstallSource: true,
    });

    expect(resolveSidebarAppDrop({ source: makeStoppedSource(), targetScope: agent1 })).toEqual({
      kind: "launch-for-agent",
      slug: "office",
      targetScope: agent1,
    });
  });

  it("refuses same-scope drops, cross-peer drops, and tab-only builtins on home scopes", () => {
    expect(resolveSidebarAppDrop({ source: makeRunningSource(), targetScope: team1 })).toEqual({ kind: "noop" });
    expect(resolveSidebarAppDrop({ source: makeStoppedSource(), targetScope: team1 })).toEqual({ kind: "noop" });
    expect(
      resolveSidebarAppDrop({
        source: makeRunningSource({ peerId: "peer-rog" }),
        targetScope: general,
        targetPeerId: null,
      }),
    ).toEqual({ kind: "noop" });
    expect(
      resolveSidebarAppDrop({
        source: makeRunningSource({ peerId: null }),
        targetScope: general,
        targetPeerId: "peer-rog",
      }),
    ).toEqual({ kind: "noop" });
    expect(
      isSidebarAppDropTargetAllowed({
        activeScope: agent1,
        activeSource: { kind: "builtin", id: "live-transcript" },
        targetScope: general,
      }),
    ).toBe(false);
    expect(
      isSidebarAppDropTargetAllowed({
        activeScope: agent1,
        activeSource: { kind: "builtin", id: "live-transcript" },
        targetScope: agent2,
      }),
    ).toBe(true);
  });

  it("focuses an already-running instance in the target scope instead of launching a second instance", () => {
    const existing = makeActive({ app_id: "app-live-agent", slug: "office", scope: agent1, controller_tab_id: "tab-a1" });
    expect(
      resolveSidebarAppDrop({
        source: makeStoppedSource(),
        targetScope: agent1,
        activeApps: [existing],
      }),
    ).toEqual({
      kind: "focus-existing",
      appId: "app-live-agent",
      workspaceId: "ws-1",
    });
  });
});

describe("executeSidebarAppDrop", () => {
  it("moves running Team to General by installing target, binding, then uninstalling Team", async () => {
    const order: string[] = [];
    const deps = makeDeps({
      install: vi.fn(async (_slug, scope) => { order.push(`install:${scope.kind}`); }),
      bind: vi.fn(async (appId, tabId, scope) => {
        order.push(`bind:${scope?.kind}`);
        return makeActive({ app_id: appId, controller_tab_id: tabId, scope });
      }),
      uninstall: vi.fn(async (_slug, scope) => { order.push(`uninstall:${scope.kind}`); }),
    });
    const onSuccess = vi.fn();

    const ok = await executeSidebarAppDrop(
      { source: makeRunningSource(), targetScope: general, targetWorkspaceId: "ws-gen", onSuccess },
      deps,
    );

    expect(ok).toBe(true);
    expect(order).toEqual(["install:general", "bind:general", "uninstall:team"]);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(deps.markArrival).toHaveBeenCalledWith("app-1");
    expect(deps.launch).not.toHaveBeenCalled();
  });

  it("rolls back target install and never uninstalls source when bind fails on Team to General", async () => {
    const deps = makeDeps({
      bind: vi.fn(async () => { throw new Error("bind failed"); }),
    });

    const ok = await executeSidebarAppDrop(
      { source: makeRunningSource(), targetScope: general, targetWorkspaceId: "ws-gen" },
      deps,
    );

    expect(ok).toBe(false);
    expect(deps.install).toHaveBeenCalledWith("office", general, null);
    expect(deps.uninstall).toHaveBeenCalledTimes(1);
    expect(deps.uninstall).toHaveBeenCalledWith("office", general, null);
    expect(deps.uninstall).not.toHaveBeenCalledWith("office", team1, null);
    expect(deps.notifyError).toHaveBeenCalledWith(
      "sidebar-app-drop:app-1",
      sidebarAppDropError(makeRunningSource(), general, false),
      "bind failed",
    );
  });

  it("reports rollback failure when target uninstall fails after bind error", async () => {
    const deps = makeDeps({
      bind: vi.fn(async () => { throw new Error("bind failed"); }),
      uninstall: vi.fn(async () => { throw new Error("rollback failed"); }),
    });

    const ok = await executeSidebarAppDrop(
      { source: makeRunningSource(), targetScope: general, targetWorkspaceId: "ws-gen" },
      deps,
    );

    expect(ok).toBe(false);
    expect(deps.notifyError).toHaveBeenCalledWith(
      "sidebar-app-drop:app-1",
      sidebarAppDropError(makeRunningSource(), general, true),
      "bind failed",
    );
  });

  it("moves stopped row between homes without launching", async () => {
    const deps = makeDeps();
    const ok = await executeSidebarAppDrop(
      { source: makeStoppedSource(), targetScope: general, targetWorkspaceId: "ws-gen" },
      deps,
    );

    expect(ok).toBe(true);
    expect(deps.install).toHaveBeenCalledWith("office", general, null);
    expect(deps.uninstall).toHaveBeenCalledWith("office", team1, null);
    expect(deps.launch).not.toHaveBeenCalled();
    expect(deps.bind).not.toHaveBeenCalled();
  });

  it("launches stopped row once for agent without uninstalling home installation", async () => {
    const deps = makeDeps();
    const ok = await executeSidebarAppDrop(
      { source: makeStoppedSource(), targetScope: agent1, targetWorkspaceId: "ws-1" },
      deps,
    );

    expect(ok).toBe(true);
    expect(deps.launch).toHaveBeenCalledTimes(1);
    expect(deps.launch).toHaveBeenCalledWith("office", agent1, "ws-1", null);
    expect(deps.install).not.toHaveBeenCalled();
    expect(deps.uninstall).not.toHaveBeenCalled();
    expect(deps.openApp).toHaveBeenCalledWith("ws-1", "app-launched", null);
  });

  it("focuses existing instance and launches nothing when target already runs slug or returns 409 conflict", async () => {
    const existing = makeActive({ app_id: "app-already", slug: "office", scope: agent1, controller_tab_id: "tab-a1" });
    const proactiveDeps = makeDeps({ peekActive: () => [existing] });

    const proactiveOk = await executeSidebarAppDrop(
      { source: makeStoppedSource(), targetScope: agent1, targetWorkspaceId: "ws-1" },
      proactiveDeps,
    );
    expect(proactiveOk).toBe(true);
    expect(proactiveDeps.launch).not.toHaveBeenCalled();
    expect(proactiveDeps.openApp).toHaveBeenCalledWith("ws-1", "app-already", null);

    const conflictErr = {
      status: 409,
      body: JSON.stringify({
        error: "app_already_running",
        app_id: "app-409",
        controller_tab_id: "tab-a1",
      }),
    };
    const conflictDeps = makeDeps({
      launch: vi.fn(async () => { throw conflictErr; }),
    });

    const conflictOk = await executeSidebarAppDrop(
      { source: makeStoppedSource(), targetScope: agent1, targetWorkspaceId: "ws-1" },
      conflictDeps,
    );
    expect(conflictOk).toBe(true);
    expect(conflictDeps.refresh).toHaveBeenCalledWith(null);
    expect(conflictDeps.openApp).toHaveBeenCalledWith("ws-1", "app-409", null);
    expect(conflictDeps.notifyError).not.toHaveBeenCalled();
    expect(conflictDeps.uninstall).not.toHaveBeenCalled();
  });
});
