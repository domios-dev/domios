import { useCallback, useLayoutEffect } from "react";
import { recordChatTurnState } from "./chatStateJournal";
import { useMuxSelector } from "../store/multiplexer/hooks";
import type { ExtendedState } from "../store/multiplexer/tree";
import { tabActivity } from "./tabActivity";
import type { TabActivity } from "./tabActivity";
import type { Tab } from "./types";

function sameActivity(a: TabActivity, b: TabActivity): boolean {
  return (Object.keys(a) as Array<keyof TabActivity>).every((key) => a[key] === b[key]);
}

export function useTabActivity(tabId: string | null | undefined, fallbackTab?: Tab | null) {
  const activity = useMuxSelector(useCallback((state: ExtendedState) => tabActivity(
    (tabId ? state.tabs[tabId] : null) ?? fallbackTab,
    tabId ? state.tabStatuses[tabId] : null,
  ), [tabId, fallbackTab]), sameActivity, { tabId });
  useLayoutEffect(() => {
    if (tabId) recordChatTurnState(tabId, activity.kind === "working");
  }, [tabId, activity.kind]);
  return activity;
}
