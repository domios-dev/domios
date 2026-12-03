import { webJson } from "../../lib/webApi";
import {
  SURFACE_APP_ID_PREFIX,
  surfaceTabIdOfApp,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
} from "../../lib/workspaceApps";
import {
  decideSurfaceAppClickFromSnapshot,
  surfaceAppTargetOf,
} from "../../lib/surfaceAppOpenDecision";
import type { MuxContextSnapshot, StoreActiveApp, StoreSavedApp } from "./storeModel";

export async function openBundledPluginApp({
  bundledSaved,
  bundledActive,
  allActiveApps,
  mux,
  selectTabByTab,
  setActiveWorkspace,
  refreshApps,
}: {
  bundledSaved: StoreSavedApp | undefined;
  bundledActive: StoreActiveApp | undefined;
  allActiveApps: readonly StoreActiveApp[];
  mux: MuxContextSnapshot;
  selectTabByTab?: (workspaceId: string, tabId: string) => Promise<void>;
  setActiveWorkspace?: (workspaceId: string) => void;
  refreshApps?: () => Promise<void>;
}): Promise<void> {
  const generalWsId = mux.workspaces.find((ws) => ws.protected)?.id ?? "";
  const surfaceTarget = surfaceAppTargetOf(bundledSaved ?? bundledActive);
  const targetWsId = surfaceTarget ? (mux.activeWorkspaceId || generalWsId) : generalWsId;
  if (surfaceTarget) {
    const decision = decideSurfaceAppClickFromSnapshot({
      target: surfaceTarget,
      workspaceId: targetWsId,
      tabs: mux.tabs,
      workspaces: mux.workspaces,
      activeApps: allActiveApps,
    });
    if (decision.action === "focus") {
      const focusWsId = decision.workspaceId || targetWsId;
      void selectTabByTab?.(focusWsId, decision.tabId);
      workspaceAppsSelectionStore.openApp(focusWsId, `${SURFACE_APP_ID_PREFIX}${decision.tabId}`);
      return;
    }
  } else if (bundledActive) {
    const wsId = bundledActive.workspace_id || generalWsId;
    if (wsId) setActiveWorkspace?.(wsId);
    workspaceAppsSelectionStore.openApp(wsId, bundledActive.app_id);
    return;
  }
  if (!bundledSaved?.slug) return;
  const launched = await webJson<ActiveAppInstance>("POST", "/api/apps/launch", {
    slug: bundledSaved.slug,
    scope: { kind: "general" },
    ...(surfaceTarget && targetWsId ? { workspace_id: targetWsId } : {}),
  });
  const wsId = launched.workspace_id || targetWsId;
  const launchedTabId = surfaceTabIdOfApp(launched);
  if (launchedTabId) void selectTabByTab?.(wsId, launchedTabId);
  else if (wsId) setActiveWorkspace?.(wsId);
  workspaceAppsSelectionStore.openApp(wsId, launched.app_id);
  await refreshApps?.();
}
