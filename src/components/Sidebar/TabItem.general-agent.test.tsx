// Run: npx tsx src/components/Sidebar/TabItem.general-agent.test.tsx

import { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { GeneralListContext, TabItem } from "./TabItem";
import { setSidebarMachineFilter } from "./sidebarMachineFilter";
import { setAgentDescriptors } from "../../lib/agentDescriptorCache";
import type { ProviderDescriptor, Tab } from "../../lib/types";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const window = new Window({ url: "http://localhost/" });
Object.defineProperty(globalThis, "window", { value: window, configurable: true });
Object.defineProperty(globalThis, "document", { value: window.document, configurable: true });
Object.defineProperty(globalThis, "navigator", { value: window.navigator, configurable: true });
Object.defineProperty(globalThis, "HTMLElement", { value: window.HTMLElement, configurable: true });
Object.defineProperty(globalThis, "Element", { value: window.Element, configurable: true });
Object.defineProperty(globalThis, "Node", { value: window.Node, configurable: true });
Object.defineProperty(globalThis, "Event", { value: window.Event, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function tab(overrides: Partial<Tab>): Tab {
  return {
    id: "tab",
    pty_id: null,
    tab_type: "Terminal",
    title: "Main",
    cwd: null,
    ...overrides,
  };
}

async function renderTab(
  value: Tab,
  options: {
    isActive?: boolean;
    inGeneralList?: boolean;
    observedMachine?: { peerId: string; name: string; availability: "online" };
  } = {},
) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const item = (
    <TabItem
      tab={value}
      index={0}
      isActive={options.isActive ?? false}
      onClick={() => {}}
      onClose={() => {}}
      canClose={false}
      workspaceId="general"
      hasAgent={Boolean(value.agent_type)}
      observedMachine={options.observedMachine}
    />
  );
  await act(async () => {
    root.render(
      options.inGeneralList ? <GeneralListContext.Provider value>{item}</GeneralListContext.Provider> : item,
    );
  });
  return { host, root };
}

async function main() {
  const general = await renderTab(tab({ role: "Manager", role_profile: "general_agent", protected: true }));
  assert(
    general.host.querySelector('[data-testid="tab-subline"]')?.textContent === "General Agent",
    "General subtitle is exact",
  );
  assert(
    general.host.querySelector('button[aria-label="Main"][aria-description="General Agent"]'),
    "General activation is named by its tab, with the role as description",
  );
  assert(!general.host.textContent?.includes("Orchestrator"), "General row never says Orchestrator");
  await act(async () => general.root.unmount());

  const orchestrator = await renderTab(tab({ title: "Lead", role: "Manager", role_profile: "orchestrator" }));
  assert(
    orchestrator.host.querySelector('[data-testid="tab-subline"]')?.textContent === "Orchestrator",
    "Team Orchestrator label uses normal title case",
  );
  await act(async () => orchestrator.root.unmount());

  setSidebarMachineFilter("local");
  setAgentDescriptors([
    {
      schema_version: 1,
      id: "claude",
      display_name: "Claude Code",
      transport: "pty",
      system_prompt_delivery: "cli_flag",
      settings_schema: {},
      notifications_schema: {},
      supports_lazy_skills: false,
      has_hooks: false,
      available_models: [],
      icon_svg: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>',
    },
  ] as unknown as ProviderDescriptor[]);
  try {
    const remoteGeneral = await renderTab(
      tab({ id: "mesh:peer-air/main", title: "Domios", role: "Manager", role_profile: "general_agent", protected: true, agent_type: "claude" }),
      { isActive: true, inGeneralList: true, observedMachine: { peerId: "peer-air", name: "air", availability: "online" } },
    );
    const row = remoteGeneral.host.querySelector<HTMLElement>('[data-testid="tab-item"]');
    const button = remoteGeneral.host.querySelector<HTMLButtonElement>('button[aria-current="page"]');
    const icon = remoteGeneral.host.querySelector<HTMLElement>('[data-testid="tab-tab-icon"] [role="img"]');
    assert(row && !row.hidden, "active remote General row stays visible under the default local filter");
    assert(button?.getAttribute("aria-description") === "General Agent", "remote General keeps General Agent description");
    assert(button?.getAttribute("aria-label")?.includes("air"), "remote General accessible name includes its machine");
    assert(remoteGeneral.host.querySelector('[data-testid="tab-subline"]')?.textContent === "air", "remote General subline names its machine");
    assert(icon?.getAttribute("aria-label") === "Claude Code", "remote General icon exposes its own provider name");
    assert(icon?.getAttribute("title") === null, "remote General icon keeps native title unset beside RemoteTabIcon tooltip");
    await act(async () => remoteGeneral.root.unmount());
  } finally {
    setAgentDescriptors([]);
    setSidebarMachineFilter("local");
  }
}

void main();
