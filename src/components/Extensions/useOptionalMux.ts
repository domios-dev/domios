import { useContext, useSyncExternalStore } from "react";
import {
  MultiplexerActionsContext,
  MuxStateStoreContext,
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

export function useOptionalMuxActions(): MultiplexerActionsContextType | null {
  return useContext(MultiplexerActionsContext);
}
