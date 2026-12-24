import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { MeshPeersResponse, Notification, Tab } from "../../lib/types";
import { MultiplexerActionsContext, type MultiplexerActionsContextType } from "../../store/multiplexer/context";
import { NotificationToastContainer } from "../Notifications/NotificationToast";
import { resetRemoteChatStatus, updateRemoteChatPeers } from "../../lib/remoteChatStatus";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import type { AccountMeshSnapshot } from "../MeshPanel/accountMeshClient";
import { rememberAccountMachineNames, rememberMachineIdentities } from "../../lib/useMeshMachineIdentities";

const fakes = vi.hoisted(() => ({ reconnect: vi.fn(async () => {}), sleep: vi.fn(async () => {}) }));
vi.mock("./tabSessionActions", async (importOriginal) => ({
  ...await importOriginal<typeof import("./tabSessionActions")>(),
  reconnectTabSession: fakes.reconnect,
  sleepTabSession: fakes.sleep,
}));
vi.mock("../Sidebar/ProviderSwitchDialog", () => ({ useProviderSwitchDialog: () => ({ openProviderSwitch: vi.fn(), providerSwitchDialog: null }) }));
vi.mock("./useTelegramThreadMenu", () => ({ useTelegramThreadMenu: () => ({ state: null, refresh: vi.fn() }) }));
vi.mock("./TabActionsMenu", () => ({ TabActionsMenu: ({ entries, onAction }: {
  entries: Array<{ kind: string; label?: string; action?: unknown }>;
  onAction: (action: never) => void;
}) => <div>{entries.filter((entry) => entry.kind === "item" && entry.action).map((entry) => <button key={entry.label} onClick={() => onAction(entry.action as never)}>{entry.label}</button>)}</div> }));
vi.mock("./ComposerContextMeter", () => ({ ComposerContextMeter: () => null }));
vi.mock("./DocumentsPanel", () => ({ DocumentsButton: () => null }));
vi.mock("./ChangesPanel", () => ({ ChangesButton: () => null }));
vi.mock("./TabModeSwitch", () => ({ TabModeSwitch: () => null }));
vi.mock("../Extensions/PluginBubbles", () => ({ PluginBubbles: () => null }));

import { TabTopBar, type HeaderTabMenu } from "./TabTopBar";
import { canExitHeaderOverflow, OVERFLOW_EXIT_HYSTERESIS_PX, TabHeaderOverflow } from "./TabHeaderOverflow";
import { TabHeaderTitle } from "./TabHeaderTitle";
import { restoreStageView, transcriptLoadingStageView } from "../../lib/restoreStageView";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const otherInstallation = {
  installation_id: "other-installation",
  name: "Other",
  active: true,
  signed_out: true,
  membership_expires_at: null,
  endpoint_expires_at: null,
  instance_id: null,
  online: false,
};
const localMesh: MeshPeersResponse = {
  local_instance_name: "Local",
  local_machine_identity: { kind: "desktop" },
  machine_identities: {},
  installations: [],
  paired: [],
  local_dev: false,
  local_last_active_ms: null,
};

it.each([
  { scenario: "a local tab on the only machine", subtitle: "Worker" },
  { scenario: "a local tab with only a revoked slot", installations: [{ ...otherInstallation, active: false }], subtitle: "Worker" },
  { scenario: "a local tab with another signed-out machine", installations: [otherInstallation], subtitle: "Worker · Local" },
  { scenario: "a local tab with a paired peer", paired: [{ instance_id: "other", instance_name: "Other" }] as MeshPeersResponse["paired"], subtitle: "Worker · Local" },
  { scenario: "a local tab with a named account peer", accountPeer: true, subtitle: "Worker · Local" },
  { scenario: "a remote tab without a matching peer", remote: true, subtitle: "Worker · Other" },
])("renders the subtitle for $scenario", async ({ installations = [], paired = [], accountPeer, remote, subtitle }) => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const tab = {
    id: remote ? "mesh:other/tab-a" : "tab-a",
    title: "Tab A",
    role: "Worker",
    remote_peer_name: remote ? "Other" : undefined,
  } as Tab;
  try {
    await act(async () => {
      rememberMachineIdentities({ ...localMesh, installations, paired });
      rememberAccountMachineNames(accountPeer ? {
        local_installation_id: "local-installation",
        registry_names: [{ installation_id: "other-installation", admitted_at: 1, display_name: "Other", active: true }],
        pairs: [{ instance_id: "other", installation_id: "other-installation", admission: "account", online: false, name: "Other" }],
      } as AccountMeshSnapshot : null);
      root.render(<TabHeaderTitle tab={tab} />);
    });
    expect(host.textContent).toBe(`Tab A${subtitle}`);
  } finally {
    await act(async () => root.unmount());
    rememberMachineIdentities({ ...localMesh, local_instance_name: "" });
    rememberAccountMachineNames(null);
  }
});

