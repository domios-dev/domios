import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RELAY_PROTOCOL_VERSION, type Workspace } from "../../lib/types";
import type { ProviderAccountsSnapshot } from "../../hooks/providerAccountsTypes";

const fixture = vi.hoisted(() => {
  const workspace = {
    id: "workspace", name: "Workspace", tabs: [] as string[], active_tab_id: null, cwd: "/workspace", cwd_missing: false,
  };
  return {
    accounts: { snapshot: null as ProviderAccountsSnapshot | null, selectedAccountId: null as string | null, select: vi.fn(), loading: false, error: null as string | null },
    accountHook: vi.fn(),
    workspace,
    state: { workspaces: [workspace], active_workspace_id: workspace.id, focused_tab_id: "manager",
      tabs: { manager: { id: "manager", role: "Manager", agent_type: "opencode", session_binding_nonce: "manager-nonce" } } },
    actions: {
      createTab: vi.fn(async () => ({ id: "shell-tab-1" })),
      spawnAgentTab: vi.fn(async () => null),
      createOrchestrationPair: vi.fn(async (_input: unknown) => ({ orchestrator_tab_id: "lead-tab" })),
      selectTabByTab: vi.fn(async () => undefined),
      upsertToast: vi.fn(),
      setWorkspaceCwd: vi.fn(async () => ({ warnings: [] })),
    },
    folderDialog: vi.fn(async () => "/relocated"),
    providers: {
      providers: [
        {
          id: "opencode",
          display_name: "OpenCode",
          available_models: [],
          default_model: undefined,
          reasoning_efforts: [],
        },
      ] as never[],
      loading: false,
      refetch: vi.fn(),
    },
    presets: { presets: [{ provider: "opencode", name: "demo", model: "live-model" }], loading: false, error: null },
  };
});
const workspace: Workspace = fixture.workspace;

vi.mock("../../store/multiplexer/hooks", () => ({
  useMuxState: () => fixture.state,
  useMultiplexer: () => fixture.actions,
}));
vi.mock("../../hooks/useAgentProviders", () => ({
  useAgentProviders: () => fixture.providers,
}));
vi.mock("../../hooks/useModelPresets", () => ({ useModelPresets: () => fixture.presets }));
vi.mock("../../hooks/useAccountSelectors", () => ({ useSpawnAccounts: (providerId: string | null, workspaceId: string) => {
  fixture.accountHook(providerId, workspaceId);
  const [explicitAccountId, setExplicit] = useState<string | null>(null);
  const snapshot = fixture.accounts.snapshot;
  return {
    ...fixture.accounts,
    snapshot: snapshot?.providerId === providerId ? snapshot : null,
    selectedAccountId: explicitAccountId ?? fixture.accounts.selectedAccountId,
    explicitAccountId,
    select: (id: string) => { fixture.accounts.select(id); setExplicit(id); },
  };
} }));
vi.mock("../../lib/providerInstallStatus", () => ({
  probeProviderInstallMap: vi.fn(async () => ({})),
}));
vi.mock("../../lib/bridge", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/bridge")>(),
  invoke: vi.fn(async () => undefined),
  listen: vi.fn(async () => () => undefined),
}));

vi.mock("../../lib/nativeBridge", () => ({
  nativeBridge: { dialogs: {} }, nativeFolderDialog: fixture.folderDialog,
}));

import { TransportError } from "../../lib/transportClient";
import { invoke } from "../../lib/bridge";
import { probeProviderInstallMap } from "../../lib/providerInstallStatus";
import { NewSessionPicker } from "./NewSessionPicker";
import * as orchestrationTransport from "../../lib/transport/orchestration";
import { remoteWorkspaceManagementPort } from "../Sidebar/remoteWorkspaceManagement";
import { cloudExecution } from "./cloudExecution";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement;

beforeEach(() => {
  Object.assign(fixture.accounts, { snapshot: null, selectedAccountId: null, loading: false, error: null });
  fixture.accounts.select.mockReset(); fixture.accountHook.mockClear();
  vi.mocked(invoke).mockClear();
  vi.mocked(probeProviderInstallMap).mockReset();
  vi.mocked(probeProviderInstallMap).mockResolvedValue({});
  localStorage.clear();
  localStorage.setItem("codeterm:new-session-choice", JSON.stringify({ mode: "single", providerId: "opencode" }));
  fixture.workspace.cwd_missing = false;
  fixture.actions.upsertToast.mockClear();
  fixture.actions.setWorkspaceCwd.mockReset();
  fixture.actions.setWorkspaceCwd.mockResolvedValue({ warnings: [] });
  fixture.actions.createTab.mockReset();
  fixture.actions.createTab.mockResolvedValue({ id: "shell-tab-1" });
  fixture.actions.spawnAgentTab.mockReset();
  fixture.actions.spawnAgentTab.mockResolvedValue(null);
  fixture.actions.createOrchestrationPair.mockReset();
  fixture.actions.createOrchestrationPair.mockResolvedValue({ orchestrator_tab_id: "lead-tab" });
  fixture.actions.selectTabByTab.mockClear();
  fixture.state.workspaces = [fixture.workspace];
  fixture.providers.providers = [{ id: "opencode", display_name: "OpenCode", available_models: [], reasoning_efforts: [] }] as never[];
  fixture.providers.refetch.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  vi.restoreAllMocks();
  cloudExecution.enabled = true;
  if (root) await act(async () => root!.unmount());
  root = null;
  host.remove();
});

async function renderPicker(props: { onClose?: () => void; section?: "general" | "workspace"; initialProviderId?: string; remotePeerId?: string; remoteWorkspaceId?: string } = {}) {
  await act(async () => {
    root!.render(
      <NewSessionPicker
        workspaceId={workspace.id}
        section={props.section}
        initialProviderId={props.initialProviderId}
        remotePeerId={props.remotePeerId} remoteWorkspaceId={props.remoteWorkspaceId}
        workspaceCwd={workspace.cwd}
        onClose={props.onClose ?? (() => undefined)}
      />,
    );
  });
}

function dialog(): HTMLElement {
  const element = document.body.querySelector<HTMLElement>('[role="dialog"]');
  expect(element).not.toBeNull();
  return element!;
}

function buttonNamed(name: string): HTMLButtonElement | null {
  return Array.from(dialog().querySelectorAll<HTMLButtonElement>("button[aria-label]"))
    .find((button) => {
      const label = button.getAttribute("aria-label") ?? "";
      return label === name || label.startsWith(`${name}:`);
    }) ?? null;
}

