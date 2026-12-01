import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __resetWorkspaceAppsStoreForTest,
  __seedAllAppsForTest,
  __setWorkspaceAppsClientForTest,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
  type SavedWorkspaceApp,
} from "../../lib/workspaceApps";
import { MuxStateStoreContext } from "../../store/multiplexer/context";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import type { ExtendedState } from "../../store/multiplexer/tree";
import { FIXTURE_PLAN } from "./cards/fixtures.testdata";
import { PlanViewShell } from "./PlanViewShell";
import {
  DEFAULT_PLAN_VIEW_MODE,
  PARKED_PLAN_VIEW_MODES,
  PLAN_VIEW_MODES,
  planViewModeLabel,
  resolvePlanViewMode,
} from "./planViewMode";

const props = {
  mode: "workspace" as const,
  plans: [FIXTURE_PLAN, { ...FIXTURE_PLAN, id: "plan-second", title: "Second plan" }],
  tabs: {},
  workspaceId: "ws-test",
  workspaces: [{ id: "ws-test", name: "Test", tabs: ["orch-1"], active_tab_id: null, cwd: null }],
};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function render(ui: ReactElement) {
  const host = document.createElement("div");
  document.body.append(host);
  const root: Root = createRoot(host);
  const state: ExtendedState = {
    workspaces: [], tabs: {}, teams: [], active_workspace_id: null, focused_tab_id: null,
    notifications: [], tabStatuses: {}, toasts: [], activeTabIds: {}, generation: 0, pendingCloses: [],
  };
  const store = createMuxStateStore(() => state);
  await act(async () => root.render(<MuxStateStoreContext.Provider value={store}>{ui}</MuxStateStoreContext.Provider>));
  return { host, unmount: async () => { await act(async () => root.unmount()); host.remove(); } };
}

function labels(host: HTMLElement) {
  return Array.from(host.querySelectorAll('[data-testid="plan-view-mode-switch"] [role="tab"]')).map((tab) =>
    tab.textContent?.trim(),
  );
}

async function clickMode(host: HTMLElement, label: string) {
  const tab = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-testid="plan-view-mode-switch"] [role="tab"]')).find(
    (candidate) => candidate.textContent?.trim() === label,
  );
  expect(tab).toBeDefined();
  await act(async () => tab?.click());
}

function isSurfaceHidden(host: HTMLElement, testId: string) {
  return host.querySelector(`[data-testid="${testId}"]`)?.parentElement?.hasAttribute("hidden");
}

afterEach(() => {
  __resetWorkspaceAppsStoreForTest();
  localStorage.removeItem("codeterm.planViewMode");
});