it("keeps role and machine visible and never reveals the restoring subtitle on a short restore", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const tab = {
    id: "mesh:other/tab-short-restore",
    title: "Main",
    role: "Manager",
    role_profile: "general_agent",
    agent_type: "fixture",
    agent_session_id: "session-a",
    remote_peer_name: "Other",
    frozen: true,
  } as Tab;
  try {
    await act(async () => {
      root.render(<TabHeaderTitle tab={tab} restore={restoreStageView(tab, { requested: true })} />);
    });
    const waitingStatus = host.querySelector('[role="status"]');
    expect(waitingStatus?.closest('[aria-hidden="true"]')).not.toBeNull();
    expect(host.querySelector(".ct-busy-brand")?.getAttribute("data-active")).toBeNull();
    const visibleText = [...host.querySelectorAll("span")]
      .filter(el => el.children.length === 0 && !el.closest('[aria-hidden="true"]'))
      .map(el => el.textContent)
      .join("");
    expect(visibleText).toBe("MainGeneral Agent · Other");

    await act(async () => {
      root.render(<TabHeaderTitle tab={tab} restore={restoreStageView({ ...tab, frozen: false, boot_stage: "agent_ready" })} />);
    });
    expect(host.querySelector('[role="status"]')).toBeNull();
    expect(host.textContent).toBe("MainGeneral Agent · Other");
  } finally {
    await act(async () => root.unmount());
  }
});

it("announces restoring and starting stages in the header subtitle after deferral and reverts on ready, sleeping, attention, and failure", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const tab = {
    id: "tab-restore-subtitle",
    title: "Main",
    role: "Manager",
    role_profile: "general_agent",
    agent_type: "fixture",
    agent_session_id: "session-a",
    frozen: true,
  } as Tab;
  const animation = async (type: string, name: string) => act(async () => {
    const target = host.querySelector('[role="status"]')?.parentElement;
    expect(target).not.toBeNull();
    const event = new Event(type, { bubbles: true });
    Object.defineProperty(event, "animationName", { value: name });
    target!.dispatchEvent(event);
  });
  try {
    await act(async () => {
      rememberMachineIdentities({ ...localMesh, installations: [otherInstallation] });
      root.render(<TabHeaderTitle tab={tab} restore={restoreStageView(tab, { requested: true })} />);
    });
    expect(host.querySelector('[role="status"]')?.closest('[aria-hidden="true"]')).not.toBeNull();
    expect(host.textContent).toContain("General Agent · Local");

    await animation("animationstart", "ct-presence-enter");
    await animation("animationend", "ct-presence-enter");
    const restoringStatus = host.querySelector('[role="status"]');
    expect(restoringStatus?.closest('[aria-hidden="true"]')).toBeNull();
    expect(restoringStatus?.getAttribute("aria-live")).toBe("polite");
    expect(restoringStatus?.getAttribute("aria-label")).toBe("Restoring…");
    expect(restoringStatus?.querySelector('.ct-busy-brand[aria-hidden="true"]')).not.toBeNull();
    expect(host.textContent).toBe("MainGeneral Agent · Restoring…");

    const startingTab = { ...tab, frozen: false, boot_stage: "agent_launching" as const, agent_booting: true };
    await act(async () => {
      root.render(<TabHeaderTitle tab={startingTab} restore={transcriptLoadingStageView(startingTab)} />);
    });
    const startingStatus = host.querySelector('[role="status"]');
    expect(startingStatus?.closest('[aria-hidden="true"]')).toBeNull();
    expect(startingStatus?.getAttribute("aria-live")).toBe("polite");
    expect(startingStatus?.getAttribute("aria-label")).toBe("Starting…");
    expect(host.textContent).toBe("MainGeneral Agent · Starting…");

    for (const view of [
      restoreStageView({ ...tab, frozen: false, boot_stage: "agent_ready" }),
      restoreStageView(tab),
      restoreStageView({ ...tab, frozen: false, boot_stage: "spawn_failed", boot_failure_reason: "opaque" }),
      restoreStageView({ ...tab, frozen: false, boot_stage: "awaiting_owner_prompt" }),
    ]) {
      await act(async () => {
        root.render(<TabHeaderTitle tab={tab} restore={view} />);
      });
      if (host.querySelector('[role="status"]')) {
        expect(host.querySelector('[role="status"]')?.closest('[aria-hidden="true"]')).not.toBeNull();
        await animation("animationend", "ct-presence-exit");
      }
      expect(host.querySelector('[role="status"]')).toBeNull();
      expect(host.textContent).toBe("MainGeneral Agent · Local");
    }
  } finally {
    await act(async () => root.unmount());
    rememberMachineIdentities({ ...localMesh, local_instance_name: "" });
  }
});