async function choose(control: string, option: string) {
  const button = buttonNamed(control);
  expect(button).not.toBeNull();
  await act(async () => {
    button!.dispatchEvent(new window.Event("pointerdown", { bubbles: true, cancelable: true }));
  });
  const item = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemradio"]'))
    .find((element) => {
      const label = element.getAttribute("aria-label") ?? "";
      return label === option || label.startsWith(`${option},`) || element.textContent?.trim() === option;
    });
  expect(item).toBeDefined();
  await act(async () => item!.click());
}

describe("NewSessionPicker modal", () => {
  it("routes a single agent to the selected machine and names the destination before start", async () => {
    vi.mocked(invoke).mockImplementation(async (command) => command === "mesh_peer_workspaces_list" ? [{ id: "peer-project", name: "Peer Project", cwd: "/peer/project" }] as never : command === "mesh_list_peers" ? {
      local_instance_name: "LOCAL",
      paired: [
        { instance_id: "machine-x", instance_name: "BLACKSTAR", online: true, access_level: "full", relay_protocol_version: RELAY_PROTOCOL_VERSION },
        { instance_id: "machine-offline", instance_name: "OFFLINE", online: false, access_level: "full", relay_protocol_version: RELAY_PROTOCOL_VERSION },
      ],
    } as never : undefined as never);
    await renderPicker();
    await choose("Where it runs", "BLACKSTAR");
    expect(dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')!.disabled).toBe(true);
    await choose("Workspace", "Peer Project");
    const confirm = dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')!;
    expect(confirm.textContent).toMatch(/agent/i);
    expect(confirm.textContent).toContain("BLACKSTAR");
    await act(async () => confirm.click());
    const spawn = fixture.actions.spawnAgentTab.mock.calls[0] as unknown as unknown[];
    expect(spawn[2]).toBeUndefined();
    expect(spawn[10]).toBe("machine-x");
    expect(spawn[11]).toBe("peer-project");
  });

  it("keeps the General New session form local without a machine selector", async () => {
    vi.mocked(invoke).mockImplementation(async (command) => command === "mesh_list_peers" ? {
      local_instance_name: "LOCAL",
      paired: [{ instance_id: "machine-x", instance_name: "BLACKSTAR", online: true, access_level: "full", relay_protocol_version: RELAY_PROTOCOL_VERSION }],
    } as never : undefined as never);
    await renderPicker({ section: "general" });
    expect(buttonNamed("Where it runs")).toBeNull();
    const confirm = dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')!;
    expect(confirm.textContent).toBe("Start session");
    await act(async () => confirm.click());
    const spawn = fixture.actions.spawnAgentTab.mock.calls[0] as unknown as unknown[];
    expect(spawn[6]).toBe("fresh_general");
    expect(spawn[10]).toBeUndefined();
  });

  it("keeps role controls labelled without a workspace control or explanatory rows", async () => {
    fixture.providers.providers = [{ id: "opencode", display_name: "OpenCode",
      available_models: [{ id: "model", display_name: "Model value" }], default_model: "model",
      reasoning_efforts: [{ id: "high", display_name: "High" }] }] as never[];
    await renderPicker();
    expect(buttonNamed("Workspace")).toBeNull();
    expect(buttonNamed("Agent provider")).not.toBeNull();
    expect(buttonNamed("Agent model")).not.toBeNull();
    const content = dialog().textContent ?? "";
    expect(content).not.toContain("Choose a single agent or an Orchestrator + Planner pair.");
    expect(content).not.toContain("Your last choice is remembered.");
    expect(content).not.toContain("Creates in:");
    expect(content).not.toContain("will open");
    expect(dialog().querySelector('[data-testid="workspace-help"]')).toBeNull();
    await act(async () => buttonNamed("Team")!.click());
    // Team rows are compact: one model · effort pill opens the unified model picker; there is no separate effort select.
    expect(buttonNamed("Orchestrator model")).not.toBeNull();
    expect(buttonNamed("Planner model")).not.toBeNull();
    expect(buttonNamed("Orchestrator effort")).toBeNull();
    expect(buttonNamed("Orchestrator model")?.textContent?.trim()).toBe("Model value · High");
    expect(buttonNamed("Planner model")?.getAttribute("aria-haspopup")).toBe("dialog");
    expect(dialog().textContent).not.toContain("MODEL");
    expect(dialog().textContent).not.toContain("EFFORT");
  });

  it("restores a remembered Team as an agent when opened in General", async () => {
    localStorage.setItem("codeterm:new-session-choice", JSON.stringify({ mode: "pair", orchestratorProviderId: "opencode", plannerProviderId: "opencode" }));
    await renderPicker({ section: "general" });
    expect(buttonNamed("Team")).toBeNull();
    expect(buttonNamed("Orchestrator provider")).toBeNull();
    expect(buttonNamed("Planner provider")).toBeNull();
    expect(buttonNamed("Agent provider")).not.toBeNull();
  });

  it("switches modes and starts a team in the opening workspace with both role settings", async () => {
    fixture.state.workspaces = [fixture.workspace, { ...fixture.workspace, id: "other", name: "Other", cwd: "/other" }];
    fixture.providers.providers = [
      { id: "opencode", display_name: "OpenCode", available_models: [{ id: "lead", display_name: "Lead" }],
        default_model: "lead", reasoning_efforts: [{ id: "high", display_name: "High" }] },
      { id: "peer", display_name: "Peer", available_models: [{ id: "plan", display_name: "Plan" }],
        default_model: "plan", reasoning_efforts: [{ id: "low", display_name: "Low" }] },
    ] as never[];
    localStorage.setItem("codeterm:new-session-choice", JSON.stringify({ mode: "pair",
      orchestratorProviderId: "opencode", orchestratorModelId: "lead", orchestratorEffortId: "high",
      plannerProviderId: "peer", plannerModelId: "plan", plannerEffortId: "low" }));
    await renderPicker();
    expect(buttonNamed("Team")?.getAttribute("aria-pressed")).toBe("true");
    expect(buttonNamed("Orchestrator model")).not.toBeNull();
    expect(buttonNamed("Planner model")?.textContent?.trim()).toBe("Plan · Low");
    await act(async () => buttonNamed("Single agent")!.click());
    expect(buttonNamed("Single agent")?.getAttribute("aria-pressed")).toBe("true");
    expect(buttonNamed("Agent model")?.getAttribute("data-value")).toBe("lead");
    await act(async () => buttonNamed("Team")!.click());
    await choose("Planner provider", "Peer");
    await act(async () => dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')!.click());
    expect(fixture.actions.createOrchestrationPair).toHaveBeenCalledExactlyOnceWith({
      orchestratorAgent: "opencode", orchestratorModel: "lead", orchestratorReasoningEffort: "high",
      plannerAgent: "peer", plannerModel: "plan", plannerReasoningEffort: "low", workspaceId: "workspace",
    });
    expect(fixture.actions.selectTabByTab).toHaveBeenCalledExactlyOnceWith("workspace", "lead-tab");
    expect(fixture.actions.spawnAgentTab).not.toHaveBeenCalled();
  });

  it("starts a single agent in the opening workspace with the chosen provider, model and effort", async () => {
    fixture.state.workspaces = [fixture.workspace, { ...fixture.workspace, id: "other", name: "Other", cwd: "/other" }];
    fixture.providers.providers = [{ id: "opencode", display_name: "OpenCode",
      available_models: [{ id: "first", display_name: "First" }, { id: "chosen", display_name: "Chosen" }],
      default_model: "first", reasoning_efforts: [{ id: "low", display_name: "Low" }, { id: "high", display_name: "High" }] }] as never[];
    await renderPicker();
    await choose("Agent model", "Chosen");
    await choose("Agent effort", "High");
    await act(async () => dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')!.click());
    expect(fixture.actions.spawnAgentTab).toHaveBeenCalledExactlyOnceWith("workspace", "opencode", "/workspace", "chosen", "high", undefined);
    expect(fixture.actions.createOrchestrationPair).not.toHaveBeenCalled();
  });

  it("opens grouped agent models in the shared picker and selects a model immediately", async () => {
    fixture.providers.providers = [{
      id: "opencode", display_name: "OpenCode", default_model: "first", reasoning_efforts: [],
      available_models: [
        { id: "first", display_name: "First", group: "Primary" },
        { id: "chosen", display_name: "Chosen", group: "Alternative" },
      ],
    }] as never[];
    await renderPicker();
    await act(async () => buttonNamed("Agent model")!.click());
    const picker = dialog().querySelector<HTMLElement>('[role="dialog"][aria-labelledby]')!;
    const primary = picker.querySelector<HTMLButtonElement>('button[aria-label="Primary, 1 model, expanded"]');
    const alternative = picker.querySelector<HTMLButtonElement>('button[aria-label="Alternative, 1 model, collapsed"]')!;
    expect(primary?.getAttribute("aria-expanded")).toBe("true");
    expect(alternative.getAttribute("aria-expanded")).toBe("false");
    expect(picker.querySelector('[role="option"][aria-label="Chosen"]')).toBeNull();
    await act(async () => alternative.click());
    await act(async () => picker.querySelector<HTMLElement>('[role="option"][aria-label="Chosen"]')!.click());
    expect(picker.isConnected).toBe(false);
    expect(buttonNamed("Agent model")?.getAttribute("data-value")).toBe("chosen");
  });

  it("spawns the selected owned preset with its model once", async () => {
    fixture.providers.providers = [{ id: "opencode", display_name: "OpenCode",
      available_models: [{ id: "live-model", display_name: "Live model" }], default_model: "live-model", reasoning_efforts: [] }] as never[];
    localStorage.setItem("codeterm:new-session-choice", JSON.stringify({ mode: "single", providerId: "opencode", modelId: "live-model" }));
    await renderPicker();
    const preset = dialog().querySelector<HTMLSelectElement>('select[aria-label="Preset"]');
    expect(preset).not.toBeNull();
    await act(async () => { preset!.value = "demo"; preset!.dispatchEvent(new Event("change", { bubbles: true })); });
    const start = Array.from(dialog().querySelectorAll("button")).find((button) => button.textContent === "Start session");
    expect(start).toBeDefined();
    await act(async () => start!.click());
    expect(fixture.actions.spawnAgentTab).toHaveBeenCalledExactlyOnceWith("workspace", "opencode", "/workspace", "live-model", undefined, "demo");
  });

  it("renders a labelled modal dialog portaled outside the opening surface", async () => {
    await renderPicker();

    const modal = dialog();
    expect(modal.getAttribute("aria-modal")).toBe("true");
    expect(host.contains(modal)).toBe(false);
    const titleId = modal.getAttribute("aria-labelledby");
    expect(titleId && document.getElementById(titleId)?.textContent?.trim()).toBeTruthy();
  });

  it("closes from its named close control and from Escape", async () => {
    const onClose = vi.fn();
    await renderPicker({ onClose });

    const close = dialog().querySelector<HTMLButtonElement>('button[aria-label="Close new session dialog"]');
    expect(close).not.toBeNull();
    await act(async () => close!.click());
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("starts without an agent access question", async () => {
    await renderPicker();
    expect(dialog().querySelector('input[type="checkbox"]')).toBeNull();

    expect(document.body.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  });

  it("renders model changes from the shared provider catalogue", async () => {
    await renderPicker();
    expect(buttonNamed("Agent model")).not.toBeNull();

    fixture.providers.providers = [{
      id: "opencode",
      display_name: "OpenCode",
      catalogue_version: 1,
      available_models: [{ id: "live-model", display_name: "Live model" }],
      default_model: "live-model",
      reasoning_efforts: [],
    }] as never[];
    await renderPicker();

    expect(buttonNamed("Agent model")?.getAttribute("data-value")).toBe("live-model");
  });
});

it("dismisses a team request before it resolves and preserves its eventual error", async () => {
  const onClose = vi.fn();
  let reject!: (error: unknown) => void;
  fixture.actions.createOrchestrationPair.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
  await renderPicker({ onClose });
  await act(async () => buttonNamed("Team")!.click());
  const start = dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')!;
  await act(async () => start.click());
  expect(fixture.actions.createOrchestrationPair).toHaveBeenCalledTimes(1);
  expect(start.disabled).toBe(true);
  await act(async () => document.querySelector('[data-testid="new-session-picker"]')!.dispatchEvent(new Event("animationend", { bubbles: true })));
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(buttonNamed("Close new session dialog")!.disabled).toBe(true);
  const message = "opaque backend workspace/path/recovery sentence";
  await act(async () => reject(new TransportError(422, "/api/orchestration/new",
    JSON.stringify({ error: { code: "workspace_cwd_missing", message } }))));
  expect(fixture.actions.upsertToast).toHaveBeenCalledTimes(1);
  expect(fixture.actions.upsertToast.mock.calls[0][0].body).toContain(message);
  expect(start.disabled).toBe(false);
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("preserves a single-agent failure after dismissal", async () => {
  const message = "opaque session refusal";
  fixture.actions.spawnAgentTab.mockRejectedValueOnce(new TransportError(422, "/api/agents/spawn",
    JSON.stringify({ error: { message } })));
  const onClose = vi.fn();
  await renderPicker({ onClose });
  await act(async () => dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')!.click());
  expect(fixture.actions.upsertToast).toHaveBeenCalledTimes(1);
  expect(fixture.actions.upsertToast.mock.calls[0][0].body).toContain(message);
});

it("offers folder relocation instead of session or team start for a missing workspace", async () => {
  fixture.workspace.cwd_missing = true;
  fixture.actions.setWorkspaceCwd.mockImplementationOnce(async () => {
    fixture.workspace.cwd_missing = false;
    return { warnings: [] };
  });
  await renderPicker();
  expect(dialog().querySelector('[data-testid="picker-confirm"]')).toBeNull();
  expect(buttonNamed("Team")).toBeNull();
  const choose = Array.from(dialog().querySelectorAll("button")).find((button) => button.textContent === "Choose folder");
  expect(choose).toBeDefined();
  await act(async () => choose!.click());
  expect(fixture.actions.setWorkspaceCwd).toHaveBeenCalledExactlyOnceWith("workspace", "/relocated");
  await renderPicker();
  expect(dialog().querySelector('[data-testid="picker-confirm"]')).not.toBeNull();
  expect(fixture.actions.spawnAgentTab).not.toHaveBeenCalled();
  expect(fixture.actions.createOrchestrationPair).not.toHaveBeenCalled();
});

it("hides Cloud execution while it is disabled, without refreshing remote providers", async () => {
  cloudExecution.enabled = false;
  Object.assign(fixture.providers.providers.find((provider: {id: string}) => provider.id === "opencode")!, {remote_task: {
    backend: "fixture", mode: "cloud", displayName: "Cloud", availability: {status: "available"},
    environments: [{id: "env-fixture", label: "Fixture environment", accountRef: "account-fixture"}], followUp: false, cancel: false, applyDiff: false,
  }} as never);
  await renderPicker();
  expect(dialog().querySelector('input[name="execution-location"]')).toBeNull();
  expect(vi.mocked(invoke)).not.toHaveBeenCalledWith("refresh_provider_models", {providerId: "opencode"});
});

it("offers Remote only through declared capability and spawns the selected environment without local model controls", async () => {
  expect(cloudExecution.enabled).toBe(true);
  Object.assign(fixture.providers.providers.find((provider: {id: string}) => provider.id === "opencode")!, {remote_task: {
    backend: "fixture", mode: "cloud", displayName: "Cloud", availability: {status: "available"},
    environments: [{id: "env-fixture", label: "Fixture environment", accountRef: "account-fixture"}], followUp: false, cancel: false, applyDiff: false,
  }} as never);
  await renderPicker();
  expect(vi.mocked(invoke)).toHaveBeenCalledWith("refresh_provider_models", {providerId: "opencode"});
  expect(fixture.providers.refetch).toHaveBeenCalledExactlyOnceWith();
  await act(async () => dialog().querySelector<HTMLInputElement>('input[value="cloud"]')!.click());
  const picker = dialog().querySelector<HTMLSelectElement>('select[aria-label="Cloud environment"]');
  expect(picker).not.toBeNull();
  await act(async () => {picker!.value = "env-fixture"; picker!.dispatchEvent(new window.Event("change", {bubbles: true}));});
  expect(buttonNamed("Agent model")).toBeNull();
  await act(async () => dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')!.click());
  expect(fixture.actions.spawnAgentTab).toHaveBeenCalledExactlyOnceWith("workspace", "opencode", "/workspace", undefined, undefined, "env-fixture", undefined, "cloud");
});

it("keeps an empty remote environment list actionable and refuses spawn", async () => {
  cloudExecution.enabled = true;
  Object.assign(fixture.providers.providers.find((provider: {id: string}) => provider.id === "opencode")!, {remote_task: {
    backend: "fixture", mode: "cloud", displayName: "Cloud", availability: {status: "available"}, environments: [], followUp: false, cancel: false, applyDiff: false,
  }} as never);
  await renderPicker();
  await act(async () => dialog().querySelector<HTMLInputElement>('input[value="cloud"]')!.click());
  expect(Array.from(dialog().querySelectorAll("button")).find(button => button.textContent === "Refresh harnesses")).toBeDefined();
  expect(dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')?.disabled).toBe(true);
  expect(fixture.actions.spawnAgentTab).not.toHaveBeenCalled();
});

it("shows Cloud only under Codex and explains its unavailable environment state", async () => {
  cloudExecution.enabled = true;
  const reason = "Sign in to Codex to discover Cloud environments.";
  fixture.providers.providers = [{ id: "codex", display_name: "Codex", available_models: [], reasoning_efforts: [],
    remote_task: { backend: "chatgpt-cloud-tasks", mode: "cloud", displayName: "Cloud",
      availability: { status: "unavailable", reason }, environments: [], followUp: false, cancel: false, applyDiff: false } }] as never[];
  localStorage.setItem("codeterm:new-session-choice", JSON.stringify({ mode: "single", providerId: "codex" }));

  await renderPicker();

  const providerButton = buttonNamed("Agent provider");
  expect(providerButton?.textContent).toContain("Codex");
  await act(async () => providerButton!.dispatchEvent(new window.Event("pointerdown", { bubbles: true, cancelable: true })));
  const providerOptions = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemradio"]'))
    .map((item) => item.textContent?.trim());
  expect(providerOptions).toEqual(["Codex"]);
  await act(async () => document.body.querySelector<HTMLElement>('[role="menuitem"], [role="menuitemradio"]')!.click());
  expect(dialog().querySelectorAll('input[name="execution-location"][value="cloud"]')).toHaveLength(1);
  expect(dialog().textContent).not.toContain("Codex Cloud");
  await act(async () => dialog().querySelector<HTMLInputElement>('input[name="execution-location"][value="cloud"]')!.click());
  expect(dialog().textContent).toContain(reason);
  expect(dialog().textContent).toContain("No remote environments are available");
  expect(dialog().querySelector('select[aria-label="Cloud environment"]')).toBeNull();
  expect(dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')?.disabled).toBe(true);
  expect(fixture.actions.spawnAgentTab).not.toHaveBeenCalled();
});

it("creates a Team with independent ready profiles, models and efforts through the pair API", async () => {
  fixture.providers.providers = [
    {id: "opaque-runtime", display_name: "Runtime", transport: "chat_backend", available_models: [],
      agent_runtime: {launchProfiles: {alpha: {binary: "alpha", args: []}, beta: {binary: "beta", args: []}, missing: {binary: "missing", args: []}}}},
  ] as never[];
  const configOptions = [
    {id: "model", name: "Model", category: "model", currentValue: "small", options: [{value: "small", name: "Small"}, {value: "large", name: "Large"}]},
    {id: "effort", name: "Effort", category: "thought_level", currentValue: "low", options: [{value: "low", name: "Low"}, {value: "high", name: "High"}]},
  ];
  vi.mocked(invoke).mockImplementation(async command => command === "provider_launch_profiles" ? [
    {id: "alpha", install: "installed", auth: "unknown", canInstall: false, ownerConfigured: false, configOptions},
    {id: "beta", install: "detected", auth: "unknown", canInstall: false, ownerConfigured: false, configOptions},
    {id: "missing", install: "not_installed", auth: "unknown", canInstall: false, ownerConfigured: false},
  ] : undefined);
  await renderPicker();
  await act(async () => buttonNamed("Team")!.click());
  const start = () => dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')!;
  const pick = async (scope: ParentNode, testId: string, option: string) => {
    const trigger = scope.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!;
    expect(trigger).not.toBeNull();
    await act(async () => trigger.dispatchEvent(new window.Event("pointerdown", {bubbles: true, cancelable: true})));
    await act(async () => document.body.querySelector<HTMLElement>(`[data-testid="${testId}-option-${option}"]`)!.click());
  };
  const orchestrator = dialog().querySelector('[data-testid="orchestration-role-orchestrator"]')!;
  const planner = dialog().querySelector('[data-testid="orchestration-role-planner"]')!;
  expect(start().disabled).toBe(false);
  expect(buttonNamed("Orchestrator provider")?.textContent).toContain("Runtime");
  expect(buttonNamed("Planner provider")?.textContent).toContain("Runtime");
  await pick(orchestrator, "picker-profile-orchestrator", "alpha");
  expect(start().disabled).toBe(false);
  await pick(planner, "picker-profile-planner", "missing");
  expect(start().disabled).toBe(true);
  await act(async () => start().click());
  expect(fixture.actions.createOrchestrationPair).not.toHaveBeenCalled();
  await pick(planner, "picker-profile-planner", "beta");
  expect(start().disabled).toBe(false);
  await pick(orchestrator, "picker-profile-model", "large");
  await pick(orchestrator, "picker-profile-effort", "high");
  await pick(planner, "picker-profile-model", "small");
  await pick(planner, "picker-profile-effort", "low");
  await pick(orchestrator, "picker-profile-orchestrator", "beta");
  expect(orchestrator.querySelector('[data-testid="picker-profile-model"]')?.textContent).toContain("Default");
  expect(planner.querySelector('[data-testid="picker-profile-model"]')?.textContent).toContain("Small");
  await pick(orchestrator, "picker-profile-orchestrator", "alpha");
  await pick(orchestrator, "picker-profile-model", "large");
  await pick(orchestrator, "picker-profile-effort", "high");
  await act(async () => start().click());
  expect(fixture.actions.createOrchestrationPair).toHaveBeenCalledExactlyOnceWith({
    orchestratorAgent: "opaque-runtime", orchestratorLaunchProfile: "alpha", orchestratorModel: "large", orchestratorReasoningEffort: "high",
    plannerAgent: "opaque-runtime", plannerLaunchProfile: "beta", plannerModel: "small", plannerReasoningEffort: "low", workspaceId: "workspace",
  });
});

describe("NewSessionPicker launch profiles", () => {
  it("offers one ACP provider with a labelled nested choice and passes the chosen profile once", async () => {
    fixture.providers.providers = [
      {id:"opencode",display_name:"OpenCode",available_models:[],reasoning_efforts:[]},
      {id:"opaque-acp",display_name:"ACP",transport:"chat_backend",available_models:[],agent_runtime:{launchProfiles:{
        "deepseek-harness":{binary:"npx",args:["@deepseek-ai/dsh@0.2.1-rc.5","--profile","acp"]},
        "gemini-cli":{binary:"gemini",args:["--acp"]},
      }}},
    ] as never[];
    vi.mocked(invoke).mockImplementation(async command => command === "provider_launch_profiles" ? [
      {id:"deepseek-harness",install:"installed",auth:"unknown",canInstall:true,ownerConfigured:false},
      {id:"gemini-cli",install:"detected",auth:"unknown",canInstall:false,ownerConfigured:false},
    ] : undefined);
    await renderPicker();
    await choose("Agent provider","ACP");
    // The profile is a pill in the model's place in the Agent row, listing each profile with its state word.
    const pill = dialog().querySelector<HTMLButtonElement>('[data-testid="picker-profile-single"]');
    expect(pill?.getAttribute("aria-label")).toBe("Agent profile: deepseek-harness");
    expect(dialog().querySelector('[role="radiogroup"]')).toBeNull();
    await act(async () => { pill!.dispatchEvent(new window.Event("pointerdown", { bubbles: true, cancelable: true })); });
    const options = [...document.body.querySelectorAll<HTMLElement>('[data-testid^="picker-profile-single-option-"]')];
    expect(options.map(option => option.textContent?.trim())).toEqual(["deepseek-harnessInstalled", "gemini-cliInstalled"]);
    expect(fixture.actions.spawnAgentTab).not.toHaveBeenCalled();
    await act(async () => options[1].click());
    expect(dialog().querySelector('[data-testid="picker-profile-single"]')?.getAttribute("aria-label")).toBe("Agent profile: gemini-cli");
    const start = dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]');
    expect(start).not.toBeNull();
    await act(async () => start!.click());
    expect(fixture.actions.spawnAgentTab).toHaveBeenCalledTimes(1);
    expect(fixture.actions.spawnAgentTab).toHaveBeenCalledWith("workspace","opaque-acp","/workspace",undefined,undefined,undefined,undefined,undefined,"gemini-cli");
  });

  it("after a ready ACP profile, offers the model and effort it last declared (none when it declares none), defaulting to the agent's own, and spawns with the choice", async () => {
    fixture.providers.providers = [
      {id:"opaque-acp",display_name:"ACP",transport:"chat_backend",available_models:[],agent_runtime:{launchProfiles:{
        "deepseek-harness":{binary:"npx",args:[]},
        "gemini-cli":{binary:"gemini",args:["--acp"]},
      }}},
    ] as never[];
    vi.mocked(invoke).mockImplementation(async command => command === "provider_launch_profiles" ? [
      {id:"deepseek-harness",install:"installed",auth:"unknown",canInstall:true,ownerConfigured:false,configOptions:[
        {id:"model",name:"Model",category:"model",currentValue:"flash",options:[{value:"flash",name:"deepseek-v4-flash"},{value:"pro",name:"DeepSeek-V4-Pro"}]},
        {id:"reasoning_effort",name:"Reasoning effort",category:"thought_level",currentValue:"high",options:[{value:"low",name:"Low"},{value:"high",name:"High"}]},
      ]},
      {id:"gemini-cli",install:"detected",auth:"unknown",canInstall:false,ownerConfigured:false,configOptions:[]},
    ] : undefined);
    await renderPicker();
    const pick = async (testId: string, option: string) => {
      const trigger = dialog().querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!;
      await act(async () => { trigger.dispatchEvent(new window.Event("pointerdown", { bubbles: true, cancelable: true })); });
      await act(async () => document.body.querySelector<HTMLElement>(`[data-testid="${testId}-option-${option}"]`)!.click());
    };
    await pick("picker-profile-single", "gemini-cli");
    const model = () => dialog().querySelector<HTMLButtonElement>('[data-testid="picker-profile-model"]');
    // A profile that declares no model or effort offers no pills; the agent keeps its own default.
    expect(dialog().querySelector('[data-testid="launch-profile-model-row"]')).toBeNull();

    await pick("picker-profile-single", "deepseek-harness");
    expect(model()?.disabled).toBe(false);
    expect(model()?.textContent).toContain("Default");
    await pick("picker-profile-model", "pro");
    await pick("picker-profile-effort", "low");
    await act(async () => dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')!.click());
    expect(fixture.actions.spawnAgentTab).toHaveBeenCalledWith("workspace","opaque-acp","/workspace","pro","low",undefined,undefined,undefined,"deepseek-harness");
  });
});

it("starts a provider-only Team with its first ready declared profile", async () => {
  fixture.providers.providers = [{id: "profile-runtime", display_name: "Runtime", transport: "chat_backend", available_models: [],
    agent_runtime: {launchProfiles: {missing: {binary: "missing", args: []}, ready: {binary: "ready", args: []}}}}] as never[];
  vi.mocked(invoke).mockImplementation(async command => command === "provider_launch_profiles" ? [
    {id: "missing", install: "not_installed", auth: "unknown", canInstall: false, ownerConfigured: false},
    {id: "ready", install: "detected", auth: "unknown", canInstall: false, ownerConfigured: false},
  ] : undefined);
  await renderPicker();
  await act(async () => buttonNamed("Team")!.click());
  const start = dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')!;
  expect(start.disabled).toBe(false);
  await act(async () => start.click());
  expect(fixture.actions.createOrchestrationPair).toHaveBeenCalledExactlyOnceWith({
    orchestratorAgent: "profile-runtime", orchestratorLaunchProfile: "ready", orchestratorModel: undefined, orchestratorReasoningEffort: undefined,
    plannerAgent: "profile-runtime", plannerLaunchProfile: "ready", plannerModel: undefined, plannerReasoningEffort: undefined, workspaceId: "workspace",
  });
});

it("explains how to configure a Team provider with no ready profiles and prevents submission", async () => {
  fixture.providers.providers = [{id: "profile-runtime", display_name: "Runtime", transport: "chat_backend", available_models: [],
    agent_runtime: {launchProfiles: {missing: {binary: "missing", args: []}}}}] as never[];
  vi.mocked(invoke).mockImplementation(async command => command === "provider_launch_profiles" ? [
    {id: "missing", install: "not_installed", auth: "unknown", canInstall: false, ownerConfigured: false},
  ] : undefined);
  await renderPicker();
  await act(async () => buttonNamed("Team")!.click());
  expect(dialog().querySelector('[role="status"]')?.textContent).toContain("Settings > Providers");
  const start = dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')!;
  expect(start.disabled).toBe(true);
  await act(async () => start.click());
  expect(fixture.actions.createOrchestrationPair).not.toHaveBeenCalled();
});

it.each(["workspace", "general"] as const)("starts a single agent with the chosen account in %s", async (section) => {
  fixture.providers.providers = [{ id: "opencode", display_name: "OpenCode", available_models: [], reasoning_efforts: [], accounts: {} }] as never[];
  fixture.accounts.snapshot = { providerId: "opencode", revision: "opaque", accounts: [
    { id: "default", identity: "usual", status: "ready", tabsInUse: 0 },
    { id: "work", identity: "Work account", status: "ready", tabsInUse: 0 },
  ], continuation: "unverified", automaticSwitch: true, workspaceOverrides: [] };
  fixture.accounts.selectedAccountId = "default";
  await renderPicker({ section });
  await choose("Account", "Work account");
  await act(async () => dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')!.click());
  expect(fixture.actions.spawnAgentTab).toHaveBeenCalledExactlyOnceWith(
    "workspace", "opencode", "/workspace", undefined, undefined, undefined,
    section === "general" ? "fresh_general" : undefined, undefined, undefined, "work",
  );
});

it("keeps grouped Team model pickers beside independent account controls and hides a single account", async () => {
  fixture.providers.providers = [{ id: "opencode", display_name: "OpenCode", available_models: [{ id: "alpha", display_name: "Alpha", group: "Family one" }, { id: "beta", display_name: "Beta", group: "Family two" }], reasoning_efforts: [], accounts: {} }] as never[];
  const onlyAccount = { id: "default", identity: "home@example.test", status: "ready", tabsInUse: 0 } as const;
  const otherAccount = { id: "work", identity: "other@example.test", status: "ready", tabsInUse: 0 } as const;
  const thirdAccount = { id: "team", identity: "team@example.test", status: "ready", tabsInUse: 0 } as const;
  fixture.accounts.snapshot = { providerId: "opencode", revision: "opaque", accounts: [onlyAccount],
    continuation: "unverified", automaticSwitch: true, workspaceOverrides: [] };
  fixture.accounts.selectedAccountId = "default";
  localStorage.setItem("codeterm:new-session-choice", JSON.stringify({ mode: "pair", orchestratorProviderId: "opencode", plannerProviderId: "opencode" }));

  await renderPicker();
  const accountButtons = () => Array.from(dialog().querySelectorAll<HTMLButtonElement>('button[aria-label^="Account: "]'));
  expect(accountButtons()).toHaveLength(0);

  fixture.accounts.snapshot = { ...fixture.accounts.snapshot, accounts: [onlyAccount, otherAccount, thirdAccount] };
  await renderPicker();
  const [orchestrator, planner] = accountButtons();
  expect(accountButtons()).toHaveLength(2);
  const groupedPicker = buttonNamed("Orchestrator model");
  expect(groupedPicker?.getAttribute("aria-haspopup")).toBe("dialog");
  expect(groupedPicker?.disabled).toBe(false);
  await act(async () => groupedPicker!.click());
  const dialogs = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]'));
  const modelDialog = dialogs[dialogs.length - 1];
  const secondGroup = Array.from(modelDialog.querySelectorAll<HTMLButtonElement>("button[aria-expanded]"))
    .find(button => button.getAttribute("aria-label")?.startsWith("Family two,"));
  expect(secondGroup).toBeDefined();
  await act(async () => secondGroup!.click());
  expect(secondGroup?.getAttribute("aria-expanded")).toBe("true");
  await act(async () => modelDialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true })));
  expect(accountButtons()).toHaveLength(2);
  expect(orchestrator.getAttribute("aria-label")).toBe("Account: home@example.test");
  await act(async () => planner.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true })));
  const alternative = Array.from(dialog().querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'))
    .find(item => item.textContent === "other@example.test");
  expect(alternative).toBeDefined();
  await act(async () => alternative!.click());
  expect(orchestrator.getAttribute("aria-label")).toBe("Account: home@example.test");
  expect(planner.getAttribute("aria-label")).toBe("Account: other@example.test");
  await act(async () => orchestrator.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true })));
  const teamAccount = Array.from(dialog().querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'))
    .find(item => item.textContent === "team@example.test");
  expect(teamAccount).toBeDefined();
  await act(async () => teamAccount!.click());

  await act(async () => dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')!.click());
  expect(fixture.actions.createOrchestrationPair).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    workspaceId: workspace.id, orchestratorAccountId: "team", plannerAccountId: "work",
  }));
});

it("waits for an account choice from the hook before enabling a capable single-provider start", async () => {
  fixture.providers.providers = [{ id: "opencode", display_name: "OpenCode", available_models: [], reasoning_efforts: [], accounts: {} }] as never[];
  fixture.accounts.loading = true;
  await renderPicker();
  expect(dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')!.disabled).toBe(true);
  await act(async () => dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')!.click());
  expect(fixture.actions.spawnAgentTab).not.toHaveBeenCalled();
});

it("offers a plain Terminal mode in workspace sessions and opens a bare shell tab", async () => {
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "shell_profiles") return [{ id: "pwsh", name: "PowerShell 7" }];
    return undefined;
  });
  await renderPicker({ section: "workspace" });
  const terminalMode = dialog().querySelector<HTMLButtonElement>('[data-testid="picker-mode-terminal"]');
  expect(terminalMode).not.toBeNull();
  await act(async () => terminalMode!.click());
  expect(dialog().querySelector('[data-testid="picker-terminal-panel"]')).not.toBeNull();
  const confirm = dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')!;
  expect(confirm.textContent).toBe("Open terminal");
  expect(confirm.disabled).toBe(false);
  await act(async () => confirm.click());
  expect(fixture.actions.createTab).toHaveBeenCalledExactlyOnceWith(workspace.id, workspace.cwd, undefined);
  expect(fixture.actions.spawnAgentTab).not.toHaveBeenCalled();
  expect(fixture.actions.selectTabByTab).toHaveBeenCalledWith(workspace.id, "shell-tab-1");
});

it("hides the plain Terminal mode in General sessions", async () => {
  await renderPicker({ section: "general" });
  expect(dialog().querySelector('[data-testid="picker-mode-terminal"]')).toBeNull();
});

it("never preselects an unavailable provider on first open for Team or Single agent", async () => {
  localStorage.clear();
  fixture.providers.providers = [
    { id: "cursor", display_name: "Cursor", available_models: [{ id: "cursor-1", display_name: "Cursor 1" }], default_model: "cursor-1", reasoning_efforts: [] },
    { id: "opencode", display_name: "OpenCode", available_models: [{ id: "live-1", display_name: "Live 1" }], default_model: "live-1", reasoning_efforts: [] },
  ] as never[];
  vi.mocked(probeProviderInstallMap).mockResolvedValue({ cursor: false, opencode: true });

  await renderPicker({ section: "workspace" });

  // Team mode defaults to the installed provider, never Cursor, with Start enabled.
  expect(buttonNamed("Orchestrator provider")?.getAttribute("data-value")).toBe("opencode");
  expect(buttonNamed("Planner provider")?.getAttribute("data-value")).toBe("opencode");
  expect(dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')!.disabled).toBe(false);

  // Switching to Single agent also selects the installed provider, with Start enabled.
  await act(async () => buttonNamed("Single agent")!.click());
  expect(buttonNamed("Agent provider")?.getAttribute("data-value")).toBe("opencode");
  expect(dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')!.disabled).toBe(false);
});

it("leaves Start disabled without preselecting an unavailable provider when none are installed", async () => {
  localStorage.clear();
  fixture.providers.providers = [
    { id: "cursor", display_name: "Cursor", availability: "unavailable", available_models: [], reasoning_efforts: [] },
  ] as never[];
  vi.mocked(probeProviderInstallMap).mockResolvedValue({ cursor: false });

  await renderPicker({ section: "workspace" });

  expect(buttonNamed("Orchestrator provider")?.getAttribute("data-value")).toBe("");
  expect(buttonNamed("Planner provider")?.getAttribute("data-value")).toBe("");
  expect(dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')!.disabled).toBe(true);
});

it("keeps a probe-installed provider selected across window focus even when its descriptor still says unavailable", async () => {
  localStorage.setItem("codeterm:new-session-choice", JSON.stringify({ mode: "single", providerId: "opencode", modelId: "live-1" }));
  fixture.providers.providers = [
    { id: "cursor", display_name: "Cursor", availability: "unavailable", available_models: [{ id: "cursor-1", display_name: "Cursor 1" }], default_model: "cursor-1", reasoning_efforts: [] },
    { id: "opencode", display_name: "OpenCode", availability: "available", available_models: [{ id: "live-1", display_name: "Live 1" }], default_model: "live-1", reasoning_efforts: [] },
  ] as never[];
  vi.mocked(probeProviderInstallMap).mockResolvedValue({ cursor: true, opencode: true });

  await renderPicker({ section: "workspace" });
  await choose("Agent provider", "Cursor");
  expect(buttonNamed("Agent provider")?.getAttribute("data-value")).toBe("cursor");
  expect(dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')!.disabled).toBe(false);

  // Window focus triggers probe(true) with a fresh installMap object; selection must survive.
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(vi.mocked(probeProviderInstallMap).mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(buttonNamed("Agent provider")?.getAttribute("data-value")).toBe("cursor");
  expect(dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')!.disabled).toBe(false);
});

it("honors initialProviderId when the install probe confirms it is installed despite a stale unavailable descriptor", async () => {
  localStorage.clear();
  fixture.providers.providers = [
    { id: "cursor", display_name: "Cursor", availability: "unavailable", available_models: [{ id: "cursor-1", display_name: "Cursor 1" }], default_model: "cursor-1", reasoning_efforts: [] },
    { id: "opencode", display_name: "OpenCode", availability: "available", available_models: [{ id: "live-1", display_name: "Live 1" }], default_model: "live-1", reasoning_efforts: [] },
  ] as never[];
  vi.mocked(probeProviderInstallMap).mockResolvedValue({ cursor: true, opencode: true });

  await renderPicker({ section: "workspace", initialProviderId: "cursor" });
  expect(buttonNamed("Agent provider")?.getAttribute("data-value")).toBe("cursor");
  expect(dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')!.disabled).toBe(false);
});


it("never creates locally after choosing a remote terminal destination, including a changed machine", async () => {
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "mesh_list_peers") return { local_instance_name: "LOCAL", paired: [
      { instance_id: "machine-x", instance_name: "BLACKSTAR", online: true, access_level: "full", relay_protocol_version: RELAY_PROTOCOL_VERSION },
    ] } as never;
    if (command === "mesh_peer_workspaces_list") {
      expect(args?.peerId).toBe("machine-x");
      return [{ id: "workspace-on-x", name: "X Project", cwd: "/x/project" }] as never;
    }
    return undefined as never;
  });
  const createRemote = vi.spyOn(remoteWorkspaceManagementPort, "createTerminalTab").mockResolvedValue({ id: "remote-terminal", title: "Terminal" });
  await renderPicker({ remotePeerId: "original-peer", remoteWorkspaceId: "original-workspace" });
  await choose("Where it runs", "BLACKSTAR");
  await act(async () => buttonNamed("Terminal")!.click());
  const confirm = dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')!;
  expect(confirm.disabled).toBe(true);
  await act(async () => confirm.click());
  expect(fixture.actions.createTab).not.toHaveBeenCalled();
  expect(createRemote).not.toHaveBeenCalled();
  await choose("Workspace", "X Project");
  expect(confirm.disabled).toBe(false);
  await act(async () => confirm.click());
  expect(createRemote).toHaveBeenCalledExactlyOnceWith("machine-x", "workspace-on-x", "/x/project", undefined);
  expect(fixture.actions.createTab).not.toHaveBeenCalled();
});

it("reports a remote workspace read failure and never falls back to local creation", async () => {
  vi.mocked(invoke).mockImplementation(async command => {
    if (command === "mesh_peer_workspaces_list") throw new Error("workspace read refused");
    if (command === "mesh_list_peers") return { local_instance_name: "LOCAL", paired: [
      { instance_id: "machine-x", instance_name: "BLACKSTAR", online: true, access_level: "full", relay_protocol_version: RELAY_PROTOCOL_VERSION },
    ] } as never;
    return undefined as never;
  });
  await renderPicker();
  await choose("Where it runs", "BLACKSTAR");
  await act(async () => buttonNamed("Terminal")!.click());
  expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("workspace read refused");
  expect(dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')!.disabled).toBe(true);
  expect(fixture.actions.createTab).not.toHaveBeenCalled();
  expect(fixture.actions.spawnAgentTab).not.toHaveBeenCalled();
  await act(async () => buttonNamed("Team")!.click());
  expect(dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')!.disabled).toBe(true);
  expect(fixture.actions.createOrchestrationPair).not.toHaveBeenCalled();
});


it("Agent to Team keeps the selected peer and cannot start without its workspace", async () => {
  vi.mocked(invoke).mockImplementation(async command => command === "mesh_list_peers" ? {
    local_instance_name: "LOCAL", paired: [{ instance_id: "machine-x", instance_name: "BLACKSTAR", online: true,
      access_level: "full", relay_protocol_version: RELAY_PROTOCOL_VERSION }],
  } as never : command === "mesh_peer_workspaces_list" ? [{ id: "peer-project", name: "Peer Project" }] as never : undefined as never);
  const remoteCreate = vi.fn(async (_input: unknown) => ({ orchestrator_tab_id: "remote-lead" }));
  vi.spyOn(orchestrationTransport, "createOrchestrationTransport").mockReturnValue({ mux_create_orchestration_pair: remoteCreate } as unknown as ReturnType<typeof orchestrationTransport.createOrchestrationTransport>);
  await renderPicker();
  await choose("Where it runs", "BLACKSTAR");
  await act(async () => buttonNamed("Team")!.click());
  const confirm = dialog().querySelector<HTMLButtonElement>('[data-testid="picker-confirm"]')!;
  expect(confirm.disabled).toBe(true);
  await act(async () => confirm.click());
  expect(fixture.actions.createOrchestrationPair).not.toHaveBeenCalled();
  expect(remoteCreate).not.toHaveBeenCalled();
  await choose("Workspace", "Peer Project");
  expect(confirm.disabled).toBe(false);
  await act(async () => confirm.click());
  expect(remoteCreate).toHaveBeenCalledExactlyOnceWith({ params: expect.objectContaining({ workspace_id: "peer-project" }) });
  expect(fixture.actions.createOrchestrationPair).not.toHaveBeenCalled();
});
