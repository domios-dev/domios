import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentInspectionProvider } from "@codeterm/chat-ui";
import { configureOrchestrationTransport } from "../../lib/transport/orchestrationRuntime";
import { orchestrationTestClient } from "../../lib/transport/orchestration.testdata";
import { setAgentDescriptors } from "../../lib/agentDescriptorCache";
import type { BackgroundProcessSnapshot, BackgroundStopResult } from "../../lib/backgroundProcesses";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import type { ProviderDescriptor } from "../../lib/types";
import type { AutomationGraphAdapter } from "../Automation/types";
import type { ExtendedState } from "../../store/multiplexer/tree";
import { ComposerBackgroundWorkProvider } from "./ComposerBackgroundWorkContext";
import { ComposerContextHeader } from "./ComposerContextHeader";
import { MuxStateStoreContext } from "../../store/multiplexer/context";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import { AgentStateIndicator } from "./AgentStateIndicator";
import { tabActivity } from "../../lib/tabActivity";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
afterEach(() => vi.useRealTimers());

const authority = { rootThreadId: "root", bindingNonce: "nonce", epoch: 1 };

function snapshot(processes: BackgroundProcessSnapshot["processes"]): BackgroundProcessSnapshot {
  return { ...authority, processes };
}

function fixtureMessage(id: string, toolInput: Record<string, unknown>, timestamp = new Date(Date.now() - 20_000).toISOString()): NormalizedChatMessage {
  return { id, type: "tool_call", content: "", timestamp, sourceSessionId: authority.rootThreadId, toolKind: "agent", toolName: "agent_activity", toolInput };
}

const adapter: AutomationGraphAdapter = {
  read: async (scope) => ({ workspace_id: scope.workspace_id, team_id: null, all_teams: true, revision: "r", scenarios: [], nodes: [], edges: [], blueprints: [] }),
  subscribe: async () => () => undefined,
  stop: async () => undefined,
  delete: async () => undefined,
};

function harness(messages: readonly NormalizedChatMessage[], onInspect: (threadId: string) => void, background?: { running: Record<string, string>; unknown?: Record<string, string>; ended?: Record<string, string>; kinds?: Record<string, "shell" | "subagent"> }, processes: BackgroundProcessSnapshot["processes"] = []) {
  let state = {
    workspaces: [],
    tabs: { "tab-a": { provider_signals: { background }, title: "FixtureAgent", agent_type: "codex", agent_session_id: authority.rootThreadId, session_binding_nonce: authority.bindingNonce, agent_runtime_state: { state:"loaded", epoch: authority.epoch, backgroundProcesses: snapshot(processes) } } },
    teams: [], active_workspace_id: null, focused_tab_id: null, notifications: [], tabStatuses: {}, toasts: [], activeTabIds: {}, generation: 0, pendingCloses: [],
  } as unknown as ExtendedState;
  const store = createMuxStateStore(() => state);
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = () => root.render(
    <MuxStateStoreContext.Provider value={store}>
      <AgentInspectionProvider onInspect={onInspect}>
        <ComposerBackgroundWorkProvider tabId="tab-a" messages={messages}>
          <AgentStateIndicator activity={tabActivity({agent_session_id:"root",agent_state:{state:"working"}}, "Working")} activeTool={messages.find(message=>message.type === "tool_call" && message.toolKind === "command")} providerName="fixture" model="fixture-model" renderIdentity={()=> <button type="button" aria-label="Choose fixture model" />} />
          <ComposerContextHeader
            tabId="tab-a" workspaceId={null} delayed={[]} adapter={adapter}
            onEditDelayed={() => undefined} onDeleteDelayed={() => undefined} onScheduleDelayed={() => undefined}
          />
        </ComposerBackgroundWorkProvider>
      </AgentInspectionProvider>
    </MuxStateStoreContext.Provider>,
  );
  const setProcesses = (processes: BackgroundProcessSnapshot["processes"]) => {
    const tab = { ...state.tabs["tab-a"], agent_runtime_state: { state: "loaded" as const, epoch: authority.epoch, backgroundProcesses: snapshot(processes) } };
    state = { ...state, tabs: { ...state.tabs, "tab-a": tab } };
    store.notify();
  };
  const setProviderRoster = (background: NonNullable<ExtendedState["tabs"][string]["provider_signals"]>["background"]) => {
    const tab = { ...state.tabs["tab-a"], provider_signals: { auth: null, api_error: null, permission_mode: null, background } };
    state = { ...state, tabs: { ...state.tabs, "tab-a": tab } };
    store.notify();
  };
  return { host, root, render, setProcesses, setProviderRoster };
}