it("opens a single set of overflow controls in a dialog and dismisses it from inside or outside", async () => {
  const callbacks: ResizeObserverCallback[] = [];
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: ResizeObserverCallback) { callbacks.push(callback); }
    observe() {}
    disconnect() {}
  });
  const host = document.createElement("div");
  host.className = "ct-tab-top-bar";
  document.body.append(host);
  const root = createRoot(host);
  const action = vi.fn();
  try {
    await act(async () => root.render(<TabHeaderOverflow isActive>
      <button type="button">Usage</button>
      <button type="button" onClick={action}>Details</button>
    </TabHeaderOverflow>));
    const [usage, details] = host.querySelectorAll<HTMLButtonElement>("button");
    vi.spyOn(host, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 390, 39));
    vi.spyOn(usage.parentElement!, "getBoundingClientRect").mockReturnValue(new DOMRect(190, 6, 110, 27));
    vi.spyOn(usage, "getBoundingClientRect").mockReturnValue(new DOMRect(190, 6, 70, 27));
    vi.spyOn(details, "getBoundingClientRect").mockReturnValue(new DOMRect(190, 39, 70, 27));
    await act(async () => callbacks[0]([], {} as ResizeObserver));

    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Show all 1 hidden details"]')!;
    await act(async () => trigger.click());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Tab details"]')!;
    expect(host.contains(dialog), "the panel renders inside the tab tree, not a body portal").toBe(true);
    expect(dialog.contains(details)).toBe(true);
    expect(document.activeElement).toBe(dialog);
    await act(async () => details.click());
    expect(action).toHaveBeenCalledOnce();
    await act(async () => dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(dialog.isConnected).toBe(false);
    expect(host.contains(details)).toBe(true);
    expect(document.activeElement).toBe(trigger);

    await act(async () => trigger.click());
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    await act(async () => host.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector('[role="dialog"][aria-label="Tab details"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("detects a wrapped chip below a short first row in a narrow header and reaches it by role", async () => {
  const callbacks: ResizeObserverCallback[] = [];
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: ResizeObserverCallback) { callbacks.push(callback); }
    observe() {}
    disconnect() {}
  });
  const host = document.createElement("div");
  host.className = "ct-tab-top-bar";
  document.body.append(host);
  const root = createRoot(host);
  const openBranch = vi.fn();
  try {
    await act(async () => root.render(<TabHeaderOverflow isActive isFocused>
      <svg role="img" aria-label="qa shell" width="14" height="14" />
      <span role="status">qa shell · Idle, last exit ok</span>
      <div />
      <button type="button" onClick={openBranch}>master</button>
    </TabHeaderOverflow>));
    const icon = host.querySelector<SVGSVGElement>('[role="img"]')!;
    const status = host.querySelector<HTMLSpanElement>('[role="status"]')!;
    const empty = status.nextElementSibling as HTMLDivElement;
    const branch = host.querySelector<HTMLButtonElement>("button")!;
    const chips = icon.parentElement!;
    vi.spyOn(host, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 320, 39));
    vi.spyOn(chips, "getBoundingClientRect").mockReturnValue(new DOMRect(12, 6, 180, 27));
    vi.spyOn(icon, "getBoundingClientRect").mockReturnValue(new DOMRect(12, 6.5, 14, 14));
    vi.spyOn(status, "getBoundingClientRect").mockReturnValue(new DOMRect(32, 6, 145, 15));
    vi.spyOn(empty, "getBoundingClientRect").mockReturnValue(new DOMRect(177, 13, 0, 0));
    // Wrapped at +20px below the 15px first row (< TAB_BAR_CONTROL_H = 27px).
    vi.spyOn(branch, "getBoundingClientRect").mockReturnValue(new DOMRect(12, 26, 68, 27));
    await act(async () => callbacks[callbacks.length - 1]([], {} as ResizeObserver));

    const trigger = Array.from(host.querySelectorAll<HTMLButtonElement>("button"))
      .find(button => button.getAttribute("aria-label") === "Show all 1 hidden details");
    expect(trigger, "+1 trigger appears for a wrapped chip below a 15px row").toBeDefined();
    expect(trigger!.textContent).toContain("+1");
    expect(trigger!.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector('[role="dialog"]')).toBeNull();

    await act(async () => trigger!.click());
    const dialog = host.querySelector<HTMLElement>('[role="dialog"][aria-label="Tab details"]');
    expect(dialog).not.toBeNull();
    const branchInDialog = Array.from(dialog!.querySelectorAll<HTMLButtonElement>("button"))
      .find(button => button.textContent === "master");
    expect(branchInDialog).toBeDefined();
    await act(async () => branchInDialog!.click());
    expect(openBranch).toHaveBeenCalledOnce();

    // Mixed heights on the same first row (27px chip + vertically centered 15px status) must not overflow.
    await act(async () => trigger!.click());
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    vi.spyOn(chips, "getBoundingClientRect").mockReturnValue(new DOMRect(12, 6, 280, 27));
    vi.spyOn(icon, "getBoundingClientRect").mockReturnValue(new DOMRect(12, 6, 68, 27));
    vi.spyOn(status, "getBoundingClientRect").mockReturnValue(new DOMRect(86, 12, 120, 15));
    vi.spyOn(branch, "getBoundingClientRect").mockReturnValue(new DOMRect(212, 6, 68, 27));
    await act(async () => callbacks[callbacks.length - 1]([], {} as ResizeObserver));
    expect(host.querySelector('button[aria-haspopup="dialog"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("canExitHeaderOverflow enforces latch, 0 px inline guard, in-flow gaps, 1 px boundary, and DPR-3 fractions", () => {
  const chipWidths = [145 + 1 / 3, 76 + 2 / 3, 78 + 1 / 3];
  const gap = 6;
  const triggerSpace = 52 + 2 / 3;
  const required = chipWidths.reduce((sum, width) => sum + width, 0) + gap * 2;

  expect(canExitHeaderOverflow({
    hasTrigger: false,
    inlineWidth: required + 20,
    triggerSpace: 0,
    chipWidths,
    inFlowCount: 3,
    gap,
    enterWidth: null,
  })).toBe(false);

  expect(canExitHeaderOverflow({
    hasTrigger: true,
    inlineWidth: 0,
    triggerSpace: required + 20,
    chipWidths,
    inFlowCount: 3,
    gap,
    enterWidth: null,
  })).toBe(false);

  // Within 1 px of the boundary (and below the 3 px hysteresis), unlatched exit stays false at DPR-3 fractions.
  for (const delta of [-0.5, -1 / 3, 0, 1 / 3, 0.5, 0.99, 2.99]) {
    const fullWidth = required + delta;
    expect(canExitHeaderOverflow({
      hasTrigger: true,
      inlineWidth: fullWidth - triggerSpace,
      triggerSpace,
      chipWidths,
      inFlowCount: 3,
      gap,
      enterWidth: null,
    }), `unlatched delta=${delta}`).toBe(false);
  }

  expect(canExitHeaderOverflow({
    hasTrigger: true,
    inlineWidth: required + OVERFLOW_EXIT_HYSTERESIS_PX - triggerSpace,
    triggerSpace,
    chipWidths,
    inFlowCount: 3,
    gap,
    enterWidth: null,
  })).toBe(true);

  // Latched enterWidth blocks exit even when required shrank well below fullWidth until width grows by >= 3 px.
  expect(canExitHeaderOverflow({
    hasTrigger: true,
    inlineWidth: 242 + 2 / 3,
    triggerSpace: 48,
    chipWidths: [120, 60],
    inFlowCount: 2,
    gap,
    enterWidth: 290,
  })).toBe(false);

  expect(canExitHeaderOverflow({
    hasTrigger: true,
    inlineWidth: 245,
    triggerSpace: 48,
    chipWidths: [120, 60],
    inFlowCount: 2,
    gap,
    enterWidth: 290,
  })).toBe(true);

  // In-flow zero-width flex children contribute a column-gap.
  expect(canExitHeaderOverflow({
    hasTrigger: true,
    inlineWidth: 162,
    triggerSpace: 48,
    chipWidths: [100, 0, 100],
    inFlowCount: 3,
    gap: 6,
    enterWidth: null,
  })).toBe(false);

  expect(canExitHeaderOverflow({
    hasTrigger: true,
    inlineWidth: 167,
    triggerSpace: 48,
    chipWidths: [100, 0, 100],
    inFlowCount: 3,
    gap: 6,
    enterWidth: null,
  })).toBe(true);
});

