import { decodeEntityKey, type EntityCardHost, type EntityCardState } from "@codeterm/chat-ui";
import type { PlanIndexEntry } from "../../components/Canvas/plansApi";
import { partitionTeamMembers, effectiveTeamId } from "../../components/Sidebar/workspaceTeamModel";
import { selectTeamStaffingManager } from "../teamActions";
import type { ActiveAppInstance, SavedWorkspaceApp, WorkspaceAppsSnapshot } from "../workspaceAppsTypes";
import type { MultiplexerState, TabStatus } from "../types";
import { resolveTabRef } from "./agentBlockState";
import { entityCardState, findApp, planFacts, teamPlan, type EntitySnapshot } from "./entityCardState";
import type { PlansSnapshot } from "./tasksBlockHost";
import type { ValueFeed } from "./valueFeed";

type MuxSnapshot = Pick<MultiplexerState, "tabs" | "workspaces" | "teams"> & { tabStatuses?: Record<string, TabStatus> };

export interface EntityCardNavigation {
  openTeam(target: { workspaceId: string; teamId: string; managerTabId: string | null; planId?: string; board: boolean }): void;
  openPlan(planId: string, board: boolean): void;
  openWorkspace(workspaceId: string): void;
  openApp(app: { active?: ActiveAppInstance; saved?: SavedWorkspaceApp }): void | Promise<void>;
  selectTab(workspaceId: string, tabId: string): void;
}

export interface EntityCardSources {
  mux: { getState(): MuxSnapshot; subscribe(listener: () => void): () => void };
  plans: ValueFeed<PlansSnapshot>;
  planIndex: ValueFeed<readonly PlanIndexEntry[]>;
  apps: { read(): WorkspaceAppsSnapshot; subscribe(listener: () => void): () => void };
  providerName(agentType: string): string | null;
  navigate: EntityCardNavigation;
}

/** Entity cards read the mux, plan and app stores live; Open uses the same navigation the sidebar rows use. */
export function createEntityCardHost(sources: EntityCardSources): EntityCardHost {
  const states = new Map<string, EntityCardState>();
  const listeners = new Set<() => void>();
  let cachedInputs: readonly unknown[] = [];
  const snapshot = (): EntitySnapshot => {
    const mux = sources.mux.getState();
    const plans = sources.plans.get();
    const apps = sources.apps.read();
    const inputs = [mux.tabs, mux.tabStatuses, mux.teams, mux.workspaces, plans, sources.planIndex.get(), apps];
    if (inputs.some((input, index) => input !== cachedInputs[index])) {
      cachedInputs = inputs;
      states.clear();
    }
    return {
      tabs: mux.tabs, statuses: mux.tabStatuses, teams: mux.teams ?? [], workspaces: mux.workspaces,
      plans: plans.plans, plansLoaded: plans.loaded, planIndex: sources.planIndex.get(),
      apps, providerName: sources.providerName,
    };
  };

  return {
    binding: {
      subscribe(listener) {
        listeners.add(listener);
        const stops = [sources.mux.subscribe(listener), sources.plans.subscribe(listener), sources.planIndex.subscribe(listener)];
        return () => {
          listeners.delete(listener);
          stops.forEach((stop) => stop());
        };
      },
      // Only app cards load and watch the app list.
      retain: (key) => (decodeEntityKey(key)?.kind === "app" ? sources.apps.subscribe(() => [...listeners].forEach((listener) => listener())) : () => {}),
      read(key) {
        const current = snapshot();
        let state = states.get(key);
        if (!state) {
          const ref = decodeEntityKey(key);
          state = ref ? entityCardState(ref, current) : { kind: "missing" };
          states.set(key, state);
        }
        return state;
      },
      refresh: () => {},
    },
    open(key, target) {
      const ref = decodeEntityKey(key);
      if (!ref) return;
      const current = snapshot();
      const board = target === "board";
      const openTeam = (teamId: string | null, planId: string | undefined): boolean => {
        const team = current.teams.find((candidate) => candidate.id === teamId);
        if (!team) return false;
        const members = Object.values(current.tabs).filter((tab) => effectiveTeamId(tab) === team.id).map((tab, index) => ({ tab, index }));
        const managerTabId = selectTeamStaffingManager(partitionTeamMembers(members).managers.map((member) => member.tab));
        sources.navigate.openTeam({ workspaceId: team.workspace_id, teamId: team.id, managerTabId, planId, board });
        return true;
      };
      switch (ref.kind) {
        case "team":
          openTeam(ref.id, teamPlan(ref.id, current)?.id);
          return;
        case "plan":
          // A plan's board lives in its Team's view; a teamless plan opens in full instead.
          if (!board || !openTeam(planFacts(ref.id, current)?.teamId ?? null, ref.id)) sources.navigate.openPlan(ref.id, board);
          return;
        case "workspace": return sources.navigate.openWorkspace(ref.id);
        case "app": {
          const found = findApp(ref.id, current.apps);
          return found ? sources.navigate.openApp(found) : undefined;
        }
      }
    },
    openMember(tabId) {
      const { tabs, workspaces } = sources.mux.getState();
      const tab = resolveTabRef(tabs, tabId);
      const workspaceId = tab && (workspaces.find((workspace) => workspace.tabs.includes(tab.id))?.id ?? tab.workspace_id);
      if (tab && workspaceId) sources.navigate.selectTab(workspaceId, tab.id);
    },
  };
}