it("views provider process output and asks the bound agent to stop it until completion arrives", async () => {
  configureOrchestrationTransport(orchestrationTestClient(async <T,>() => [] as T));
  setAgentDescriptors([{ id: "codex", display_name: "Fixture Harness" }] as ProviderDescriptor[]);
  const command: NormalizedChatMessage = {
    id: "shell-call", type: "tool_call", content: "", sourceSessionId: "root",
    toolKind: "command", toolInput: { command: "node fixture.mjs" }, toolId: "call", toolCallSourceId: "source",
  };
  const result: NormalizedChatMessage = {
    id: "shell-result", type: "tool_result", content: "", sourceSessionId: "root",
    toolId: "call", toolCallSourceId: "source", toolPairing: "exact", toolBackgroundTaskId: "opaque-shell",
  };
  const calls: unknown[] = [];
  const { __setInvokeForTest } = await import("../../lib/bridge");
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
    calls.push([command, args]);
    return (command === "agent_provider_background_output" ? { data: "fixture output" } : "written") as T;
  });
  const view = harness([command, result], vi.fn(), { running: { "opaque-shell": "" }, kinds: { "opaque-shell": "shell" } });
  try {
    await act(async () => view.render());
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    const chip = view.host.querySelector<HTMLButtonElement>('button[aria-label="Background process · fixture.mjs"]');
    expect(chip).not.toBeNull();
    await act(async () => chip!.click());
    // Preview and details stay detached until the row is explicitly expanded.
    expect(view.host.querySelector("pre")).toBeNull();
    expect(view.host.querySelector("code")).toBeNull();
    expect(calls).toEqual([]);
    const chevron = view.host.querySelector<HTMLButtonElement>('button[aria-label="Details for fixture.mjs"]')!;
    expect(chevron).not.toBeNull();
    await act(async () => chevron.click());
    expect(chevron.getAttribute("aria-expanded")).toBe("true");
    expect(view.host.querySelector("code")?.textContent).toBe("node fixture.mjs");
    expect(view.host.textContent).toContain("Stop unavailable");
    expect(view.host.querySelector("pre")?.textContent).toBe("fixture output");
    const ask = Array.from(view.host.querySelectorAll("button")).find(button => button.textContent === "Ask FixtureAgent to stop it");
    expect(ask).toBeDefined();
    await act(async () => { ask!.click(); ask!.click(); });
    expect(view.host.textContent).toContain("Stop request written");
    expect(view.host.contains(chip)).toBe(true);
    // Collapse detaches the preview region cleanly.
    await act(async () => chevron.click());
    expect(view.host.querySelector("pre")).toBeNull();
    const bound = { tabId: "tab-a", request: { sessionId: "root", bindingNonce: "nonce", taskId: "opaque-shell" } };
    expect(calls).toEqual([
      ["agent_provider_background_output", bound],
      ["agent_provider_ask_stop_background_work", bound],
    ]);
    await act(async () => view.setProviderRoster({
      running: {}, ended: { "opaque-shell": "" }, kinds: { "opaque-shell": "shell" },
      overflow: false, history_incomplete: false, history_initialized: true,
    }));
    expect(view.host.querySelector('button[aria-label="Background process · fixture.mjs"]')).toBeNull();
  } finally {
    await act(async () => view.root.unmount());
    __setInvokeForTest(null);
  }
});

it.each(["stopped", "degraded"] as const)("stops a terminal once and renders the %s outcome", async (status) => {
  const process = { threadId: "root", processId: "process-1", itemId: "terminal-item", command: "node build.mjs", cwd: "C:/work", osPid: 42 };
  const terminalMessage: NormalizedChatMessage = {
    id: "terminal-item", type: "tool_call", toolKind:"command", toolStatus:"running", toolInput:{command:process.command}, content: "build output", timestamp: new Date().toISOString(), sourceSessionId: authority.rootThreadId,
  };
  const stopCalls: unknown[] = [];
  configureOrchestrationTransport(orchestrationTestClient(async <T,>(method: string, path: string) => {
    expect(method).toBe("GET");
    expect(path).toBe("/api/crons");
    return [] as T;
  }));
  const { __setInvokeForTest, __setListenForTest } = await import("../../lib/bridge");
  __setListenForTest(async () => () => undefined);
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
    if (command === "agent_runtime_stop_background_process") {
      stopCalls.push(args);
      const result: BackgroundStopResult = status === "stopped"
        ? { status, snapshot: snapshot([]) }
        : { status, reason: "attributionUnavailable" };
      return result as T;
    }
    throw new Error(`unexpected invoke: ${command}`);
  });
  setAgentDescriptors([{ id: "codex", agent_runtime: { backgroundProcesses: true } }] as ProviderDescriptor[]);
  const view = harness([terminalMessage], vi.fn(), undefined, [process]);
  document.body.append(view.host);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await act(async () => { view.render(); });
    await act(async () => { await Promise.resolve(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    const linked = view.host.querySelector('[role="group"][aria-label="Linked to this tab"]');
    const bubble = view.host.querySelector<HTMLButtonElement>('button[aria-label="Background process · build.mjs"]');
    expect(linked).not.toBeNull();
    expect(bubble?.closest('[role="group"][aria-label="Linked to this tab"]')).toBe(linked);
    await act(async () => { bubble?.click(); });
    const panel = view.host.querySelector<HTMLElement>('[role="group"][aria-label="Background work"]');
    expect(panel).not.toBeNull();
    const panelStyle = window.getComputedStyle(panel!);
    expect(panelStyle.overflowY).toBe("auto");
    expect(panelStyle.overscrollBehaviorY).toBe("contain");
    expect(panelStyle.touchAction).toBe("pan-y");
    expect(panel?.tabIndex).toBe(0);
    expect(panel?.querySelector("code,pre")).toBeNull();
    expect(panel?.querySelector(".ct-work-state__dot")).toBeNull();
    expect(view.host.querySelector('button[aria-label="Choose fixture model"]')).not.toBeNull();
    expect(view.host.querySelector('[data-testid="agent-state"]')?.textContent).not.toContain(process.command);
    const details = panel!.querySelector<HTMLButtonElement>('button[aria-label="Details for build.mjs"]')!;
    expect(details).not.toBeNull();
    await act(async () => details.click());
    expect(details.getAttribute("aria-expanded")).toBe("true");
    expect(panel?.querySelector('[role="region"] code')?.textContent).toBe(process.command);
    expect(panel?.querySelector('[role="region"] pre')?.textContent).toBe("build output");
    await act(async () => details.click());
    expect(panel?.querySelector('[role="region"]')).toBeNull();
    const stop = panel?.querySelector<HTMLButtonElement>('button[aria-label="Stop build.mjs"]');
    expect(stop).not.toBeNull();
    await act(async () => { stop?.click(); stop?.click(); });
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0]).toMatchObject({ tabId: "tab-a", request: { ...authority, threadId: "root", processId: "process-1" } });
    await act(async () => view.setProcesses([]));
    expect(view.host.querySelector('button[aria-label="Background process · build.mjs"]')).toBeNull();
    const result = view.host.querySelector('[role="alert"][aria-label="Background stop unconfirmed"]');
    if (status === "degraded") {
      expect(result?.textContent).toContain("Could not identify the OS processes for build.mjs.");
      await act(async () => result?.querySelector("button")?.click());
      expect(view.host.querySelector('[role="alert"][aria-label="Background stop unconfirmed"]')).toBeNull();
    } else {
      expect(result).toBeNull();
    }
  } finally {
    await act(async () => view.root.unmount());
    vi.useRealTimers();
    view.host.remove();
  }
});

