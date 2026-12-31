import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import { openNewSessionPicker } from "../../lib/newSessionChoice";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { MultiplexerProvider, useMuxState } from "../../store/multiplexer";
import { PairedWorkspaceInventoryContext } from "../../store/multiplexer/context";
import type { GeneralAvailability, PairedGeneral } from "../../store/multiplexer/pairedWorkspaceProjection";
import { setSidebarMachineFilter, useSidebarMachineFilter } from "./sidebarMachineFilter";
import { GeneralWorkspaceTabs } from "./GeneralWorkspaceTabs";
import { NewSessionPickerHost } from "../Terminal/NewSessionPickerHost";
import { createTabsTransport, type TabsTransportClient } from "../../lib/transport/tabs";
import type { HttpMethod } from "../../lib/transportClient";
import { SidebarDnd } from "./sortable";

const fixture = vi.hoisted(() => ({ providers: [
  { id: "configured-provider", display_name: "Configured", available_models: [{ id: "default", display_name: "Default" }], default_model: "default" },
  { id: "chosen-provider", display_name: "Chosen provider", available_models: [{ id: "first", display_name: "First" }, { id: "chosen-model", display_name: "Chosen model" }], default_model: "first",
    reasoning_efforts: [{ id: "high", display_name: "High" }] },
], loading: false }));
vi.mock("../../hooks/useAgentProviders", () => ({ useAgentProviders: () => fixture }));
const presetFixture = vi.hoisted(() => ({ presets: [], loading: false, error: null }));
vi.mock("../../hooks/useModelPresets", () => ({ useModelPresets: () => presetFixture }));
vi.mock("../../lib/providerInstallStatus", () => ({ probeProviderInstallMap: async () => ({}) }));
import type { AtomicSpawn, MultiplexerState, Tab } from "../../lib/types";
import { RELAY_PROTOCOL_VERSION } from "../../lib/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function mountGeneral(generals: PairedGeneral[] = [], refreshPeerInventory = vi.fn()) {
  const main: Tab = {
    id: "main-tab", title: "Main", protected: true, role: "Manager", role_profile: "general_agent",
    cwd: "/instance/general", pty_id: "main-pty", tab_type: "Terminal",
    agent_type: "configured-provider", agent_session_id: "main-session", session_binding_nonce: "main-nonce",
  };
  let snapshot: MultiplexerState = {
    workspaces: [{ id: "general", name: "General", protected: true, cwd: "/instance", tabs: [main.id], active_tab_id: main.id }],
    tabs: { [main.id]: main }, active_workspace_id: "general", focused_tab_id: main.id, generation: 1,
  };
  let observed: MultiplexerState = snapshot;
  const http: Array<{ path: string; body: unknown }> = [];
  const transport = createTabsTransport({ async json<T>(_method: HttpMethod, path: string, body?: unknown): Promise<T> {
    http.push({ path, body });
    return { ok: true, data: { tab_id: "remote-fresh-tab" }, peer: { instance_id: "machine-x" } } as T;
  } } satisfies TabsTransportClient);
  const requests: Array<{ command: string; args?: Record<string, unknown> }> = [];
  __setListenForTest(async () => () => {});
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
    requests.push({ command, args });
    if (command === "mux_get_state") return snapshot as T;
    if (command === "mesh_list_peers") return {
      local_instance_name: "LOCAL",
      paired: generals.map((peer) => ({
        instance_id: peer.peerId,
        instance_name: peer.name,
        public_key: `${peer.peerId}-key`,
        online: peer.availability === "online",
        access_level: "full",
        relay_protocol_version: peer.availability === "update-required" ? RELAY_PROTOCOL_VERSION - 1 : RELAY_PROTOCOL_VERSION,
      })),
    } as T;
    if (command === "mux_spawn_tab") return transport.mux_spawn_tab(args as Parameters<typeof transport.mux_spawn_tab>[0]) as Promise<T>;
    if (command === "spawn_general_agent_session") {
      if (args?.peerId === "machine-x") return { snapshot, tab_id: "remote-fresh-tab", workspace_id: "peer-general" } as T;
      const fresh: Tab = {
        id: "fresh-tab", title: "Fresh", role: "Manager", role_profile: "general_agent",
        cwd: "/instance/general", pty_id: "fresh-pty", tab_type: "Terminal",
        agent_type: "chosen-provider", agent_session_id: "fresh-session",
      };
      snapshot = {
        ...snapshot, generation: 2,
        workspaces: [{ ...snapshot.workspaces[0], tabs: [main.id, fresh.id] }],
        tabs: { ...snapshot.tabs, [fresh.id]: fresh },
      };
      const result: AtomicSpawn = { snapshot, tab_id: fresh.id, workspace_id: "general" };
      return result as unknown as T;
    }
    if (command === "mesh_peer_tabs_list") return {
      peer_id: "machine-x", peer_name: "BLACKSTAR", tabs: [{
        id: "remote-fresh-tab", title: "Fresh", role: "Worker", role_profile: "worker",
        cwd: "/peer/project", pty_id: "remote-pty", tab_type: "Terminal", agent_type: "peer-provider",
      }],
    } as T;
    return [] as unknown as T;
  });
  function Probe() {
    const state = useMuxState();
    const machineFilter = useSidebarMachineFilter();
    observed = state;
    const workspace = state.workspaces[0];
    if (!workspace) return null;
    return <>
      <span data-testid="machine-filter" data-value={machineFilter === "all" ? "all" : machineFilter === "local" ? "local" : machineFilter.peerId}
        data-focused-tab={state.focused_tab_id ?? ""} />
      <PairedWorkspaceInventoryContext.Provider value={{ generals, browse: null, refreshPeerInventory }}>
        <SidebarDnd handlers={{ reorderTabs: () => {}, reorderDisplay: () => {}, reorderWorkspaces: () => {} }}>
          <GeneralWorkspaceTabs
            workspace={workspace} providerId="configured-provider" generalCwd={workspace.cwd}
            activeTabId={workspace.active_tab_id} sortedTabs={workspace.tabs.map((id) => state.tabs[id])}
            tabs={state.tabs} tabStatuses={state.tabStatuses} teams={[]} planIndex={[]} plans={[]}
            providers={[]} closingTabIds={new Set()} appearingTabIds={new Set()}
            isActiveVisual={true} workspaceCanvasActive={false} touchMode={true} compact={false}
            sidebarActionText="" orchestrators={[]} onBeforeOpenPlan={() => {}}
            onActivateTab={() => {}} onCloseTab={() => {}} onRenameTab={() => {}}
          />
          <NewSessionPickerHost firstRunActive={false} />
        </SidebarDnd>
      </PairedWorkspaceInventoryContext.Provider>
    </>;
  }
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<MultiplexerProvider><Probe /></MultiplexerProvider>));
  return {
    host,
    main,
    requests, http,
    refreshPeerInventory,
    observed: () => observed,
    close: async () => {
      await act(async () => root.unmount());
      host.remove();
      __setInvokeForTest(null);
      __setListenForTest(null);
      setSidebarMachineFilter("all");
    },
  };
}

