import { useContext, useMemo, useSyncExternalStore } from "react";
import type { Tab, Team, Workspace } from "../../lib/types";
import { normalizeAppPeerId } from "../../lib/workspaceAppsClient";
import {
  MultiplexerActionsContext,
  MuxStateStoreContext,
  usePairedWorkspaceInventory,
  type MultiplexerActionsContextType,
} from "../../store/multiplexer/context";
import type { MuxContextSnapshot } from "./storeModel";

const EMPTY_SNAPSHOT: MuxContextSnapshot = {
  workspaces: [],
  teams: [],
  tabs: {},
  activeWorkspaceId: null,
};

const NOOP_SUBSCRIBE = () => () => {};

export function useOptionalMuxSnapshot(): MuxContextSnapshot {
  const store = useContext(MuxStateStoreContext);
  const state = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    () => (store ? store.getState() : null),
    () => null,
  );
  if (!state) return EMPTY_SNAPSHOT;
  return {
    workspaces: state.workspaces,
    teams: state.teams,
    tabs: state.tabs,
    activeWorkspaceId: state.active_workspace_id ?? null,
  };
}

export function useStoreMuxSnapshot(peerId?: string | null): MuxContextSnapshot {
  const local = useOptionalMuxSnapshot();
  const paired = usePairedWorkspaceInventory();
  const explicitPeerId = normalizeAppPeerId(peerId);

  return useMemo(() => {
    if (!explicitPeerId) return local;
    const workspaces: Workspace[] = [];
    const seenWorkspaces = new Set<string>();
    const teams: Team[] = [];
    const seenTeams = new Set<string>();
    const tabs: Record<string, Tab> = {};

    const browsed =
      paired.peerWorkspaces?.filter((entry) => entry.peerId === explicitPeerId)
      ?? (paired.browse?.target.id === explicitPeerId ? paired.browse.workspaces : []);

    for (const entry of browsed) {
      if (!seenWorkspaces.has(entry.workspace.id)) {
        seenWorkspaces.add(entry.workspace.id);
        workspaces.push(entry.workspace);
      }
      for (const team of entry.teams) {
        if (!seenTeams.has(team.id)) {
          seenTeams.add(team.id);
          teams.push(team);
        }
      }
      for (const session of entry.tabs) {
        tabs[session.tab.id] = session.tab;
        tabs[session.viewerId] = session.tab;
      }
    }

    const general = paired.generals.find((entry) => entry.peerId === explicitPeerId);
    if (general) {
      let generalWorkspaceId: string | null = null;
      for (const session of general.sessions) {
        tabs[session.tab.id] = session.tab;
        tabs[session.viewerId] = session.tab;
        if (!generalWorkspaceId && session.tab.workspace_id) {
          generalWorkspaceId = session.tab.workspace_id;
        }
      }
      if (generalWorkspaceId && !seenWorkspaces.has(generalWorkspaceId)) {
        seenWorkspaces.add(generalWorkspaceId);
        workspaces.unshift({
          id: generalWorkspaceId,
          name: "General",
          tabs: general.sessions.map((session) => session.tab.id),
          active_tab_id: general.sessions[0]?.tab.id ?? null,
          cwd: null,
          protected: true,
        });
      }
    }

    return {
      workspaces,
      teams,
      tabs,
      activeWorkspaceId: workspaces.find((ws) => !ws.protected)?.id ?? workspaces[0]?.id ?? null,
    };
  }, [explicitPeerId, local, paired.browse, paired.generals, paired.peerWorkspaces]);
}

export function useOptionalMuxActions(): MultiplexerActionsContextType | null {
  return useContext(MultiplexerActionsContext);
}