it("omits a short-lived terminal chip and reveals one that remains in the roster", async () => {
  configureOrchestrationTransport(orchestrationTestClient(async <T,>() => [] as T));
  setAgentDescriptors([{ id: "codex", agent_runtime: { backgroundProcesses: true } }] as ProviderDescriptor[]);
  const process = { threadId: "root", processId: "burst", itemId: "terminal", command: "echo fixture", cwd: "C:/work", osPid: null };
  const view = harness([], vi.fn(), undefined, [process]);
  const chip = () => view.host.querySelector('button[aria-label^="Background process"]');
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await act(async () => view.render());
    await act(async () => { await vi.advanceTimersByTimeAsync(4_900); });
    expect(chip()).toBeNull();
    await act(async () => view.setProcesses([]));
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(chip()).toBeNull();
    await act(async () => view.setProcesses([{ ...process, processId: "persistent" }]));
    await act(async () => { await vi.advanceTimersByTimeAsync(4_900); });
    expect(chip()).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(chip()).not.toBeNull();
    await act(async () => view.setProcesses([]));
    expect(chip()).toBeNull();
    await act(async () => view.setProcesses([{ ...process, processId: "replacement" }]));
    expect(chip()).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(4_999); });
    expect(chip()).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(chip()).not.toBeNull();
  } finally {
    await act(async () => view.root.unmount());
    vi.useRealTimers();
  }
});

