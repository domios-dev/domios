import { useCallback, useMemo } from "react";
import type { Tab, Workspace } from "../../lib/types";
import { usePairedWorkspaceInventory } from "../../store/multiplexer/context";
import { displayTitleForTab } from "../../store/multiplexer/tree";
import type { WorkspaceAppAgentTab } from "./WorkspaceAppView";
import { findLocalGeneralAgentTab, toWorkspaceAppAgentTab } from "./workspaceAppAskModel";

const EMPTY_AGENT_TABS: readonly WorkspaceAppAgentTab[] = [];

export interface WorkspaceAppHostMetadata {
  workspaceName: string | undefined;
  agentTabs: readonly WorkspaceAppAgentTab[];
  generalTab: WorkspaceAppAgentTab | null;
}

export function useWorkspaceAppHostMetadata(
  workspaces: readonly Workspace[],
  tabs: Readonly<Record<string, Tab>>,
) {
  const { peerWorkspaces } = usePairedWorkspaceInventory();

  const workspaceMap = useMemo(() => {
    const map = new Map<string, Workspace>();
    for (const ws of workspaces) map.set(ws.id, ws);
    return map;
  }, [workspaces]);

  const remoteWorkspaceMeta = useMemo(() => {
    const names = new Map<string, string>();
    const agentTabs = new Map<string, WorkspaceAppAgentTab[]>();
    for (const entry of peerWorkspaces ?? []) {
      const key = `${entry.peerId}:${entry.workspace.id}`;
      names.set(key, entry.workspace.name);
      const list: WorkspaceAppAgentTab[] = [];
      for (const session of entry.tabs) {
        if (session.peerId) continue;
        if (session.tab.agent_type || session.tab.backing?.kind === "chat_backend") {
          list.push(toWorkspaceAppAgentTab(session.tab, displayTitleForTab(session.tab)));
        }
      }
      agentTabs.set(key, list);
    }
    return { names, agentTabs };
  }, [peerWorkspaces]);

  const agentTabsByWorkspace = useMemo(() => {
    const map = new Map<string, WorkspaceAppAgentTab[]>();
    for (const ws of workspaces) {
      const list: WorkspaceAppAgentTab[] = [];
      for (const tabId of ws.tabs) {
        const tab = tabs[tabId];
        if (!tab) continue;
        if (tab.agent_type || tab.backing?.kind === "chat_backend") {
          list.push(toWorkspaceAppAgentTab(tab, displayTitleForTab(tab)));
        }
      }
      map.set(ws.id, list);
    }
    return map;
  }, [workspaces, tabs]);

  const localGeneralTab = useMemo(
    () => findLocalGeneralAgentTab(tabs, displayTitleForTab),
    [tabs],
  );

  return useCallback(
    (workspaceId: string, peerId: string | null): WorkspaceAppHostMetadata => {
      if (peerId) {
        const remoteKey = `${peerId}:${workspaceId}`;
        return {
          workspaceName: remoteWorkspaceMeta.names.get(remoteKey),
          agentTabs: remoteWorkspaceMeta.agentTabs.get(remoteKey) ?? EMPTY_AGENT_TABS,
          generalTab: null,
        };
      }
      return {
        workspaceName: workspaceMap.get(workspaceId)?.name,
        agentTabs: agentTabsByWorkspace.get(workspaceId) ?? EMPTY_AGENT_TABS,
        generalTab: localGeneralTab,
      };
    },
    [agentTabsByWorkspace, localGeneralTab, remoteWorkspaceMeta, workspaceMap],
  );
}