it("keeps the overflow trigger mounted when squeezed to 0 px or latched on shrink and counts DOM-wrapped boundary chips", async () => {
  const callbacks: ResizeObserverCallback[] = [];
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: ResizeObserverCallback) { callbacks.push(callback); }
    observe() {}
    disconnect() {}
  });
  const host = document.createElement("div");
  host.className = "ct-tab-top-bar";
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<TabHeaderOverflow isActive isFocused>
      <div data-testid="chip-a">Usage</div>
      <span role="status">qa shell · Running</span>
      <button type="button">master</button>
    </TabHeaderOverflow>));
    const chipA = host.querySelector<HTMLElement>('[data-testid="chip-a"]')!;
    const status = host.querySelector<HTMLElement>('[role="status"]')!;
    const branch = host.querySelector<HTMLButtonElement>("button")!;
    const chips = chipA.parentElement!;

    // (a) Trigger mounts and squeezes inlineSlot to 0 px while chips still have height > 0 and scrollWidth > 0.
    vi.spyOn(host, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 120, 39));
    vi.spyOn(chips, "getBoundingClientRect").mockReturnValue(new DOMRect(12, 6, 44, 27));
    vi.spyOn(chipA, "getBoundingClientRect").mockReturnValue(new DOMRect(12, 6, 44, 27));
    vi.spyOn(status, "getBoundingClientRect").mockReturnValue(new DOMRect(12, 39, 44, 15));
    vi.spyOn(branch, "getBoundingClientRect").mockReturnValue(new DOMRect(12, 60, 44, 27));
    Object.defineProperty(chipA, "scrollWidth", { configurable: true, value: 140 });
    Object.defineProperty(status, "scrollWidth", { configurable: true, value: 120 });
    Object.defineProperty(branch, "scrollWidth", { configurable: true, value: 68 });
    await act(async () => callbacks[callbacks.length - 1]([], {} as ResizeObserver));

    const trigger = host.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
    expect(trigger).not.toBeNull();
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(12, 6, 48, 27));
    vi.spyOn(chips, "getBoundingClientRect").mockReturnValue(new DOMRect(12, 6, 0, 27));
    vi.spyOn(chipA, "getBoundingClientRect").mockReturnValue(new DOMRect(12, 6, 0, 27));
    vi.spyOn(status, "getBoundingClientRect").mockReturnValue(new DOMRect(12, 6, 0, 15));
    vi.spyOn(branch, "getBoundingClientRect").mockReturnValue(new DOMRect(12, 6, 0, 27));
    await act(async () => callbacks[callbacks.length - 1]([], {} as ResizeObserver));
    await act(async () => callbacks[callbacks.length - 1]([], {} as ResizeObserver));
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="Show all 3 hidden details"]')).not.toBeNull();

    // (b) A DOM-wrapped chip near the boundary is always counted in "+N" and stays latched without bouncing.
    vi.spyOn(chips, "getBoundingClientRect").mockReturnValue(new DOMRect(12, 6, 220, 27));
    vi.spyOn(chipA, "getBoundingClientRect").mockReturnValue(new DOMRect(12, 6, 140, 27));
    Object.defineProperty(chipA, "scrollWidth", { configurable: true, value: 140 });
    vi.spyOn(status, "getBoundingClientRect").mockReturnValue(new DOMRect(12, 39, 78, 27));
    Object.defineProperty(status, "scrollWidth", { configurable: true, value: 78 });
    vi.spyOn(branch, "getBoundingClientRect").mockReturnValue(new DOMRect(96, 39, 60, 27));
    Object.defineProperty(branch, "scrollWidth", { configurable: true, value: 60 });
    await act(async () => callbacks[callbacks.length - 1]([], {} as ResizeObserver));
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="Show all 2 hidden details"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("closes an open overflow panel when another window takes focus", async () => {
  const callbacks: ResizeObserverCallback[] = [];
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: ResizeObserverCallback) { callbacks.push(callback); }
    observe() {}
    disconnect() {}
  });
  const host = document.createElement("div");
  const otherWindow = document.createElement("div");
  otherWindow.tabIndex = -1;
  const nestedPopover = document.createElement("div");
  nestedPopover.setAttribute("data-anchored-popover", "");
  const nestedButton = document.createElement("button");
  nestedButton.type = "button";
  nestedPopover.append(nestedButton);
  document.body.append(host, otherWindow, nestedPopover);
  const root = createRoot(host);
  const actions = { upsertToast: vi.fn() } as unknown as MultiplexerActionsContextType;
  const shellTab = {
    id: "tab-float-shell",
    title: "qa shell",
    tab_type: "Terminal",
    purpose: "qa",
    shell_command_state: { activity: "idle", last_exit_code: 0 },
    backing: { kind: "pty" },
  } as unknown as Tab;
  const renderBar = (focused: boolean) => (
    <MultiplexerActionsContext.Provider value={actions}>
      <TabTopBar tabId={shellTab.id} shellTab={shellTab} cwd={null} showSwitch={false} isWatcherTab watcherLastStatus="ok" isActive isFocused={focused} />
    </MultiplexerActionsContext.Provider>
  );
  try {
    await act(async () => root.render(renderBar(true)));
    const bar = host.querySelector<HTMLElement>('[data-testid="tab-top-bar"]')!;
    const icon = host.querySelector<SVGSVGElement>('[role="img"]')!;
    const status = host.querySelector<HTMLSpanElement>('[role="status"]')!;
    const watcher = host.querySelector<HTMLElement>('[data-testid="watcher-status-badge"]')!;
    const chips = icon.parentElement!;
    vi.spyOn(bar, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 320, 39));
    vi.spyOn(chips, "getBoundingClientRect").mockReturnValue(new DOMRect(12, 6, 180, 27));
    vi.spyOn(icon, "getBoundingClientRect").mockReturnValue(new DOMRect(12, 6.5, 14, 14));
    vi.spyOn(status, "getBoundingClientRect").mockReturnValue(new DOMRect(32, 6, 145, 15));
    vi.spyOn(watcher, "getBoundingClientRect").mockReturnValue(new DOMRect(12, 26, 68, 20));
    await act(async () => callbacks[callbacks.length - 1]([], {} as ResizeObserver));

    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Show all 1 hidden details"]')!;
    expect(trigger).not.toBeNull();

    // 1. Focus inside a nested popover keeps the overflow dialog open.
    await act(async () => trigger.click());
    expect(host.querySelector('[role="dialog"][aria-label="Tab details"]')).not.toBeNull();
    await act(async () => nestedButton.focus());
    expect(host.querySelector('[role="dialog"][aria-label="Tab details"]')).not.toBeNull();

    // 2. Another floating/docked tab window taking focus (isFocused -> false) closes the panel while keeping +1.
    await act(async () => root.render(renderBar(false)));
    expect(host.querySelector('[role="dialog"][aria-label="Tab details"]')).toBeNull();
    expect(host.querySelector('button[aria-label="Show all 1 hidden details"]')?.getAttribute("aria-expanded")).toBe("false");
    // Returning focus to the tab must not reopen the dismissed panel.
    await act(async () => root.render(renderBar(true)));
    expect(host.querySelector('[role="dialog"][aria-label="Tab details"]')).toBeNull();

    // 3. Another in-app surface (e.g. a raised floating app) taking DOM focus closes the panel.
    await act(async () => trigger.click());
    expect(host.querySelector('[role="dialog"][aria-label="Tab details"]')).not.toBeNull();
    await act(async () => otherWindow.focus());
    expect(host.querySelector('[role="dialog"][aria-label="Tab details"]')).toBeNull();

    // 4. Another OS window or iframe taking focus (window blur) closes the panel.
    await act(async () => trigger.click());
    expect(host.querySelector('[role="dialog"][aria-label="Tab details"]')).not.toBeNull();
    await act(async () => window.dispatchEvent(new FocusEvent("blur")));
    expect(host.querySelector('[role="dialog"][aria-label="Tab details"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    otherWindow.remove();
    nestedPopover.remove();
    vi.unstubAllGlobals();
  }
});

