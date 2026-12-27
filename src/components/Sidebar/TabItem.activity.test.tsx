import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { setAgentDescriptors } from "../../lib/agentDescriptorCache";
import { AgentStateIndicator } from "../Terminal/AgentStateIndicator";
import { RestoredShell } from "../Terminal/RestoredShell";
import { ChatTabRecovery } from "../Terminal/ChatTabRecovery";
import { StatusLineModelPicker } from "../Terminal/StatusLineModelPicker";
import { runtimeStatusLineIdentity } from "../Terminal/statusLinePickerModel";
import { useWakeOnOpen } from "../Terminal/useWakeOnOpen";
import { ShellStatus } from "../shared/ShellStatus";
import { tabActivity } from "../../lib/tabActivity";
import type { ProviderDescriptor, Tab } from "../../lib/types";
import { TabItem } from "./TabItem";
import { TeamUnit } from "./TeamUnit";
import { ConciergeRow } from "../Neighbors/SidebarNeighborsSection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("opens a stopped restored shell with Rerun available and no launch failure status", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const calls: string[] = [];
  __setInvokeForTest(async <T,>(command: string) => { calls.push(command); return {} as T; });
  const tab: Tab = {
    id: "stopped-restore", title: "Build", tab_type: "Terminal", pty_id: null, cwd: null,
    backing: { kind: "pty" }, frozen: true,
    close_restore: { command: "saved command", stopped: true, record_id: null, exact_session: false },
  };
  function OpenedShell() {
    useWakeOnOpen(tab, true);
    return <>
      <TabItem tab={tab} hasAgent={false} status="Idle" index={0} isActive
        onClick={() => undefined} onClose={() => undefined} canClose workspaceId="fixture" />
      <ShellStatus tab={tab} />
      <RestoredShell tab={tab} />
    </>;
  }
  try {
    await act(async () => root.render(<OpenedShell />));
    expect(calls).not.toContain("wake_tab");
    expect(host.querySelector('button[aria-label="Open tab shell, Build"]')).not.toBeNull();
    expect(host.querySelector('[role="status"][aria-label^="shell, Build:"]')).not.toBeNull();
    expect(host.querySelector('[title="Launch failed"], [aria-label*="launch failed" i]')).toBeNull();
    expect(host.textContent).not.toContain("Launch failed");
    const stopped = host.querySelector('[aria-label="Restored shell"]');
    expect(stopped?.textContent).toContain("saved command");
    const rerun = stopped?.querySelector<HTMLButtonElement>("button");
    expect(rerun?.textContent).toBe("Rerun command");
    expect(rerun?.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    __setInvokeForTest(null);
  }
});

