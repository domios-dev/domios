import { useEffect, useMemo, useRef } from "react";
import type { Tab, Workspace } from "../../lib/types";
import { displayTitleForTab } from "../../store/multiplexer/tree";
import {
  useWorkspaceApps,
  useWorkspaceAppsSelection,
  workspaceAppsSelectionStore,
} from "../../lib/workspaceApps";
import { Loader } from "../shared/Loader";
import { WorkspaceAppsPanel } from "./WorkspaceAppsPanel";
import { WorkspaceAppView, type WorkspaceAppAgentTab } from "./WorkspaceAppView";

interface WorkspaceAppsHostProps {
  mainView: string;
  navigationReady: boolean;
  workspaces: readonly Workspace[];
  tabs: Readonly<Record<string, Tab>>;
  onActivateWorkspace: (workspaceId: string) => void;
  onClearOverlays: () => void;
}

export function WorkspaceAppsHost({
  mainView,
  navigationReady,
  workspaces,
  tabs,
  onActivateWorkspace,
  onClearOverlays,
}: WorkspaceAppsHostProps) {
  const selection = useWorkspaceAppsSelection();
  const targetWorkspaceId = selection.appsPanelWorkspaceId ?? selection.activeAppWorkspaceId;
  const { active, loading, loaded } = useWorkspaceApps(
    selection.activeAppWorkspaceId,
    selection.activeAppId !== null,
  );
  const lastSelectionKeyRef = useRef<string | null>(null);

  useEffect(() => {
    const key = selection.activeAppId
      ? `app:${selection.activeAppWorkspaceId}:${selection.activeAppId}`
      : selection.appsPanelWorkspaceId
        ? `panel:${selection.appsPanelWorkspaceId}`
        : null;
    if (key && key !== lastSelectionKeyRef.current && targetWorkspaceId) {
      onActivateWorkspace(targetWorkspaceId);
      onClearOverlays();
    }
    lastSelectionKeyRef.current = key;
  }, [
    selection.activeAppId,
    selection.activeAppWorkspaceId,
    selection.appsPanelWorkspaceId,
    targetWorkspaceId,
    onActivateWorkspace,
    onClearOverlays,
  ]);

  useEffect(() => {
    if (mainView !== "workspace" && targetWorkspaceId) {
      workspaceAppsSelectionStore.close();
    }
  }, [mainView, targetWorkspaceId]);

  useEffect(() => {
    if (!navigationReady || !targetWorkspaceId) return;
    if (!workspaces.some((workspace) => workspace.id === targetWorkspaceId)) {
      workspaceAppsSelectionStore.close();
    }
  }, [navigationReady, targetWorkspaceId, workspaces]);

  const workspace = useMemo(
    () => (targetWorkspaceId ? workspaces.find((item) => item.id === targetWorkspaceId) ?? null : null),
    [workspaces, targetWorkspaceId],
  );

  const tabTitles = useMemo(() => {
    const result: Record<string, string | undefined> = {};
    for (const [id, tab] of Object.entries(tabs)) {
      result[id] = displayTitleForTab(tab);
    }
    return result;
  }, [tabs]);

  const agentTabs = useMemo<WorkspaceAppAgentTab[]>(() => {
    if (!workspace) return [];
    const list: WorkspaceAppAgentTab[] = [];
    for (const tabId of workspace.tabs) {
      const tab = tabs[tabId];
      if (!tab) continue;
      if (tab.agent_type || tab.backing?.kind === "chat_backend") {
        list.push({ id: tab.id, title: displayTitleForTab(tab) });
      }
    }
    return list;
  }, [workspace, tabs]);

  const activeApp = selection.activeAppId
    ? active.find((item) => item.app_id === selection.activeAppId) ?? null
    : null;

  useEffect(() => {
    if (selection.activeAppId && loaded && !loading && !activeApp) {
      workspaceAppsSelectionStore.closeApp(selection.activeAppId);
    }
  }, [selection.activeAppId, loaded, loading, activeApp]);

  if (!navigationReady || mainView !== "workspace") return null;

  if (selection.appsPanelWorkspaceId) {
    return (
      <div className="absolute inset-0" style={{ zIndex: 26 }}>
        <WorkspaceAppsPanel
          workspaceId={selection.appsPanelWorkspaceId}
          workspaceName={workspace?.name}
          tabTitles={tabTitles}
          onClose={() => workspaceAppsSelectionStore.close()}
        />
      </div>
    );
  }

  if (selection.activeAppId && selection.activeAppWorkspaceId) {
    return (
      <div className="absolute inset-0" style={{ zIndex: 26 }}>
        {activeApp ? (
          <WorkspaceAppView
            app={activeApp}
            agentTabs={agentTabs}
            onClose={() => workspaceAppsSelectionStore.close()}
          />
        ) : (
          <Loader variant="region" label="Loading app" />
        )}
      </div>
    );
  }

  return null;
}