function Harness({ chat = true, locked = false, chatCapable = false, agentless = false, usageTabId }: { chat?: boolean; locked?: boolean; chatCapable?: boolean; agentless?: boolean; usageTabId?: string }) {
  const [toasts, setToasts] = useState<Notification[]>([]);
  const actions = {
    upsertToast: (toast: Omit<Notification, "timestamp" | "read">) => setToasts((current) => [
      ...current.filter((item) => item.id !== toast.id), { ...toast, timestamp: 1, read: false },
    ]),
  } as unknown as MultiplexerActionsContextType;
  const tab = { id: "tab-a", title: "Tab A", locked, agent_type: agentless ? undefined : "fixture", agent_session_id: "session-a",
    backing: chat ? { kind: "chat_backend", plugin_id: "fixture", session_id: "session-a" } : { kind: "pty" } } as Tab;
  const tabMenu: HeaderTabMenu = {
    tab,
    context: { status: null, descriptor: null, descriptors: [], activity: null, orchestrators: [] },
  };
  return <MultiplexerActionsContext.Provider value={actions}>
    <TabTopBar tabId={usageTabId ?? "tab-a"} cwd={null} showSwitch={chatCapable} workspaceId="workspace-a" tabMenu={tabMenu} isActive
      usageVisible={Boolean(usageTabId)}
      usageSource={usageTabId ? { kind: "meter", provider: "claude", trackingProvider: "claude", borrowedAccount: false } : undefined} />
    <NotificationToastContainer toasts={toasts} onDismiss={(id) => setToasts((current) => current.filter((toast) => toast.id !== id))} />
  </MultiplexerActionsContext.Provider>;
}