describe("team plan view shell", () => {
  it("exposes Board, Apps, Jobs, Spec, Plan, Tasks with Board selected by default", async () => {
    localStorage.removeItem("codeterm.planViewMode");
    const { host, unmount } = await render(<PlanViewShell {...props} />);

    expect(labels(host)).toEqual(["Board", "Apps", "Jobs", "Spec", "Plan", "Tasks"]);
    expect(host.querySelector('[data-testid="plan-view-shell"]')?.getAttribute("data-plan-view-mode")).toBe("board");
    expect(isSurfaceHidden(host, "mission-control-plan-surface")).toBe(false);
    expect(isSurfaceHidden(host, "plan-board-view")).toBe(true);
    expect(host.querySelector('[data-testid="plan-companion-bubble"]')).toBeNull();
    expect(host.querySelector('[data-testid="tab-session-chat"]')).toBeNull();
    await unmount();
  });

  it("renders three separate Segmented controls with one shared active selection across groups", async () => {
    localStorage.removeItem("codeterm.planViewMode");
    __seedAllAppsForTest({ active: [], saved: [] });
    const { host, unmount } = await render(<PlanViewShell {...props} teamId="team-1" />);

    const switcher = host.querySelector('[data-testid="plan-view-mode-switch"]') as HTMLElement;
    const segmentedControls = Array.from(switcher.querySelectorAll(".ct-liquid-segmented"));
    expect(segmentedControls).toHaveLength(3);
    expect(segmentedControls.map((el) => (el as HTMLElement).style.height)).toEqual(["28px", "28px", "28px"]);

    const groups = Array.from(switcher.querySelectorAll("[data-group]")).map((group) => [
      group.getAttribute("data-group"),
      Array.from(group.querySelectorAll('[role="tab"]')).map((tab) => tab.textContent),
    ]);
    expect(groups).toEqual([
      ["board", ["Board"]],
      ["resources", ["Apps", "Jobs"]],
      ["plan", ["Spec", "Plan", "Tasks"]],
    ]);

    const selectedLabels = () =>
      Array.from(switcher.querySelectorAll('[role="tab"][aria-selected="true"]')).map((el) => el.textContent);

    expect(selectedLabels()).toEqual(["Board"]);
    expect(switcher.querySelectorAll(".ct-liquid-segmented__thumb")).toHaveLength(1);

    await clickMode(host, "Apps");
    expect(selectedLabels()).toEqual(["Apps"]);
    expect(switcher.querySelectorAll(".ct-liquid-segmented__thumb")).toHaveLength(1);
    expect(host.querySelector('[data-testid="team-apps-view"]')).not.toBeNull();

    await clickMode(host, "Jobs");
    expect(selectedLabels()).toEqual(["Jobs"]);
    expect(switcher.querySelectorAll(".ct-liquid-segmented__thumb")).toHaveLength(1);
    expect(host.querySelector('section[aria-label="Jobs"]')).not.toBeNull();

    await clickMode(host, "Plan");
    expect(selectedLabels()).toEqual(["Plan"]);
    expect(switcher.querySelectorAll(".ct-liquid-segmented__thumb")).toHaveLength(1);

    await unmount();
  });

  it("renders Team Apps cards with Bundled/Saved meta, running dot+word only when active, and no redundant team owner name", async () => {
    localStorage.removeItem("codeterm.planViewMode");
    const launchedInstance: ActiveAppInstance = {
      app_id: "app-launched-2",
      slug: "sprite-editor",
      workspace_id: "ws-test",
      title: "Sprite Editor",
      description: "Pixel sprite editor",
      icon: "palette",
      saved: true,
      source: { kind: "dir", path: "/tmp/sprite-editor" },
      serve_url: "http://127.0.0.1:45123/index.html",
      controller_tab_id: null,
      scope: { kind: "team", team_id: "team-game" },
      bundled_by_team: "team-game",
      revision: 1,
      created_at: 2000,
    };
    const launchSpy = vi.fn(async () => launchedInstance);
    const closeSpy = vi.fn(async () => {});
    const runningTeamApp: ActiveAppInstance = {
      app_id: "app-live-1",
      slug: "level-viewer",
      workspace_id: "ws-test",
      title: "Level Viewer",
      description: "Inspect and playtest levels directly inside the team.",
      icon: "gamepad",
      saved: true,
      source: { kind: "dir", path: "/tmp/level-viewer" },
      serve_url: "http://127.0.0.1:45123/index.html",
      controller_tab_id: null,
      scope: { kind: "team", team_id: "team-game" },
      bundled_by_team: "team-game",
      revision: 1,
      created_at: 1000,
    };
    const bundledSaved: SavedWorkspaceApp = {
      id: "saved-1",
      slug: "level-viewer",
      workspace_id: "ws-test",
      title: "Level Viewer",
      description: "Inspect and playtest levels directly inside the team.",
      icon: "gamepad",
      source: { kind: "dir", path: "/tmp/level-viewer" },
      protocol_version: 1,
      scope: { kind: "team", team_id: "team-game" },
      bundled_by_team: "team-game",
      installed_scopes: [{ kind: "team", team_id: "team-game" }],
      created_at: 1000,
      updated_at: 1000,
    };
    const savedTeamApp: SavedWorkspaceApp = {
      id: "saved-2",
      slug: "sprite-editor",
      workspace_id: "ws-test",
      title: "Sprite Editor",
      description: "Pixel sprite editor",
      icon: "palette",
      source: { kind: "dir", path: "/tmp/sprite-editor" },
      protocol_version: 1,
      scope: { kind: "team", team_id: "team-game" },
      bundled_by_team: null,
      installed_scopes: [{ kind: "team", team_id: "team-game" }],
      created_at: 1000,
      updated_at: 1000,
    };
    const generalApp: SavedWorkspaceApp = {
      id: "saved-gen",
      slug: "general-notes",
      workspace_id: "ws-gen",
      title: "General Notes",
      description: "Should not appear in team apps",
      icon: "folder",
      source: { kind: "dir", path: "/tmp/notes" },
      protocol_version: 1,
      scope: { kind: "general" },
      installed_scopes: [{ kind: "general" }],
      created_at: 1000,
      updated_at: 1000,
    };
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({
        active: launchSpy.mock.calls.length > 0 ? [launchedInstance] : [],
        saved: [bundledSaved, savedTeamApp, generalApp],
      })),
      launch: launchSpy,
      close: closeSpy,
    });
    __seedAllAppsForTest({
      active: [runningTeamApp],
      saved: [bundledSaved, savedTeamApp, generalApp],
    });

    const team = { id: "team-game", name: "Game Studio Alpha", lifecycle: "active" as const, created_at: 0, workspace_id: "ws-test" };
    const { host, unmount } = await render(<PlanViewShell {...props} teamId="team-game" teams={[team]} />);

    await clickMode(host, "Apps");
    const cards = Array.from(host.querySelectorAll<HTMLElement>('[data-testid="team-app-card"]'));
    expect(cards).toHaveLength(2);
    expect(host.textContent).not.toContain("General Notes");
    expect(host.textContent).not.toContain("Game Studio Alpha");

    expect(cards[0].textContent).toContain("Level Viewer");
    expect(cards[0].querySelector('[data-testid="team-app-running"]')?.textContent).toBe("running");
    expect(cards[0].querySelector('[data-testid="team-app-meta"]')?.textContent).toBe("Bundled with team");
    const stopBtn = cards[0].querySelector<HTMLButtonElement>('[data-testid="team-app-stop"]');
    expect(stopBtn?.getAttribute("aria-label")).toBe("Stop Level Viewer");
    const liveButtons = Array.from(cards[0].querySelectorAll("button")).map((b) =>
      b.textContent?.trim() || b.getAttribute("aria-label"),
    );
    expect(liveButtons).toEqual(["Stop Level Viewer", "Open"]);
    await act(async () => {
      cards[0].click();
    });
    expect(host.querySelector('[data-testid="team-app-new-instance"]')?.textContent?.trim()).toBe("New instance");
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="store-sheet-close"]')?.click();
    });

    expect(cards[1].textContent).toContain("Sprite Editor");
    expect(cards[1].querySelector('[data-testid="team-app-running"]')).toBeNull();
    expect(cards[1].querySelector('[data-testid="team-app-meta"]')?.textContent).toBe("Saved by team");
    const stoppedButtons = Array.from(cards[1].querySelectorAll("button")).map((b) => b.textContent?.trim());
    expect(stoppedButtons).toEqual(["Launch"]);

    await act(async () => {
      cards[0].querySelector<HTMLButtonElement>('[data-testid="team-app-open"]')?.click();
    });
    expect(workspaceAppsSelectionStore.get().activeAppId).toBe("app-live-1");

    await act(async () => {
      stopBtn?.click();
    });
    expect(closeSpy).toHaveBeenCalledWith("app-live-1");
    expect(cards[0].querySelector('[data-testid="team-app-stopped"]')?.textContent).toBe("stopped");
    expect(cards[0].getAttribute("data-running")).toBe("false");

    await act(async () => {
      cards[1].querySelector<HTMLButtonElement>("button")?.click();
    });
    expect(launchSpy).toHaveBeenCalledWith("sprite-editor", { kind: "team", team_id: "team-game" }, "ws-test");
    expect(workspaceAppsSelectionStore.get().activeAppId).toBe("app-launched-2");

    await unmount();
  });

  it("keeps every plan view selectable and opens the stored one while the team has no active plan", async () => {
    localStorage.setItem("codeterm.planViewMode", "spec");
    const archived = { ...FIXTURE_PLAN, id: "plan-old", team_id: "team-1", status: "archived" as const };
    const { host, unmount } = await render(<PlanViewShell {...props} plans={[archived]} teamId="team-1" />);

    expect(host.querySelector('[data-testid="plan-view-shell"]')?.getAttribute("data-plan-view-mode")).toBe("spec");
    const tabs = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs.map((tab) => [tab.textContent, tab.disabled])).toEqual([
      ["Board", false],
      ["Apps", false],
      ["Jobs", false],
      ["Spec", false],
      ["Plan", false],
      ["Tasks", false],
    ]);
    await clickMode(host, "Tasks");
    expect(host.querySelector('[data-testid="plan-view-shell"]')?.getAttribute("data-plan-view-mode")).toBe("tasks");
    await unmount();
    localStorage.removeItem("codeterm.planViewMode");
  });

  it("keeps the plan views selectable for a plan whose team id differs from the shell team", async () => {
    const otherTeam = { ...FIXTURE_PLAN, id: "plan-other", team_id: "team-2" };
    const { host, unmount } = await render(<PlanViewShell {...props} plans={[otherTeam]} teamId="team-1" />);

    await clickMode(host, "Plan");
    expect(host.querySelector('[data-testid="plan-view-shell"]')?.getAttribute("data-plan-view-mode")).toBe("plan");
    await unmount();
    localStorage.removeItem("codeterm.planViewMode");
  });

  it("parks Canvas and List and resolves persisted parked values to Board", () => {
    expect(PARKED_PLAN_VIEW_MODES).toEqual(["list", "canvas"]);
    expect(resolvePlanViewMode("list")).toBe(DEFAULT_PLAN_VIEW_MODE);
    expect(resolvePlanViewMode("canvas")).toBe(DEFAULT_PLAN_VIEW_MODE);
    expect(PLAN_VIEW_MODES.map(planViewModeLabel)).toEqual(["Board", "Apps", "Jobs", "Spec", "Plan", "Tasks"]);
  });

  it("switches document and kanban surfaces and marks the open plan", async () => {
    localStorage.removeItem("codeterm.planViewMode");
    const { host, unmount } = await render(<PlanViewShell {...props} />);

    await clickMode(host, "Spec");
    expect(host.querySelector('[data-testid="plan-view-shell"]')?.getAttribute("data-plan-view-mode")).toBe("spec");
    expect(isSurfaceHidden(host, "plan-spec-surface")).toBe(false);
    await clickMode(host, "Plan");
    expect(isSurfaceHidden(host, "plan-plan-surface")).toBe(false);
    await clickMode(host, "Tasks");
    expect(isSurfaceHidden(host, "plan-board-view")).toBe(false);
    await clickMode(host, "Board");

    const options = host.querySelectorAll<HTMLButtonElement>(
      '[data-testid="mission-control-plan-surface"] [data-testid="plan-switcher-option"]',
    );
    expect(options).toHaveLength(2);
    expect(options[0]?.getAttribute("data-active")).toBe("true");
    await act(async () => options[1]?.click());
    expect(options[0]?.getAttribute("data-active")).toBe("false");
    expect(options[1]?.getAttribute("data-active")).toBe("true");
    await unmount();
  });

  it("puts a team board's actions in the mode row instead of a band of their own", async () => {
    localStorage.removeItem("codeterm.planViewMode");
    const teamPlan = { ...FIXTURE_PLAN, id: "plan-team", team_id: "team-1" };
    const { host, unmount } = await render(<PlanViewShell {...props} plans={[teamPlan]} teamId="team-1" />);

    const slot = host.querySelector('[data-testid="plan-view-header-actions"]') as HTMLElement;
    expect(slot.closest("header")).not.toBeNull();
    expect(host.querySelector('[data-testid="mission-control-surface-header"]')).toBeNull();
    expect(slot.querySelector('[data-testid="mission-control-board-menu-trigger"]')?.tagName).toBe("BUTTON");

    await clickMode(host, "Spec");
    expect(slot.querySelector('[data-testid="mission-control-board-menu-trigger"]')).toBeNull();
    await unmount();
  });

  it("keeps the plan switcher band, with its actions, when the board chooses among plans", async () => {
    localStorage.removeItem("codeterm.planViewMode");
    const { host, unmount } = await render(<PlanViewShell {...props} />);

    const header = host.querySelector('[data-testid="mission-control-surface-header"]') as HTMLElement;
    expect(header.querySelector('[data-testid="plan-switcher-option"]')).not.toBeNull();
    expect(header.querySelector('[data-testid="mission-control-board-menu-trigger"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="plan-view-header-actions"]')?.children).toHaveLength(0);
    await unmount();
  });
});
