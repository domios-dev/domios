import { useEffect, useRef } from "react";
import { isSurfaceTab } from "../../lib/surfaceTab";
import type { Tab } from "../../lib/types";
import { reconcileSurfaceAppsWithTabs } from "../../lib/workspaceApps";
import type { ExtendedState } from "./tree";
import { sameStateSlice } from "./stateRevisions";

/** Collects local (non-remote) surface tab IDs in deterministic order. */
export function localSurfaceTabIds(tabs: Readonly<Record<string, Tab>>): string[] {
  const ids: string[] = [];
  for (const tab of Object.values(tabs)) {
    if (!tab.remote_peer_id && isSurfaceTab(tab)) ids.push(tab.id);
  }
  ids.sort();
  return ids;
}

/** Keeps the workspace-apps store synchronized when local surface tabs open or close. */
export function useSurfaceAppSync(tabs: Readonly<Record<string, Tab>>, reconciled: boolean, state?: ExtendedState): void {
  const lastSignatureRef = useRef<string | null>(null);
  const lastStateRef = useRef<ExtendedState | undefined>(undefined);

  useEffect(() => {
    if (!reconciled) {
      lastSignatureRef.current = null;
      lastStateRef.current = undefined;
      return;
    }
    if (state && lastSignatureRef.current !== null && sameStateSlice(lastStateRef.current, state, "surfaces")) {
      lastStateRef.current = state;
      return;
    }
    lastStateRef.current = state;
    const surfaceIds = localSurfaceTabIds(tabs);
    const signature = surfaceIds.join("\0");
    if (lastSignatureRef.current === signature) return;
    lastSignatureRef.current = signature;
    reconcileSurfaceAppsWithTabs(new Set(Object.keys(tabs)), new Set(surfaceIds));
  }, [tabs, reconciled, state]);
}