it("omits the right-hand remote machine bubble while keeping the left-side machine identity", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const actions = { upsertToast: vi.fn() } as unknown as MultiplexerActionsContextType;
  const tab = {
    id: "mesh:peer-blackstar/tab-verdi",
    title: "Verdi",
    role: "Manager",
    role_profile: "orchestrator",
    agent_type: "fixture",
    remote_peer_id: "peer-blackstar",
    remote_peer_name: "BLACKSTAR",
  } as Tab;
  try {
    await act(async () => {
      rememberMachineIdentities({
        ...localMesh,
        paired: [{ instance_id: "peer-blackstar", instance_name: "BLACKSTAR", online: true }] as MeshPeersResponse["paired"],
      });
      root.render(
        <MultiplexerActionsContext.Provider value={actions}>
          <TabTopBar tabId={tab.id} shellTab={tab} cwd={null} showSwitch={false} isActive />
        </MultiplexerActionsContext.Provider>,
      );
    });
    expect(host.querySelector('[data-testid="remote-viewer-pill"]')).toBeNull();
    expect(host.querySelector(".ct-tab-header-title__subtitle")?.textContent).toBe("ORCHESTRATOR · BLACKSTAR");
  } finally {
    await act(async () => root.unmount());
    rememberMachineIdentities({ ...localMesh, local_instance_name: "" });
    host.remove();
  }
});