it.each(["Polish the sidebar", undefined])("temporarily shows compaction in the description slot (description: %s)", async normalDescription => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const tab: Tab = {
    id: "swift", title: "Swift", tab_type: "Terminal", pty_id: null, cwd: null,
    agent_type: "fixture-agent", agent_session_id: "session", description: normalDescription,
  };
  try {
    for (const phase of ["work", "compacting", "work"] as const) {
      await act(async () => root.render(<TabItem
        tab={{ ...tab, agent_state: { state: "working", phase } }} hasAgent status="Working"
        index={0} isActive={false} onClick={() => undefined} onClose={() => undefined}
        canClose workspaceId="fixture" />));
      const activation = host.querySelector<HTMLButtonElement>('button[aria-label="Open tab Swift"]');
      expect(activation).not.toBeNull();
      expect(activation?.querySelector('[data-testid="tab-title"]')?.parentElement?.textContent).toBe("Swift");
      const description = activation?.querySelector('[data-testid="tab-description-subtitle"]');
      expect(description?.textContent).toBe(phase === "compacting" ? "Compacting context…" : normalDescription);
      if (phase === "compacting") {
        expect(activation?.textContent).not.toContain("Polish the sidebar");
        expect(activation?.querySelector('[role="img"][aria-label="Compacting context…"]')).not.toBeNull();
        expect(host.querySelector('[role="status"]')?.textContent).toContain("Compacting context…");
      } else {
        expect(activation?.textContent).not.toContain("Compacting context…");
      }
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("projects runtime launch failure and recovery into sidebar and status-line accessible names", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const base: Tab = {
    id: "runtime", title: "Runtime", tab_type: "Terminal", pty_id: null, cwd: null,
    agent_type: "fixture-runtime", backing: {kind:"chat_backend",plugin_id:"fixture-runtime",session_id:""},
  };
  try {
    for (const reason of ["Provider refused: protocol_error", "Provider operation failed: session/new rejected"]) {
      const tab: Tab = {...base, agent_runtime_state:{state:"degraded",epoch:1,reason}};
      await act(async () => root.render(<>
        <TabItem tab={tab} hasAgent status="Idle" index={0} isActive={false}
          onClick={() => undefined} onClose={() => undefined} canClose workspaceId="fixture" />
        <AgentStateIndicator tab={tab} activity={tabActivity(tab,"Idle")} providerName="Fixture" />
      </>));
      expect(host.querySelector('[role="status"][aria-label="Runtime tab status Error"]')).not.toBeNull();
      expect(host.querySelector('[role="status"][aria-label="Agent Fixture · Launch failed"]')).not.toBeNull();
      expect(host.textContent).not.toContain("Starting…");
    }
    const recovered: Tab = {...base, backing:{kind:"chat_backend",plugin_id:"fixture-runtime",session_id:"own"},
      agent_session_id:"own",agent_runtime_state:{state:"loaded",epoch:2}};
    await act(async () => root.render(<TabItem tab={recovered} hasAgent status="Idle" index={0} isActive={false}
      onClick={() => undefined} onClose={() => undefined} canClose workspaceId="fixture" />));
    expect(host.querySelector('[role="status"][aria-label="Runtime tab status Idle"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("names a degraded live session truthfully and offers its restart, which targets this tab once", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const requests: Array<[string, unknown]> = [];
  __setInvokeForTest(async <T,>(command: string, args?: unknown) => { requests.push([command, args]); return {} as T; });
  const tab: Tab = {
    id: "live-runtime", title: "Live", tab_type: "Terminal", pty_id: null, cwd: null, agent_type: "fixture-runtime",
    agent_session_id: "own", backing: {kind:"chat_backend",plugin_id:"fixture-runtime",session_id:"own"}, boot_stage: "agent_ready",
    agent_runtime_state: {state:"degraded",epoch:1,failureCode:"provider_refused",reason:"opaque deadline exceeded; runtime recovery required"},
  };
  try {
    await act(async () => root.render(<><AgentStateIndicator tab={tab} activity={tabActivity(tab,"Working")} providerName="Fixture" />
      <ChatTabRecovery tabId={tab.id} tab={tab} activity={tabActivity(tab,"Working")} restartable composerError={null} onDismissError={() => undefined}
        bindingSessionId={null} canRepair={false} heldElsewhere={0} messages={[]} providerName="Fixture" /></>));
    expect(host.querySelector('[role="status"][aria-label="Agent Fixture · Runtime needs recovery"]')).not.toBeNull();
    const restart = host.querySelector<HTMLButtonElement>('button[aria-label="Restart the agent"]');
    expect(restart).not.toBeNull();
    await act(async () => { restart!.click(); });
    expect(requests).toEqual([["restart_agent_tab", {tabId:"live-runtime"}]]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    __setInvokeForTest(null);
  }
});

it.each([false,true,undefined])("names a runtime agent by its declared model, never its own name and version (model: %s)", async hasModel => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const controls = hasModel ? {configOptions:[{id:"engine-choice",name:"Engine",category:"model",currentValue:"wire-one",options:[{value:"wire-one",name:"First declared"}]}]} : undefined;
  const runtime = {state:"degraded" as const,epoch:1,reason:"Provider refused: protocol_error",agentName:hasModel === undefined ? undefined : "Wire Agent",binaryVersion:hasModel === undefined ? undefined : "0.0.1",controls};
  const tab: Tab = {id:"runtime",title:"Runtime",tab_type:"Terminal",pty_id:null,cwd:null,
    backing:{kind:"chat_backend",plugin_id:"fixture-runtime",session_id:""},agent_runtime_state:runtime};
  const descriptor = {id:"fixture-runtime",display_name:"Harness",agent_runtime:{},available_models:[],model_switch:"live"} as unknown as ProviderDescriptor;
  // The agent's own name and version stay out of the label; the declared model reads like any provider's.
  const identity = hasModel ? "First declared" : "Harness";
  try {
    await act(async () => root.render(<AgentStateIndicator tab={tab} activity={tabActivity(tab,"Idle")}
      runtimeState={runtime} providerName="Harness" model="Unknown model"
      identityLabel={runtimeStatusLineIdentity(tab.agent_runtime_state) || descriptor.display_name}
      renderIdentity={label => <StatusLineModelPicker tabId={tab.id} descriptor={descriptor}
        runtimeControls={controls} runtimeIdentity={runtime} facts={{hasSession:true}}
        label={label} modelCandidates={["Unknown model"]} currentEffort={undefined} />} />));
    const status = host.querySelector(`[role="status"][aria-label="Agent ${identity} · Launch failed"]`);
    expect(status).not.toBeNull();
    expect(status?.textContent).toContain(identity);
    expect(status?.textContent).not.toContain("Unknown model");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("keeps the sidebar idle while processes run and clears the badge on completion", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const base: Tab = {
    id: "rt-bg",
    title: "Pulse",
    tab_type: "Terminal",
    pty_id: null,
    cwd: "/work",
    agent_type: "fixture-runtime",
    agent_session_id: "root-session",
    session_binding_nonce: "nonce-1",
    description: "Inspect background work",
    backing: { kind: "chat_backend", plugin_id: "fixture-runtime", session_id: "root-session" },
    boot_stage: "agent_ready",
    agent_state: { state: "idle" },
    agent_runtime_state: {
      state: "loaded",
      epoch: 1,
      backgroundProcesses: {
        rootThreadId: "root-session",
        bindingNonce: "nonce-1",
        epoch: 1,
        processes: [{
          threadId: "root-session",
          processId: "os:5000:100",
          itemId: "os-bg:5000:100",
          command: "cargo nextest run",
          cwd: "/work",
          osPid: 5000,
        }],
      },
    },
  };
  try {
    await act(async () => root.render(<TabItem tab={base} hasAgent status="Idle" index={0} isActive={false}
      onClick={() => undefined} onClose={() => undefined} canClose workspaceId="fixture" />));
    const item = host.querySelector('[data-testid="tab-item"]');
    expect(item?.getAttribute("data-tab-activity")).toBe("idle");
    expect(item?.getAttribute("data-background-work")).toBe("true");
    const indicator = host.querySelector('[data-testid="tab-background-activity"]');
    expect(indicator?.getAttribute("aria-label")).toBe("1 background command running");
    expect(host.querySelector('[data-testid="tab-description-subtitle"]')?.textContent).toBe("Idle · 1 background command running");
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Pulse tab status Idle, 1 background command running");

    const twoTasks: Tab = {
      ...base,
      agent_runtime_state: {
        ...base.agent_runtime_state!,
        backgroundProcesses: {
          ...base.agent_runtime_state!.backgroundProcesses!,
          processes: [
            ...base.agent_runtime_state!.backgroundProcesses!.processes,
            {
              threadId: "root-session",
              processId: "os:5001:101",
              itemId: "os-bg:5001:101",
              command: "node watch.mjs",
              cwd: "/work",
              osPid: 5001,
            },
          ],
        },
      },
    };
    await act(async () => root.render(<TabItem tab={twoTasks} hasAgent status="Idle" index={0} isActive={false}
      onClick={() => undefined} onClose={() => undefined} canClose workspaceId="fixture" />));
    expect(host.querySelector('[data-testid="tab-background-activity"]')?.getAttribute("aria-label")).toBe("2 background commands running");
    expect(host.querySelector('[data-testid="tab-description-subtitle"]')?.textContent).toBe("Idle · 2 background commands running");

    const cleared: Tab = {
      ...base,
      agent_runtime_state: { state: "loaded", epoch: 1 },
    };
    await act(async () => root.render(<TabItem tab={cleared} hasAgent status="Idle" index={0} isActive={false}
      onClick={() => undefined} onClose={() => undefined} canClose workspaceId="fixture" />));
    expect(host.querySelector('[data-testid="tab-background-activity"]')).toBeNull();
    expect(host.querySelector('[data-testid="tab-item"]')?.getAttribute("data-background-work")).toBeNull();
    expect(host.querySelector('[data-testid="tab-description-subtitle"]')?.textContent).toBe("Inspect background work");
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Pulse tab status Idle");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it.each([
  { touchMode: false, hasChecklist: false },
  { touchMode: false, hasChecklist: true },
  { touchMode: true, hasChecklist: false },
  { touchMode: true, hasChecklist: true },
])("places the working indicator right after the name and removes it when idle (touchMode=$touchMode, hasChecklist=$hasChecklist)", async ({ touchMode, hasChecklist }) => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const checklist = hasChecklist ? { expanded: false, controlsId: "cl-1", onToggle: () => undefined } : null;
  const base: Tab = {
    id: "torque", title: "Torque", tab_type: "Terminal", pty_id: null, cwd: null,
    agent_type: "fixture-agent", agent_session_id: "sess-torque", role: "Worker", role_label: "3D Modeler",
    has_checklist: hasChecklist,
  };
  try {
    await act(async () => root.render(
      <TabItem
        tab={{ ...base, agent_state: { state: "working", phase: "work" } }}
        hasAgent status="Working" index={0} isActive={false} touchMode={touchMode}
        checklistToggle={checklist} onClick={() => undefined} onClose={() => undefined}
        canClose workspaceId="fixture"
      />,
    ));
    const title = host.querySelector('[data-testid="tab-title"]');
    const indicators = host.querySelectorAll('[data-testid="tab-working-activity"]');
    expect(indicators).toHaveLength(1);
    const indicator = indicators[0];
    expect(indicator.getAttribute("role")).toBe("img");
    expect(indicator.getAttribute("aria-label")).toBe("Working");
    expect(title?.parentElement).toBe(indicator.parentElement);
    expect(Boolean(title && (title.compareDocumentPosition(indicator) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
    const checklistButton = host.querySelector('button[aria-label="Checklist for Torque"]');
    expect(Boolean(checklistButton)).toBe(hasChecklist);
    if (checklistButton) expect(checklistButton.contains(indicator)).toBe(false);

    await act(async () => root.render(
      <TabItem
        tab={{ ...base, agent_state: { state: "idle" } }}
        hasAgent status="Idle" index={0} isActive={false} touchMode={touchMode}
        checklistToggle={checklist} onClick={() => undefined} onClose={() => undefined}
        canClose workspaceId="fixture"
      />,
    ));
    expect(host.querySelector('[data-testid="tab-working-activity"]')).toBeNull();
    expect(Boolean(host.querySelector('button[aria-label="Checklist for Torque"]'))).toBe(hasChecklist);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("shows and clears the unified working indicator on TeamUnit and ConciergeRow", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const concierge: Tab = {
    id: "concierge", title: "Alex's concierge", tab_type: "Terminal", pty_id: null, cwd: null,
    agent_type: "fixture-agent", agent_session_id: "sess-concierge",
  };
  try {
    await act(async () => root.render(<>
      <TeamUnit
        team={{ id: "team-1", name: "Domios Media", lifecycle: "active", created_at: 0, workspace_id: "ws" }}
        plan={null} tabs={{}} managers={null} managerCount={0} workers={null} workerCount={1}
        workingWorkerCount={1} providers={[]} onOpenEffort={() => undefined}
      />
      <ConciergeRow
        tab={concierge} friendName="Alex" text="text-xs" touchMode working active={false} onOpen={() => undefined}
      />
    </>));
    const teamMark = host.querySelector('[data-testid="team-working-indicator"]');
    expect(teamMark?.getAttribute("role")).toBe("status");
    expect(teamMark?.getAttribute("aria-label")).toBe("Domios Media has working members");
    const conciergeMark = host.querySelector('[data-testid="concierge-working"]');
    expect(conciergeMark?.getAttribute("role")).toBe("img");
    expect(conciergeMark?.getAttribute("aria-label")).toBe("Alex's concierge working");

    await act(async () => root.render(<>
      <TeamUnit
        team={{ id: "team-1", name: "Domios Media", lifecycle: "active", created_at: 0, workspace_id: "ws" }}
        plan={null} tabs={{}} managers={null} managerCount={0} workers={null} workerCount={1}
        workingWorkerCount={0} providers={[]} onOpenEffort={() => undefined}
      />
      <ConciergeRow
        tab={concierge} friendName="Alex" text="text-xs" touchMode working={false} active={false} onOpen={() => undefined}
      />
    </>));
    expect(host.querySelector('[data-testid="team-working-indicator"]')).toBeNull();
    expect(host.querySelector('[data-testid="concierge-working"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("keeps the activation button mounted when an account-capable provider descriptor arrives", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const onClick = vi.fn();
  const tab: Tab = {
    id: "codex-startup", title: "Codex", tab_type: "Terminal", pty_id: null, cwd: null,
    agent_type: "fixture-accounts", agent_session_id: "sess-accounts",
  };
  const descriptor: ProviderDescriptor = {
    schema_version: 1,
    id: "fixture-accounts",
    display_name: "Fixture Accounts",
    transport: "pty",
    system_prompt_delivery: "external",
    settings_schema: [],
    notifications_schema: [],
    supports_lazy_skills: false,
    has_hooks: false,
    available_models: [],
    reasoning_efforts: [],
    accounts: {
      homeEnvironment: "FIXTURE_HOME",
      defaultHome: "~/.fixture",
      secretEnvironment: [],
      isolatedPaths: [],
      sharedPaths: [],
      continuation: "proven",
    },
  };
  setAgentDescriptors([]);
  __setInvokeForTest(async <T,>() => [] as T);
  __setListenForTest(async () => () => {});
  try {
    await act(async () => root.render(
      <TabItem
        tab={tab}
        hasAgent
        status="Idle"
        index={0}
        isActive={false}
        onClick={onClick}
        onClose={() => undefined}
        canClose
        workspaceId="fixture"
      />,
    ));
    const buttonBefore = host.querySelector<HTMLButtonElement>("button.sidebar-tab-activation");
    expect(buttonBefore).not.toBeNull();

    await act(async () => {
      setAgentDescriptors([descriptor], false);
    });

    const buttonAfter = host.querySelector<HTMLButtonElement>("button.sidebar-tab-activation");
    expect(buttonAfter).toBe(buttonBefore);

    await act(async () => {
      buttonBefore!.click();
    });
    expect(onClick).toHaveBeenCalledTimes(1);
  } finally {
    setAgentDescriptors([]);
    await act(async () => root.unmount());
    host.remove();
    __setInvokeForTest(null);
    __setListenForTest(null);
  }
});