it("counts provider-declared subagents in the shared bubble and inspects every child", async () => {
  const message = fixtureMessage("agent-item", {
    agent_id: "child-thread", agent_call_id: "call-1", agent_parent_thread_id: "root", agent_ordinal: 1,
    agent_state: "running", agent_description: "Inspect the launch path", agent_model: "model-x", agent_reasoning_effort: "high", agent_binding_nonce:authority.bindingNonce, agent_runtime_epoch:authority.epoch,
  });
  const inspect = vi.fn();
  configureOrchestrationTransport(orchestrationTestClient(async <T,>() => [] as T));
  setAgentDescriptors([{ id: "codex", supports_subagent_visibility: false }] as ProviderDescriptor[]);
  const hidden = harness([message], inspect);
  try {
    await act(async () => { hidden.render(); });
    expect(hidden.host.querySelector('[aria-label="Background work"]')).toBeNull();
  } finally {
    await act(async () => hidden.root.unmount());
  }

  setAgentDescriptors([{ id: "codex", display_name: "Fixture Harness", supports_subagent_visibility: true }] as ProviderDescriptor[]);
  const messages = [message, ...[2, 3, 4].map(index => fixtureMessage(`agent-${index}`, { ...message.toolInput as Record<string, unknown>, agent_id: `child-${index}`, agent_call_id: `call-${index}`, agent_description: `Task ${index}`, agent_state: "unknown" }))];
  const shown = harness(messages, inspect);
  try {
    await act(async () => { shown.render(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    const linked = shown.host.querySelector('[role="group"][aria-label="Linked to this tab"]');
    const bubble = linked?.querySelector<HTMLButtonElement>('button[aria-label="Sub-agent · Inspect the launch path"]');
    expect(bubble).not.toBeNull();
    expect(shown.host.querySelectorAll('button[aria-label^="Open transcript for "]')).toHaveLength(0);
    await act(async () => { bubble?.click(); });
    const panel = shown.host.querySelector('[role="group"][aria-label="Background work"]');
    const list = panel?.querySelector('ul[aria-label="Subagents"]');
    const rows = Array.from(list?.querySelectorAll("li.ct-bg-row") ?? []);
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      const trigger = row.querySelector<HTMLButtonElement>('button[aria-label^="Details for "]')!;
      await act(async () => { trigger.click(); });
      // Single-row accordion: at most one detail region open at a time.
      expect(panel?.querySelectorAll('[role="region"]')).toHaveLength(1);
      const transcript = row.querySelector<HTMLButtonElement>('button[aria-label^="Open transcript for "]')!;
      expect(transcript).not.toBeNull();
      expect(transcript.getAttribute("aria-label")).toContain("Sub-agent of Fixture Harness");
      expect(transcript.disabled).toBe(false);
      await act(async () => { transcript.click(); });
    }
    expect(inspect.mock.calls).toEqual([["child-thread"], ["child-2"], ["child-3"], ["child-4"]]);
    await act(async () => { bubble?.click(); });
    expect(shown.host.querySelector('[aria-label="Subagents"]')).toBeNull();
  } finally {
    await act(async () => shown.root.unmount());
  }
});

it("keeps mixed background work distinct from provider sub-agents", async () => {
  const process = { threadId: "root", processId: "process-mixed", itemId: "mixed-terminal", command: "node mixed.mjs", cwd: "C:/work", osPid: 43 };
  const command: NormalizedChatMessage = { id: process.itemId, type: "tool_call", toolKind: "command", toolStatus: "running", content: "", timestamp: new Date(Date.now() - 20_000).toISOString(), sourceSessionId: "root" };
  const child = fixtureMessage("mixed-agent", { agent_id: "mixed-child", agent_parent_thread_id: "root", agent_state: "unknown", agent_description: "Child task" });
  configureOrchestrationTransport(orchestrationTestClient(async <T,>() => [] as T));
  setAgentDescriptors([{ id: "codex", display_name: "Fixture Harness", supports_subagent_visibility: true, agent_runtime: { backgroundProcesses: true } }] as ProviderDescriptor[]);
  const inspect = vi.fn();
  const view = harness([command, child], inspect, undefined, [process]);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await act(async () => { view.render(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    const bubble = view.host.querySelector<HTMLButtonElement>('button[aria-label="Background process · mixed.mjs"]');
    expect(bubble).not.toBeNull();
    expect(bubble!.title).toContain("Background process · mixed.mjs");
    await act(async () => { bubble!.click(); });
    const panel = view.host.querySelector('[role="group"][aria-label="Background work"]');
    expect(panel?.querySelector('button[aria-label="Details for mixed.mjs"]')).not.toBeNull();
    expect(panel?.querySelector('[role="separator"].ct-bg-divider')).not.toBeNull();
    const childDetails = panel?.querySelector<HTMLButtonElement>('button[aria-label="Details for Child task"]');
    expect(childDetails).not.toBeNull();
    await act(async () => { childDetails!.click(); });
    const transcript = panel?.querySelector<HTMLButtonElement>('button[aria-label="Open transcript for Child task, Sub-agent of Fixture Harness"]');
    expect(transcript).not.toBeNull();
    await act(async () => { transcript!.click(); });
    expect(inspect).toHaveBeenCalledExactlyOnceWith("mixed-child");
  } finally {
    await act(async () => view.root.unmount());
    vi.useRealTimers();
  }
});

it("shows Outcome unknown chip with zero running count and lets user remove unknown rows", async () => {
  configureOrchestrationTransport(orchestrationTestClient(async <T,>() => [] as T));
  setAgentDescriptors([{ id: "codex", display_name: "Fixture Harness" }] as ProviderDescriptor[]);
  const view = harness([], vi.fn(), { running: {}, unknown: { dropped: "Dropped task" }, ended: { completed: "Ended task" }, kinds: { bm76h90j0: "subagent", a2: "subagent", dropped: "subagent" } });
  try {
    await act(async () => { view.render(); });
    expect(view.host.querySelector('button[aria-label^="0 background work"]')).toBeNull();
    const chip = view.host.querySelector<HTMLButtonElement>('button[aria-label="Background work, outcome unknown"]');
    expect(chip).not.toBeNull();
    expect(chip?.textContent).toContain("Outcome unknown");
    await act(async () => { chip!.click(); });
    const panel = view.host.querySelector<HTMLElement>('[role="group"][aria-label="Background work"]')!;
    expect(panel.textContent).not.toContain("Ended task");
    expect(panel.querySelector('button[aria-label^="Stop "]')).toBeNull();
    const details = panel.querySelector<HTMLButtonElement>('button[aria-label="Details for Dropped task"]')!;
    await act(async () => { details.click(); });
    const remove = Array.from(panel.querySelectorAll("button")).find(btn => btn.textContent === "Remove from list");
    expect(remove).toBeDefined();
    await act(async () => { remove!.click(); });
    expect(view.host.querySelector('button[aria-label="Background work, outcome unknown"]')).toBeNull();
  } finally {
    await act(async () => view.root.unmount());
  }
});

it("renders each live task in a flat Iris row without decorative dots and with readable names", async () => {
  configureOrchestrationTransport(orchestrationTestClient(async <T,>() => [] as T));
  setAgentDescriptors([{ id: "codex", display_name: "Fixture Harness" }] as ProviderDescriptor[]);
  const view = harness([], vi.fn(), { running: { bm76h90j0: "", a2: "Run the release gate" }, unknown: { dropped: "Dropped task" }, ended: { completed: "Ended task" }, kinds: { bm76h90j0: "subagent", a2: "subagent", dropped: "subagent" } });
  try {
    await act(async () => { view.render(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    const chip = view.host.querySelector<HTMLButtonElement>('button[aria-label="2 sub-agents"]');
    expect(chip).not.toBeNull();
    await act(async () => { chip!.click(); });
    const panel = view.host.querySelector<HTMLElement>('[role="group"][aria-label="Background work"]')!;
    expect(panel.querySelector(".ct-work-state__dot")).toBeNull();
    const states = Array.from(panel.querySelectorAll<HTMLElement>(".ct-bg-row__state"));
    expect(states.map((node) => node.getAttribute("data-state"))).toEqual(["running", "running", "unknown"]);
    const internal = panel.querySelector<HTMLButtonElement>('button[aria-label="Details for Sub-agent 1"]')!;
    expect(internal).not.toBeNull();
    expect(internal.textContent).not.toContain("bm76h90j0");
    expect(internal.getAttribute("aria-description")).toContain("Sub-agent 1, running");
    expect(internal.getAttribute("aria-description")).toContain("id bm76h90j0");
    expect(panel.textContent).toContain("Run the release gate");
    expect(panel.querySelector('.ct-bg-row__state[data-state="unknown"]')?.textContent).toBe("outcome unknown");
    expect(panel.textContent).not.toContain("Ended task");
  } finally {
    await act(async () => view.root.unmount());
  }
});

it("surfaces OS-observed runtime background commands above the composer on an idle turn without protocol capability and clears on completion", async () => {
  configureOrchestrationTransport(orchestrationTestClient(async <T,>() => [] as T));
  setAgentDescriptors([{ id: "fixture-runtime", display_name: "Fixture Runtime", agent_runtime: {} }] as ProviderDescriptor[]);
  const process = {
    threadId: authority.rootThreadId,
    processId: "os:5000:100",
    itemId: "os-bg:5000:100",
    command: "cargo nextest run -p codeterm-service-core",
    cwd: "/work",
    osPid: 5000,
  };
  const view = harness([], vi.fn(), undefined, [process]);
  try {
    await act(async () => view.render());
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    const linked = view.host.querySelector('[role="group"][aria-label="Linked to this tab"]');
    const bubble = linked?.querySelector<HTMLButtonElement>('button[aria-label^="Background process ·"]');
    expect(bubble).not.toBeNull();
    await act(async () => bubble!.click());
    const panel = view.host.querySelector<HTMLElement>('[role="group"][aria-label="Background work"]');
    expect(panel).not.toBeNull();
    const details = panel?.querySelector<HTMLButtonElement>('button[aria-label^="Details for "]');
    expect(details).not.toBeNull();
    await act(async () => details!.click());
    expect(panel?.querySelector("code")?.textContent).toBe(process.command);
    await act(async () => view.setProcesses([]));
    expect(view.host.querySelector('button[aria-label^="Background process ·"]')).toBeNull();
  } finally {
    await act(async () => view.root.unmount());
  }
});

it("renders one grouped card with helper badge, flat process list, stopping state, and +N more overflow", async () => {
  configureOrchestrationTransport(orchestrationTestClient(async <T,>() => [] as T));
  setAgentDescriptors([{ id: "fixture-runtime", display_name: "Fixture Runtime", agent_runtime: {} }] as ProviderDescriptor[]);
  let resolveStop!: (value: BackgroundStopResult) => void;
  const { __setInvokeForTest } = await import("../../lib/bridge");
  __setInvokeForTest(async <T,>(command: string) => {
    if (command === "agent_runtime_stop_background_process") {
      return await new Promise<BackgroundStopResult>((resolve) => { resolveStop = resolve; }) as T;
    }
    throw new Error(`unexpected invoke: ${command}`);
  });
  const grouped = {
    threadId: authority.rootThreadId,
    processId: "os:41208:50",
    itemId: "os-bg:41208:50",
    command: "bash scripts/build.sh check 2>&1 | tee -a /tmp/build-check.log",
    cwd: "/repo",
    osPid: 41208,
    children: [
      { command: "bash scripts/build.sh check", osPid: 41231 },
      { command: "tee -a /tmp/build-check.log", osPid: 41209 },
      { command: "sccache", osPid: 40977 },
    ],
  };
  const view = harness([], vi.fn(), undefined, [grouped]);
  try {
    await act(async () => view.render());
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    const chip = view.host.querySelector<HTMLButtonElement>('button[aria-label="Background process · build.sh check"]');
    expect(chip).not.toBeNull();
    await act(async () => chip!.click());
    let panel = view.host.querySelector<HTMLElement>('[role="group"][aria-label="Background work"]')!;
    const cards = panel.querySelectorAll('li.ct-bg-row[data-kind="terminal"]');
    expect(cards).toHaveLength(1);
    const title = panel.querySelector(".ct-bg-row__name");
    expect(title?.textContent).toBe("build.sh check");
    const badge = panel.querySelector<HTMLElement>('.ct-work-bubble__ordinal[aria-label="3 helper processes"]');
    expect(badge?.textContent).toBe("+3");
    const stopBtn = panel.querySelector<HTMLButtonElement>('button[aria-label="Stop build.sh check and 3 helpers"]')!;
    expect(stopBtn).not.toBeNull();
    const chevron = panel.querySelector<HTMLButtonElement>('button[aria-label="Details for build.sh check"]')!;
    await act(async () => chevron.click());
    const rows = Array.from(panel.querySelectorAll("li.ct-background-command__proc"));
    expect(rows).toHaveLength(4);
    expect(rows[0].textContent).toContain("pid 41208");
    expect(rows[1].textContent).toContain("helper · pid 41231");
    expect(rows[2].textContent).toContain("helper · pid 41209");
    expect(rows[3].textContent).toContain("helper · pid 40977");
    expect(panel.textContent).toContain("Stop ends all 4");

    // Clicking Stop enters muted stopping state and disables stop without spinner.
    await act(async () => { stopBtn.click(); });
    expect(panel.querySelector('.ct-bg-row__state[data-state="stopping"]')?.textContent).toBe("stopping…");
    expect(stopBtn.disabled).toBe(true);
    await act(async () => { resolveStop({ status: "stopped", snapshot: snapshot([]) }); });
    await act(async () => view.setProcesses([]));

    // >6 processes caps the visible list at 6 rows plus a "+2 more" overflow row, and 2 groups show "2 background processes".
    const manyHelpers = {
      ...grouped,
      children: Array.from({ length: 7 }, (_, index) => ({ command: `rustc --crate-${index}`, osPid: 42000 + index })),
    };
    const secondGroup = {
      threadId: authority.rootThreadId,
      processId: "os:50000:60",
      itemId: "os-bg:50000:60",
      command: "pnpm dev",
      cwd: "/repo",
      osPid: 50000,
    };
    await act(async () => view.setProcesses([manyHelpers, secondGroup]));
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(view.host.querySelector('button[aria-label="2 background processes"]')).not.toBeNull();
    panel = view.host.querySelector<HTMLElement>('[role="group"][aria-label="Background work"]')!;
    const replacementDetails = panel.querySelector<HTMLButtonElement>('button[aria-label="Details for build.sh check"]');
    expect(replacementDetails).not.toBeNull();
    await act(async () => replacementDetails!.click());
    expect(panel.querySelector(".ct-background-command__proc--more")?.textContent).toBe("+2 more");

    // Unknown shell item riding beside a live command explains restart uncertainty and offers removal.
    await act(async () => view.setProviderRoster({
      running: {}, unknown: { "stale-shell": "cargo check" }, ended: {}, kinds: { "stale-shell": "shell" },
      overflow: false, history_incomplete: false, history_initialized: true,
    }));
    const staleChevron = panel.querySelector<HTMLButtonElement>('button[aria-label="Details for cargo check"]')!;
    expect(staleChevron).not.toBeNull();
    await act(async () => staleChevron.click());
    expect(panel.textContent).toContain("The agent restarted while this was running.");
  } finally {
    await act(async () => view.root.unmount());
    __setInvokeForTest(null);
  }
});

it("labels provider shell cards from roster commands and uses a neutral label instead of raw task ids", async () => {
  configureOrchestrationTransport(orchestrationTestClient(async <T,>() => [] as T));
  setAgentDescriptors([{ id: "fixture-provider", display_name: "Fixture Provider" }] as ProviderDescriptor[]);
  const view = harness([], vi.fn(), {
    running: { "opaque-raw-1": "sleep 900", "opaque-raw-2": "node -e 'setInterval(() => {}, 60000)'" },
    kinds: { "opaque-raw-1": "shell", "opaque-raw-2": "shell" },
  });
  try {
    await act(async () => view.render());
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    const chip = view.host.querySelector<HTMLButtonElement>('button[aria-label="2 background processes"]')!;
    expect(chip).not.toBeNull();
    await act(async () => chip.click());
    let panel = view.host.querySelector<HTMLElement>('[role="group"][aria-label="Background work"]')!;
    const titles = Array.from(panel.querySelectorAll(".ct-bg-row__name")).map(node => node.textContent);
    expect(titles).toEqual(["sleep 900", "node"]);
    expect(panel.textContent).not.toContain("opaque-raw-1");
    expect(panel.textContent).not.toContain("opaque-raw-2");
    await act(async () => panel.querySelector<HTMLButtonElement>('button[aria-label="Details for node"]')!.click());
    expect(panel.querySelector("code")?.textContent).toBe("node -e 'setInterval(() => {}, 60000)'");

    // When no command is known, show a neutral label (never the raw task id).
    await act(async () => view.setProviderRoster({
      running: { "opaque-raw-unlabelled": "" },
      unknown: {},
      ended: {},
      kinds: { "opaque-raw-unlabelled": "shell" },
      overflow: false,
      history_incomplete: false,
      history_initialized: true,
    }));
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    panel = view.host.querySelector<HTMLElement>('[role="group"][aria-label="Background work"]')!;
    const neutralChip = view.host.querySelector<HTMLButtonElement>('button[aria-label="Background process"]');
    expect(neutralChip).not.toBeNull();
    expect(view.host.textContent).not.toContain("opaque-raw-unlabelled");
    expect(panel.querySelector(".ct-bg-row__name")?.textContent).toBe("Background process");
  } finally {
    await act(async () => view.root.unmount());
  }
});

it("keeps short churn hidden next to an eligible job, reconciles elapsed time on return, and keeps Delayed independent", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-17T12:00:00.000Z"));
  configureOrchestrationTransport(orchestrationTestClient(async <T,>() => [] as T));
  setAgentDescriptors([{ id: "codex", agent_runtime: { backgroundProcesses: true } }] as ProviderDescriptor[]);
  const longProc = { threadId: "root", processId: "p-long", itemId: "i-long", command: "node long.mjs", cwd: "/work", osPid: 101 };
  const shortProc = { threadId: "root", processId: "p-short", itemId: "i-short", command: "echo quick", cwd: "/work", osPid: 102 };
  const returnProc = { threadId: "root", processId: "p-return", itemId: "i-return", command: "node return.mjs", cwd: "/work", osPid: 103 };
  let state = {
    workspaces: [],
    tabs: { "tab-a": { title: "FixtureAgent", agent_type: "codex", agent_session_id: authority.rootThreadId, session_binding_nonce: authority.bindingNonce, agent_runtime_state: { state: "loaded", epoch: authority.epoch, backgroundProcesses: snapshot([longProc]) } } },
    teams: [], active_workspace_id: null, focused_tab_id: null, notifications: [], tabStatuses: {}, toasts: [], activeTabIds: {}, generation: 0, pendingCloses: [],
  } as unknown as ExtendedState;
  const store = createMuxStateStore(() => state);
  const host = document.createElement("div");
  const root = createRoot(host);
  const delayed = [{
    id: "d-1",
    tabId: "tab-a",
    text: "Follow up later",
    scheduledAtMs: Date.now() + 60_000,
    createdAtMs: Date.now(),
    state: "queued" as const,
    sessionChanged: false,
  }];
  const setProcs = (procs: BackgroundProcessSnapshot["processes"]) => {
    state = { ...state, tabs: { "tab-a": { ...state.tabs["tab-a"], agent_runtime_state: { state: "loaded" as const, epoch: authority.epoch, backgroundProcesses: snapshot(procs) } } } };
    store.notify();
  };
  try {
    await act(async () => {
      root.render(
        <MuxStateStoreContext.Provider value={store}>
          <AgentInspectionProvider onInspect={vi.fn()}>
            <ComposerBackgroundWorkProvider tabId="tab-a" messages={[]}>
              <ComposerContextHeader
                tabId="tab-a" workspaceId={null} delayed={delayed} adapter={adapter}
                onEditDelayed={() => undefined} onDeleteDelayed={() => undefined} onScheduleDelayed={() => undefined}
              />
            </ComposerBackgroundWorkProvider>
          </AgentInspectionProvider>
        </MuxStateStoreContext.Provider>,
      );
    });
    // Delayed chip renders immediately in the plan row even while background work is under 5s.
    expect(host.querySelector('button[aria-label="1 delayed message"]')).not.toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(4_900); });
    expect(host.querySelector('button[aria-label^="Background process"]')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(host.querySelector('button[aria-label="Background process · long.mjs"]')).not.toBeNull();

    // Short sibling churning for 4.5s beside an eligible job never counts or flashes.
    await act(async () => setProcs([shortProc, longProc]));
    await act(async () => { await vi.advanceTimersByTimeAsync(4_500); });
    expect(host.querySelector('button[aria-label="Background process · long.mjs"]')).not.toBeNull();
    expect(host.querySelector('button[aria-label="2 background processes"]')).toBeNull();
    await act(async () => setProcs([longProc]));
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(host.querySelector('button[aria-label="Background process · long.mjs"]')).not.toBeNull();

    // Returning to the tab reconciles elapsed time against Date.now() immediately via visibilitychange.
    await act(async () => setProcs([longProc, returnProc]));
    expect(host.querySelector('button[aria-label="2 background processes"]')).toBeNull();
    vi.setSystemTime(Date.now() + 6_000);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(host.querySelector('button[aria-label="2 background processes"]')).not.toBeNull();
    expect(host.querySelector('button[aria-label="1 delayed message"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});

it("stops one native Claude task explicitly, shows separate counts, jumps to chat source with reduced motion, and surfaces refusals", async () => {
  configureOrchestrationTransport(orchestrationTestClient(async <T,>() => [] as T));
  setAgentDescriptors([{ id: "claude", display_name: "Claude", supports_subagent_visibility: true }] as ProviderDescriptor[]);
  const nowMs = Date.now();
  const claudeMessages: NormalizedChatMessage[] = [
    {
      id: "bg:task:task-sh-1",
      type: "custom",
      content: "",
      timestamp: new Date(nowMs - 10_000).toISOString(),
      sourceSessionId: "root",
      toolName: "background_task",
      toolInput: {
        background_task_id: "task-sh-1",
        background_native_task_id: "task-sh-1",
        background_run_token: "bg_host1_2_1",
        background_handle_generation: 2,
        background_tool_use_id: "toolu_sh1",
        background_kind: "shell",
        background_status: "running",
        background_is_backgrounded: true,
        background_command: "npm run test:watch",
        background_progress: "14/20 passing",
        background_can_stop: true,
        background_started_at_ms: nowMs - 10_000,
        background_binding_nonce: authority.bindingNonce,
        background_runtime_epoch: authority.epoch,
      },
    },
    {
      id: "bg:task:task-ag-1",
      type: "custom",
      content: "",
      timestamp: new Date(nowMs - 8_000).toISOString(),
      sourceSessionId: "root",
      toolName: "background_task",
      toolInput: {
        background_task_id: "task-ag-1",
        background_native_task_id: "task-ag-1",
        background_run_token: "bg_host1_2_2",
        background_handle_generation: 2,
        background_agent_id: "agent-abc",
        background_tool_use_id: "toolu_ag1",
        background_kind: "subagent",
        background_status: "running",
        background_is_backgrounded: true,
        background_description: "Audit auth flow",
        background_recent_steps: ["Reading src/auth.ts"],
        background_can_stop: true,
        background_started_at_ms: nowMs - 8_000,
        background_binding_nonce: authority.bindingNonce,
        background_runtime_epoch: authority.epoch,
      },
    },
  ];

  const stopCalls: unknown[] = [];
  let rejectMessage: string | null = null;
  let deferredStopReject: ((err: Error) => void) | null = null;
  let deferNextStop = false;
  const { __setInvokeForTest } = await import("../../lib/bridge");
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
    if (command === "agent_provider_ask_stop_background_work") {
      stopCalls.push(args);
      if (deferNextStop) {
        deferNextStop = false;
        return await new Promise<T>((_resolve, reject) => {
          deferredStopReject = reject;
        });
      }
      if (rejectMessage) throw new Error(rejectMessage);
      return "written" as T;
    }
    if (command === "agent_provider_background_output") {
      return { data: "14 passing" } as T;
    }
    throw new Error(`unexpected invoke: ${command}`);
  });

  const state = {
    workspaces: [],
    tabs: { "tab-a": { title: "ClaudeTab", agent_type: "claude", agent_session_id: authority.rootThreadId, session_binding_nonce: authority.bindingNonce, agent_runtime_state: { state: "loaded", epoch: authority.epoch } } },
    teams: [], active_workspace_id: null, focused_tab_id: null, notifications: [], tabStatuses: {}, toasts: [], activeTabIds: {}, generation: 0, pendingCloses: [],
  } as unknown as ExtendedState;
  const store = createMuxStateStore(() => state);
  const host = document.createElement("div");
  const root = createRoot(host);
  const scrollIntoView = vi.fn();
  const prevCss = (globalThis as { CSS?: { escape?: (s: string) => string } }).CSS;
  if (!prevCss?.escape) {
    (globalThis as { CSS?: { escape: (s: string) => string } }).CSS = { escape: (s: string) => s };
  }
  const prevMatchMedia = window.matchMedia;
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === "(prefers-reduced-motion: reduce)",
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
  const renderScene = (msgs: NormalizedChatMessage[]) => root.render(
    <div data-testid="tab-session-chat">
      <div data-testid="tab-session-chat-messages">
        <div data-message-id="toolu_sh1" ref={(node) => { if (node) node.scrollIntoView = scrollIntoView; }} />
      </div>
      <MuxStateStoreContext.Provider value={store}>
        <AgentInspectionProvider onInspect={vi.fn()}>
          <ComposerBackgroundWorkProvider tabId="tab-a" messages={msgs}>
            <ComposerContextHeader
              tabId="tab-a" workspaceId={null} delayed={[]} adapter={adapter}
              onEditDelayed={() => undefined} onDeleteDelayed={() => undefined} onScheduleDelayed={() => undefined}
            />
          </ComposerBackgroundWorkProvider>
        </AgentInspectionProvider>
      </MuxStateStoreContext.Provider>
    </div>,
  );
  const withShellFlags = (flags: Record<string, unknown>): NormalizedChatMessage[] => [
    { ...claudeMessages[0], toolInput: { ...(claudeMessages[0].toolInput as Record<string, unknown>), ...flags } },
    claudeMessages[1],
  ];
  try {
    await act(async () => renderScene(claudeMessages));
    const chip = host.querySelector<HTMLButtonElement>('button[aria-label="1 background command, 1 sub-agent"]');
    expect(chip).not.toBeNull();
    expect(chip?.querySelectorAll(".ct-bg-chip__pair")).toHaveLength(2);
    await act(async () => chip!.click());
    const panel = host.querySelector<HTMLElement>('[role="group"][aria-label="Background work"]')!;
    expect(panel.querySelector('ul[aria-label="Background commands"]')).not.toBeNull();
    expect(panel.querySelector('ul[aria-label="Subagents"]')).not.toBeNull();

    // Expand command row and verify Show in chat jumps with behavior: auto under reduced motion.
    await act(async () => panel.querySelector<HTMLButtonElement>('button[aria-label="Details for npm run"]')!.click());
    const showInChat = Array.from(panel.querySelectorAll("button")).find(btn => btn.textContent === "Show in chat");
    expect(showInChat).toBeDefined();
    await act(async () => showInChat!.click());
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "center", behavior: "auto" });

    // Stop only the shell task by its exact native task_id + runToken + handleGeneration; sibling stays untouched.
    const stopShell = panel.querySelector<HTMLButtonElement>('button[aria-label="Stop npm run"]')!;
    await act(async () => stopShell.click());
    expect(stopCalls).toEqual([
      {
        tabId: "tab-a",
        request: {
          sessionId: "root",
          bindingNonce: "nonce",
          taskId: "task-sh-1",
          runToken: "bg_host1_2_1",
          handleGeneration: 2,
        },
      },
    ]);

    // Proven SDK refusal after prior stopping state transitions immediately to amber "stop not confirmed" +
    // muted safe reason (no red alert box), re-enables Stop for explicit manual retry once host clears stopping,
    // and removes retry control once outcome is uncertain.
    deferNextStop = true;
    await act(async () => {
      panel.querySelector<HTMLButtonElement>('button[aria-label="Stop npm run"]')!.click();
    });
    await act(async () => renderScene(withShellFlags({ background_stopping: true, background_can_stop: false })));
    expect(panel.querySelector('.ct-bg-row__state[data-state="stopping"]')?.textContent).toBe("stopping…");
    expect(panel.querySelector<HTMLButtonElement>('button[aria-label="Stop npm run"]')?.disabled).toBe(true);
    await act(async () => {
      deferredStopReject!(new Error("Stop task request was refused by the live runtime: Task busy"));
    });
    expect(panel.querySelector('.ct-bg-row__state[data-state="unconfirmed"]')?.textContent).toBe("stop not confirmed");
    expect(panel.querySelector('[role="alert"]')).toBeNull();
    expect(panel.querySelector('[role="region"] [role="status"]')?.textContent).toBe("Stop refused: Task busy.");
    await act(async () => renderScene(withShellFlags({ background_stopping: false, background_can_stop: true })));
    const retryBtn = panel.querySelector<HTMLButtonElement>('button[aria-label="Stop npm run"]');
    expect(retryBtn).not.toBeNull();
    expect(retryBtn?.disabled).toBe(false);
    expect(panel.querySelector('button[aria-label="Stop Audit auth flow"]')).not.toBeNull();

    // Generic / timeout failure removes retry control while preserving sibling.
    rejectMessage = "Stop task request timed out; outcome is unconfirmed";
    await act(async () => retryBtn!.click());
    await act(async () => renderScene(withShellFlags({ background_stopping: false, background_stop_unconfirmed: true, background_can_stop: false })));
    expect(panel.querySelector('button[aria-label="Stop npm run"]')).toBeNull();
    expect(panel.querySelector('[role="region"] [role="status"]')?.textContent).toContain("Stop could not be confirmed.");
    expect(panel.querySelector('button[aria-label="Stop Audit auth flow"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    window.matchMedia = prevMatchMedia;
    if (!prevCss?.escape) {
      (globalThis as { CSS?: unknown }).CSS = prevCss;
    }
    __setInvokeForTest(null);
  }
});

it("isolates ExpandedOutputPreview across same-id replacement and replaces longer fetched output with a shorter newer tail", async () => {
  configureOrchestrationTransport(orchestrationTestClient(async <T,>() => [] as T));
  setAgentDescriptors([{ id: "claude", display_name: "Claude", supports_subagent_visibility: true }] as ProviderDescriptor[]);
  const nowMs = Date.now();
  const makeShellMsg = (runToken: string, outputTail?: string, outputSeq?: number): NormalizedChatMessage => ({
    id: "bg:task:task-same",
    type: "custom",
    content: "",
    timestamp: new Date(nowMs - 10_000).toISOString(),
    sourceSessionId: "root",
    toolName: "background_task",
    toolInput: {
      background_task_id: "task-same",
      background_native_task_id: "task-same",
      background_run_token: runToken,
      background_handle_generation: 2,
      background_kind: "shell",
      background_status: "running",
      background_is_backgrounded: true,
      background_command: "node watch.mjs",
      background_can_stop: true,
      background_started_at_ms: nowMs - 10_000,
      background_binding_nonce: authority.bindingNonce,
      background_runtime_epoch: authority.epoch,
      ...(outputTail !== undefined ? { background_output_tail: outputTail } : {}),
      ...(outputSeq !== undefined ? { background_output_seq: outputSeq } : {}),
    },
  });

  let resolveRunAOutput!: (v: { data: string; media_type: string }) => void;
  const outputCalls: Array<{ runToken?: string }> = [];
  const { __setInvokeForTest } = await import("../../lib/bridge");
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
    if (command === "agent_provider_background_output") {
      const req = args?.request as { runToken?: string };
      outputCalls.push({ runToken: req?.runToken });
      if (req?.runToken === "bg_host1_2_A") {
        return await new Promise<{ data: string; media_type: string }>((resolve) => {
          resolveRunAOutput = resolve;
        }) as unknown as T;
      }
      return { data: "very long initial output for run B exceeding short tail", media_type: "text/plain" } as T;
    }
    throw new Error(`unexpected invoke: ${command}`);
  });

  const state = {
    workspaces: [],
    tabs: { "tab-a": { title: "ClaudeTab", agent_type: "claude", agent_session_id: authority.rootThreadId, session_binding_nonce: authority.bindingNonce, agent_runtime_state: { state: "loaded", epoch: authority.epoch } } },
    teams: [], active_workspace_id: null, focused_tab_id: null, notifications: [], tabStatuses: {}, toasts: [], activeTabIds: {}, generation: 0, pendingCloses: [],
  } as unknown as ExtendedState;
  const store = createMuxStateStore(() => state);
  const host = document.createElement("div");
  const root = createRoot(host);
  const renderWith = (msgs: NormalizedChatMessage[]) => root.render(
    <MuxStateStoreContext.Provider value={store}>
      <AgentInspectionProvider onInspect={vi.fn()}>
        <ComposerBackgroundWorkProvider tabId="tab-a" messages={msgs}>
          <ComposerContextHeader
            tabId="tab-a" workspaceId={null} delayed={[]} adapter={adapter}
            onEditDelayed={() => undefined} onDeleteDelayed={() => undefined} onScheduleDelayed={() => undefined}
          />
        </ComposerBackgroundWorkProvider>
      </AgentInspectionProvider>
    </MuxStateStoreContext.Provider>,
  );

  try {
    await act(async () => renderWith([makeShellMsg("bg_host1_2_A")]));
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Background process · watch.mjs"]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Details for watch.mjs"]')!.click());
    expect(outputCalls).toEqual([{ runToken: "bg_host1_2_A" }]);

    // Replace Run A with Run B (same task_id, new runToken) while Run A's output fetch is still pending.
    await act(async () => renderWith([makeShellMsg("bg_host1_2_B")]));
    // Run A's detail region collapses automatically on replacement; late Run A output cannot leak.
    expect(host.querySelector('[role="region"]')).toBeNull();
    await act(async () => { resolveRunAOutput({ data: "stale-A-output", media_type: "text/plain" }); });
    expect(host.textContent).not.toContain("stale-A-output");

    // Expand Run B -> fetches Run B's long output, then a shorter newer live tail (higher outputSeq) replaces it.
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Details for watch.mjs"]')!.click());
    expect(host.querySelector("pre")?.textContent).toBe("very long initial output for run B exceeding short tail");
    await act(async () => renderWith([makeShellMsg("bg_host1_2_B", "short tail", 2)]));
    expect(host.querySelector("pre")?.textContent).toBe("short tail");
  } finally {
    await act(async () => root.unmount());
    __setInvokeForTest(null);
  }
});
