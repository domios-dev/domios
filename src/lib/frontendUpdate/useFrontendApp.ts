import { useEffect, useRef, useState } from "react";
import { frontendRootRendered } from "./browser";
import { frontendSignals } from "./appState";
import { initialPageSelection, type PageSelectionSnapshot } from "../../store/multiplexer/pageSelection";
import { loadClientPageSelection, saveClientPageSelection } from "../clientPageSelection";

export interface FrontendSelection {
  generation: number;
  workspaceId: string | null;
  tabId: string | null;
  userNavigated?: boolean;
  hasWorkspace(id: string): boolean;
  hasTab(id: string): boolean;
  selectWorkspace(id: string, opts?: { background?: boolean }): void;
  selectTab(workspaceId: string, tabId: string, opts?: { background?: boolean }): void;
  pageSnapshot?: PageSelectionSnapshot;
}

export function useFrontendApp(selection: FrontendSelection): boolean {
  const [restored, setRestored] = useState(false);
  const latest = useRef(selection);
  latest.current = selection;
  const { generation, workspaceId, tabId, userNavigated = false } = selection;
  const pageScoped = !!selection.pageSnapshot;
  const savedSelection = useRef<{ workspaceId: string; tabId: string | null } | null>(null);
  useEffect(() => {
    const selection = latest.current;
    const persistCurrent = () => {
      if (!selection.workspaceId) return;
      if (savedSelection.current?.workspaceId !== selection.workspaceId || savedSelection.current?.tabId !== selection.tabId) {
        savedSelection.current = { workspaceId: selection.workspaceId, tabId: selection.tabId };
        saveClientPageSelection(savedSelection.current);
      }
    };
    // A selection made by the person after load always wins over restored state and is saved at once.
    if (selection.userNavigated && !restored) {
      persistCurrent();
      frontendSignals.editSelection(selection.workspaceId, selection.tabId);
    }
    if (selection.generation <= 0) return;
    if (selection.pageSnapshot && selection.generation < 1) return;
    if (!restored) {
      if (selection.userNavigated) {
        setRestored(true);
        return;
      }
      const checkpoint = frontendSignals.checkpointView();
      if (selection.pageSnapshot) {
        const saved = loadClientPageSelection();
        const route = initialPageSelection(selection.pageSnapshot, saved);
        savedSelection.current = route.active_workspace_id
          ? { workspaceId: route.active_workspace_id, tabId: route.focused_tab_id } : null;
        if (savedSelection.current) saveClientPageSelection(savedSelection.current);
        if (route.active_workspace_id) {
          selection.selectWorkspace(route.active_workspace_id, { background: true });
          const tabId = route.activeTabIds[route.active_workspace_id];
          if (tabId) selection.selectTab(route.active_workspace_id, tabId, { background: true });
        }
      } else if (checkpoint.activeWorkspaceId && selection.hasWorkspace(checkpoint.activeWorkspaceId)) {
        selection.selectWorkspace(checkpoint.activeWorkspaceId, { background: true });
        if (checkpoint.activeTabId && selection.hasTab(checkpoint.activeTabId)) selection.selectTab(checkpoint.activeWorkspaceId, checkpoint.activeTabId, { background: true });
      }
      setRestored(true);
      return;
    }
    // Every client remembers its own selection so a reload restores where this client was.
    persistCurrent();
    frontendSignals.editSelection(selection.workspaceId, selection.tabId);
    frontendRootRendered();
    frontendSignals.signal({ idle: true });
  }, [generation, workspaceId, tabId, userNavigated, pageScoped, restored]);
  return restored && selection.generation > 0;
}