describe("General has one agent", () => {
  it("offers no New session for this machine", async () => {
    const view = await mountGeneral([
      { peerId: "machine-x", name: "BLACKSTAR", availability: "online", sessions: [] },
    ]);
    try {
      assert.equal(view.host.querySelector('[data-testid="sidebar-new-session"]'), null);
      assert.equal(view.requests.filter((request) => request.command === "spawn_general_agent_session").length, 0);
    } finally {
      await view.close();
    }
  });

  it.each<[GeneralAvailability]>([["online"], ["offline"], ["signed-out"], ["update-required"]])(
    "offers no New session on a %s remote machine either",
    async (availability) => {
      setSidebarMachineFilter({ id: "machine-x", name: "BLACKSTAR" });
      const view = await mountGeneral([
        { peerId: "machine-x", name: "BLACKSTAR", availability, sessions: [] },
      ]);
      try {
        assert.equal(view.host.querySelector('[data-testid="sidebar-new-session"]'), null);
      } finally {
        await view.close();
      }
    },
  );
});


it("opens an ordinary agent in the remote workspace even with local General selected", async () => {
  localStorage.removeItem("codeterm:new-session-choice");
  const view = await mountGeneral([{ peerId: "machine-x", name: "BLACKSTAR", availability: "online", sessions: [] }]);
  try {
    await act(async () => openNewSessionPicker({ workspaceId: "general", workspaceCwd: "/peer/project",
      remotePeerId: "machine-x", remoteWorkspaceId: "peer-project", remoteMachineName: "BLACKSTAR" }));
    const single = document.body.querySelector<HTMLButtonElement>('[data-testid="picker-mode-single"]');
    assert.ok(single);
    await act(async () => single.click());
    assert.equal(single.getAttribute("aria-pressed"), "true");
    const confirm = document.body.querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]');
    assert.ok(confirm);
    assert.equal(confirm.disabled, false);
    await act(async () => confirm.click());
    assert.equal(view.requests.filter(request => request.command === "mux_spawn_tab").length, 1);
    assert.equal(view.http.length, 1);
    assert.deepEqual(view.http[0], { path: "/api/mesh/relay-to", body: {
      target_instance_id: "machine-x", method: "POST", path: "/api/agents/spawn",
      body: { agent: "configured-provider", workspace_id: "peer-project", model: "default",
        reasoning_effort: undefined, preset: undefined, launch_profile: undefined },
    } });
    assert.equal(view.requests.filter(request => request.command === "spawn_general_agent_session").length, 0);
    assert.equal(view.observed().focused_tab_id, "mesh:machine-x/remote-fresh-tab");
  } finally { await view.close(); }
});
