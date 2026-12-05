import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { MeshPeersResponse, ProviderDescriptor, Tab } from "../../lib/types";
import { setAgentDescriptors } from "../../lib/agentDescriptorCache";
import { resetRemoteChatStatus, updateRemoteChatPeers } from "../../lib/remoteChatStatus";
import { rememberMachineIdentities } from "../../lib/useMeshMachineIdentities";
import {
  MultiplexerActionsContext,
  MuxStateStoreContext,
  type MultiplexerActionsContextType,
} from "../../store/multiplexer/context";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import type { ExtendedState } from "../../store/multiplexer/tree";

vi.mock("../Sidebar/ProviderSwitchDialog", () => ({
  useProviderSwitchDialog: () => ({ openProviderSwitch: vi.fn(), providerSwitchDialog: null }),
}));
vi.mock("./useTelegramThreadMenu", () => ({
  useTelegramThreadMenu: () => ({ state: null, refresh: vi.fn() }),
}));
vi.mock("./TabActionsMenu", () => ({ TabActionsMenu: () => null }));
vi.mock("./ComposerContextMeter", () => ({ ComposerContextMeter: () => null }));
vi.mock("./DocumentsPanel", () => ({ DocumentsButton: () => null }));
vi.mock("./ChangesPanel", () => ({ ChangesButton: () => null }));
vi.mock("../Extensions/PluginBubbles", () => ({ PluginBubbles: () => null }));

import { TabTopBar } from "./TabTopBar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeState(tab: Tab): ExtendedState {
  return {
    workspaces: [{ id: "ws-1", name: "WS", root_path: "/tmp", tabs: [tab.id], split_layouts: {}, active_tab_id: tab.id }],
    tabs: { [tab.id]: tab },
    teams: [],
    active_workspace_id: "ws-1",
    active_tab_id: tab.id,
    seq: 1,
    loading: false,
    connected: true,
    error: null,
  } as unknown as ExtendedState;
}

it.each([
  {
    name: "local tab header",
    tab: { id: "tab-local", title: "Ohm", agent_type: "claude", role: "Agent", cwd: "/tmp" } as unknown as Tab,
  },
  {
    name: "remote machine tab header",
    tab: {
      id: "mesh:eight/tab-verdi",
      title: "Verdi",
      agent_type: "claude",
      role: "Orchestrator",
      remote_peer_id: "eight",
      remote_peer_name: "eight",
      cwd: "/tmp",
    } as unknown as Tab,
  },
])("exposes accessible Chat and Terminal mode tabs in the $name", async ({ tab }) => {
  setAgentDescriptors([
    { id: "claude", display_name: "Claude Code", supports_chat_ui: true } as ProviderDescriptor,
  ]);
  const peers: MeshPeersResponse = {
    local_instance_name: "Local",
    local_machine_identity: { kind: "desktop" },
    machine_identities: {},
    installations: [],
    paired: [{ instance_id: "eight", instance_name: "eight", online: true }] as MeshPeersResponse["paired"],
    local_dev: false,
    local_last_active_ms: null,
  };
  rememberMachineIdentities(peers);
  updateRemoteChatPeers(peers);

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const store = createMuxStateStore(() => makeState(tab));
  const actions = { upsertToast: vi.fn() } as unknown as MultiplexerActionsContextType;

  try {
    await act(async () => {
      root.render(
        <MultiplexerActionsContext.Provider value={actions}>
          <MuxStateStoreContext.Provider value={store}>
            <TabTopBar tabId={tab.id} shellTab={tab} cwd={tab.cwd} showSwitch isActive />
          </MuxStateStoreContext.Provider>
        </MultiplexerActionsContext.Provider>,
      );
    });

    const bar = host.querySelector<HTMLElement>('[data-testid="tab-top-bar"]');
    const switcher = bar?.querySelector<HTMLElement>('[data-testid="tab-mode-switch"]');
    expect(switcher).not.toBeNull();
    expect(bar?.querySelector('[data-testid="remote-viewer-pill"]')).toBeNull();

    const chatBtn = switcher!.querySelector<HTMLButtonElement>('[role="tab"][data-value="chat"]');
    const termBtn = switcher!.querySelector<HTMLButtonElement>('[role="tab"][data-value="terminal"]');
    expect(chatBtn).not.toBeNull();
    expect(termBtn).not.toBeNull();

    for (const button of [chatBtn!, termBtn!]) {
      const btnStyle = getComputedStyle(button);
      const cellWidth = resolvePxLength(btnStyle.width, button);
      const cellMinWidth = resolvePxLength(btnStyle.minWidth, button);
      expect(cellWidth).toBeGreaterThan(0);
      expect(cellWidth).toBe(22);
      expect(cellMinWidth).toBe(22);
      expect(btnStyle.flexShrink).toBe("0");
    }

    await act(async () => {
      termBtn!.click();
    });
    expect(chatBtn?.getAttribute("aria-selected")).toBe("false");
    expect(termBtn?.getAttribute("aria-selected")).toBe("true");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    resetRemoteChatStatus();
  }
});