it("reads usage on the displayed machine and drops it when that peer goes offline", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const latest = vi.fn((scope: unknown) => ({ provider: "claude", account_id: null,
    session_pct: scope === "fixture-dev" ? 31 : 73, parsed_ok: true, captured_at: Date.now() }));
  __setListenForTest(async () => () => {});
  __setInvokeForTest(async <T,>(cmd: string, args?: Record<string, unknown>) => (cmd === "usage_latest" ? latest(args?.peerId) : null) as T);
  const peer = (online: boolean) => ({ local_instance_name: "Local", paired: [
    { instance_id: "fixture-dev", instance_name: "Remote", online },
  ] }) as MeshPeersResponse;
  try {
    await act(async () => root.render(<Harness usageTabId="tab-a" />));
    expect(host.querySelector('button[aria-label="usage session 73%"]')).not.toBeNull();
    await act(async () => {
      updateRemoteChatPeers(peer(true));
      root.render(<Harness usageTabId="mesh:fixture-dev/tab-a" />);
    });
    expect(host.querySelector('button[aria-label="usage session 31%"]')).not.toBeNull();
    await act(async () => updateRemoteChatPeers(peer(false)));
    expect(host.querySelector('button[aria-label^="usage limits unavailable"]')).not.toBeNull();
    expect(host.querySelector('button[aria-label="usage session 31%"]')).toBeNull();
    expect(latest.mock.calls).toEqual([[null], ["fixture-dev"]]);
    await act(async () => root.render(<Harness usageTabId="tab-a" />));
    expect(host.querySelector('button[aria-label="usage session 73%"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    resetRemoteChatStatus();
    __setInvokeForTest(null);
    __setListenForTest(null);
    host.remove();
  }
});

it("shows header action failures in a retryable toast without an inline alert", async () => {
  fakes.reconnect.mockReset().mockRejectedValueOnce(new Error("opaque reconnect failure"));
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Harness agentless />));
    const reconnect = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(button => button.textContent === "Restart");
    await act(async () => reconnect!.click());
    expect(host.querySelector('[data-testid="notification-toast"]')?.getAttribute("role")).toBe("status");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    const retry = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent === "Retry");
    expect(retry).toBeDefined();
    await act(async () => retry!.click());
    expect(fakes.reconnect).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount()); host.remove();
  }
});

