import { useCallback, useContext } from "react";
import { useSyncExternalStoreWithSelector } from "use-sync-external-store/shim/with-selector";
import type { Tab, TabAgentState } from "../../lib/types";
import { MuxStateStoreContext } from "../../store/multiplexer/context";
import type { ExtendedState } from "../../store/multiplexer/tree";

const detached = () => () => {};
const noState = () => null;

function sameAgentState(a: TabAgentState | null | undefined, b: TabAgentState | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const keysA = Object.keys(a) as (keyof TabAgentState)[];
  const keysB = Object.keys(b) as (keyof TabAgentState)[];
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i];
    if (!(key in b) || a[key] !== b[key]) return false;
  }
  return true;
}

/** The row's tab with its live agent state, which the sidebar leaves to each row while the tab keeps working. */
export function useLiveRowTab(tab: Tab): Tab {
  const store = useContext(MuxStateStoreContext);
  const subscribe = useCallback(
    (listener: () => void) => (store ? (store.subscribeTab ? store.subscribeTab(tab.id, listener) : store.subscribe(listener)) : detached()),
    [store, tab.id],
  );
  const select = useCallback(
    (state: ExtendedState | null) => state ? state.tabs[tab.id]?.agent_state : tab.agent_state,
    [tab],
  );
  const live = useSyncExternalStoreWithSelector(
    subscribe,
    store?.getState ?? noState,
    store?.getState ?? noState,
    select,
    sameAgentState,
  );
  return live === undefined || sameAgentState(live, tab.agent_state) ? tab : { ...tab, agent_state: live };
}
