import "../../../../src/components/Sidebar/sidebarPanel.css";
import { SidebarGeneralSection } from "../../../../src/components/Sidebar/SidebarGeneralSection";
import type { SidebarWorkspaceDetailActions, SidebarWorkspaceDetailData } from "../../../../src/components/Sidebar/SidebarWorkspaceDetail";
import { SidebarDnd } from "../../../../src/components/Sidebar/sortable";
import type { Tab, Workspace } from "../../../../src/lib/types";
import { CLAUDE, ProductProviders, agentTab, shellTab } from "../fixtures";
import { defineSpecimen } from "../types";

const noop = () => undefined;

const domios = agentTab("general-main", { title: "Domios", role: "Manager", role_profile: "general_agent", protected: true, agent_type: CLAUDE.id, agent_session_model: "opus", workspace_id: "general", cwd: "/general" });
const telemetry = shellTab("general-telemetry", { title: "Telemetry", description: "PC Monitor telemetry server on 17490", workspace_id: "general", cwd: "/general" });
const browser: Tab = { id: "general-browser", title: "Domios's Browser", tab_type: "Terminal", pty_id: null, cwd: null, workspace_id: "general", parent_tab_id: domios.id,
  backing: { kind: "surface", plugin_id: "browser", surface_id: "page", instance_id: "general-browser" } };
const canvas: Tab = { id: "general-canvas", title: "Canvas", tab_type: "Terminal", pty_id: null, cwd: null, workspace_id: "general", parent_tab_id: domios.id,
  backing: { kind: "surface", plugin_id: "canvas", surface_id: "board", instance_id: "general-canvas" } };
const workspace: Workspace = { id: "general", name: "General", protected: true, cwd: "/general", tabs: [domios.id, browser.id, canvas.id, telemetry.id], active_tab_id: domios.id };
const tabs: Record<string, Tab> = { [domios.id]: domios, [browser.id]: browser, [canvas.id]: canvas, [telemetry.id]: telemetry };

const actions: SidebarWorkspaceDetailActions = {
  activateWorkspace: noop, activateTab: noop, closeTab: noop, renameTab: noop, renameWorkspace: noop,
  closeWorkspace: noop, newTerminal: noop, newSession: noop, newAgent: noop,
};

function GeneralSpecimen({ selected = false }: { selected?: boolean }) {
  const data: SidebarWorkspaceDetailData = {
    tabs, tabStatuses: {}, attention: {}, teams: [], planIndex: [], plans: [], providers: [CLAUDE], providersLoading: false,
    closingTabIds: new Set(), closingTeamIds: new Set(), activeTabIds: { general: domios.id },
    activeWorkspaceId: selected ? "general" : null, isWorkspaceMode: true, workspaceCanvasActive: false, touchMode: false, compact: false,
    sidebarActionText: "text-xs", orchestrators: [], newSessionDisabled: false,
  };
  return <ProductProviders tabs={Object.values(tabs)} workspaceId="general">
    <div className="gallery-sidebar" style={{ width: 300, padding: 6 }}>
      <SidebarDnd handlers={{ reorderTabs: noop, reorderDisplay: noop, reorderWorkspaces: noop }}>
        <SidebarGeneralSection workspace={workspace} data={data} actions={actions} workspaces={[workspace]} />
      </SidebarDnd>
    </div>
  </ProductProviders>;
}

export default defineSpecimen<{ selected?: boolean }>({
  id: "sidebar-general",
  title: "General agent",
  category: "Sidebar",
  where: "src/components/Sidebar/SidebarGeneralSection.tsx",
  notes: "The machine's one General agent on a team-card backing whose top corners are concentric with the panel, its role in blue under the name, and what the machine runs folded into one line beneath it.",
  Component: GeneralSpecimen,
  states: [
    { id: "rest", label: "At rest", props: {} },
    { id: "selected", label: "Selected", props: { selected: true } },
  ],
});