it("keeps reconnect in the tab menu and shortcut with no separate refresh button", async () => {
  fakes.reconnect.mockReset().mockResolvedValue(undefined);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const shortcut = () => new KeyboardEvent("keydown", { code: "KeyR", ctrlKey: true, bubbles: true, cancelable: true });
  try {
    for (const props of [{}, { chat: false, chatCapable: true }]) {
      await act(async () => root.render(<Harness {...props} />));
      expect(host.querySelector('button[aria-label="Refresh chat"]')).toBeNull();
    }
    await act(async () => root.render(<Harness agentless />));
    const menu = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(button => button.textContent === "Restart");
    await act(async () => menu!.click());
    const pressed = shortcut();
    await act(async () => window.dispatchEvent(pressed));
    expect(pressed.defaultPrevented).toBe(true);
    expect(fakes.reconnect.mock.calls).toEqual([["tab-a"], ["tab-a"]]);
    await act(async () => root.render(<Harness locked />));
    const locked = shortcut();
    await act(async () => window.dispatchEvent(locked));
    expect(locked.defaultPrevented).toBe(false);
    expect(fakes.reconnect).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount()); host.remove();
  }
});

it("shows typed tab sleep refusals in plain words without tab ids or raw details", async () => {
  const { TransportError } = await import("../../lib/transportClient");
  const tabId = "tab-QaMt-secret";
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const SleepHarness = () => {
    const [toasts, setToasts] = useState<Notification[]>([]);
    const actions = {
      upsertToast: (toast: Omit<Notification, "timestamp" | "read">) => setToasts((current) => [
        ...current.filter((item) => item.id !== toast.id), { ...toast, timestamp: 1, read: false },
      ]),
    } as unknown as MultiplexerActionsContextType;
    const tab = {
      id: tabId, title: "QaMt", tab_type: "Terminal", agent_type: "fixture", agent_session_id: "session-a",
      session_binding_nonce: "nonce-a", reported_session_binding_nonce: "nonce-a",
      boot_stage: "agent_ready", frozen: false, protected: false,
      backing: { kind: "chat_backend", plugin_id: "fixture", session_id: "session-a" },
    } as Tab;
    const tabMenu: HeaderTabMenu = {
      tab,
      context: { status: "Idle", descriptor: null, descriptors: [], activity: null, orchestrators: [] },
    };
    return <MultiplexerActionsContext.Provider value={actions}>
      <TabTopBar tabId={tabId} cwd={null} showSwitch={false} workspaceId="workspace-a" tabMenu={tabMenu} isActive />
      <NotificationToastContainer toasts={toasts} onDismiss={(id) => setToasts((current) => current.filter((toast) => toast.id !== id))} />
    </MultiplexerActionsContext.Provider>;
  };
  try {
    await act(async () => root.render(<SleepHarness />));
    const sleepButton = () => Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(button => button.textContent === "Sleep");
    expect(sleepButton()).toBeDefined();

    for (const [body, expectedTitle, expectedCause] of [
      [{ ok: false, code: "tab_busy", reason: "tab_busy_sending_message", error: `Tab ${tabId} has a message delivery in progress` }, "This tab can't sleep yet", "A message is being sent."],
      [{ ok: false, code: "protected_tab", error: `Protected tab ${tabId}` }, "Pinned tabs stay awake", ""],
    ] as const) {
      fakes.sleep.mockReset().mockRejectedValueOnce(new TransportError(409, `/api/tabs/${tabId}/sleep`, JSON.stringify(body)));
      await act(async () => sleepButton()!.click());
      const toast = host.querySelector<HTMLElement>('[data-testid="notification-toast"]');
      expect(toast).not.toBeNull();
      expect(toast!.textContent).toContain(expectedTitle);
      if (expectedCause) expect(toast!.textContent).toContain(expectedCause);
      expect(toast!.textContent).not.toContain("Something went wrong");
      expect(toast!.textContent).not.toContain(tabId);
      expect(toast!.textContent).not.toMatch(/\/api\/|HTTP \d{3}|\{"ok"/);
      expect(Array.from(toast!.querySelectorAll("button")).find(button => button.textContent === "Copy details")).toBeUndefined();
    }
  } finally {
    await act(async () => root.unmount()); host.remove();
  }
});
