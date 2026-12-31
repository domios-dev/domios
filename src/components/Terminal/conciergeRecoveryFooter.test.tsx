import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { describeError } from "../../lib/describeError";
import type { Tab, ThemeConfig } from "../../lib/types";
import { MuxStateStoreContext, MultiplexerActionsContext, type MultiplexerActionsContextType } from "../../store/multiplexer/context";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import type { ExtendedState } from "../../store/multiplexer/tree";
import { takeNeighborFocus } from "../Neighbors/neighborFocus";
import { TabContent } from "./TabContent";
import { TabFailureNotice } from "./TabFailureNotice";
import { SessionResumeRecovery } from "./recovery/SessionResumeRecovery";
import { openChatStatus } from "./chatStatus.testSupport";
import { setEventStreamId } from "../../lib/eventStreamReady";
import { clearHostChatPictures } from "./hostChatPictures";
import { hostPage, hostStartPage } from "./hostTranscript.testSupport";

vi.mock("../../hooks/useAgentProviders", () => ({ useAgentProviders: () => ({ providers: [], loading: false, error: null }) }));
vi.mock("./TerminalTab", async () => {
  const { createElement } = await import("react");
  const { TabSessionChat } = await import("./TabSessionChat");
  return {
    TerminalTab: ({ tabId, api, isVisible, frozenRestore }: Pick<ComponentProps<typeof TabSessionChat>, "tabId" | "api" | "isVisible" | "frozenRestore">) =>
      createElement(TabSessionChat, { tabId, api, isVisible, frozenRestore }),
  };
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FRIENDSHIP_ID = "a".repeat(64);
const THEME = { name: "fixture", background: "#000", foreground: "#fff" } as ThemeConfig;

const NEIGHBOR_WAKE_CASES = [
  {
    raw: "neighbor_restore_grant_required: This concierge has no valid restored access grant. Review its access permissions to continue",
    code: "neighbor_restore_grant_required",
    title: "Waiting for neighbor permissions",
    detail: "This concierge waits for its neighbor's permission before it can start.",
    button: "Review concierge access",
    section: "permissions" as const,
  },
  {
    raw: "receiver_status_unknown: Receiving status is not known yet; refresh before choosing",
    code: "receiver_status_unknown",
    title: "Waiting for Neighbors status",
    detail: "This concierge will resume on its own as soon as Neighbors finishes loading.",
    button: "Open Neighbors",
    section: null,
  },
  {
    raw: "receiver_revision_stale: Receiving changed; refresh and confirm again",
    code: "receiver_revision_stale",
    title: "Waiting for Neighbors status",
    detail: "This concierge will resume on its own as soon as Neighbors finishes loading.",
    button: "Open Neighbors",
    section: null,
  },
  {
    raw: "receiving_elsewhere: This machine is not receiving; no concierge can run here",
    code: "receiving_elsewhere",
    title: "Receiving on another machine",
    detail: "This friend's concierge is assigned to another machine. Switch receiving to this machine in Neighbors to run it here.",
    button: "Open Neighbors",
    section: "concierge" as const,
  },
  {
    raw: "receiver_elsewhere: Receiving on another machine",
    code: "receiver_elsewhere",
    title: "Receiving on another machine",
    detail: "This friend's concierge is assigned to another machine. Switch receiving to this machine in Neighbors to run it here.",
    button: "Open Neighbors",
    section: "concierge" as const,
  },
  {
    raw: "not_receiver: This machine is not receiving",
    code: "not_receiver",
    title: "Receiving on another machine",
    detail: "This friend's concierge is assigned to another machine. Switch receiving to this machine in Neighbors to run it here.",
    button: "Open Neighbors",
    section: "concierge" as const,
  },
  {
    raw: "receiver_not_chosen: No machine has been chosen to receive this friend",
    code: "receiver_not_chosen",
    title: "No machine is receiving this friend",
    detail: "Choose this machine to receive this friend in Neighbors before starting the concierge.",
    button: "Open Neighbors",
    section: "concierge" as const,
  },
  {
    raw: "neighbors_disabled: Neighbors is turned off on this instance",
    code: "neighbors_disabled",
    title: "Neighbors is turned off",
    detail: "Turn Neighbors back on in settings to resume this concierge.",
    button: "Open Neighbors",
    section: null,
  },
  {
    raw: "friends_locked: Upgrade to use your Neighbors channel",
    code: "friends_locked",
    title: "Neighbors channel is unavailable",
    detail: "Check your Neighbors plan to resume this concierge.",
    button: "Open Neighbors",
    section: null,
  },
  {
    raw: "session_revoked: This machine was signed out; sign in again",
    code: "session_revoked",
    title: "Signed out of Domios",
    detail: "Sign in to your Domios account, then try again to resume this concierge.",
    button: "Open Neighbors",
    section: null,
  },
] as const;

it.each(NEIGHBOR_WAKE_CASES)("explains $code in plain words across describeError, SessionResumeRecovery, and TabFailureNotice", async ({ raw, code, title, detail, button, section }) => {
  const described = describeError(raw);
  expect(described.title).toBe(title);
  expect(described.cause).toBe(detail);
  expect(described.title).not.toContain(code);
  expect(described.cause).not.toContain(code);

  const tab: Tab = {
    id: `concierge-${code}`,
    title: "Concierge 2",
    tab_type: "Terminal",
    pty_id: null,
    cwd: "/repo",
    frozen: true,
    agent_booting: false,
    boot_stage: "spawn_failed",
    boot_failure_reason: raw,
    backing: { kind: "chat_backend", plugin_id: "fixture", session_id: "saved" },
    agent_type: "fixture",
    agent_session_id: "saved",
    session_binding_nonce: "bound",
    neighbor_authority: { uid: "owner", friendship_id: FRIENDSHIP_ID, root_tab_id: null },
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const actions = new Proxy({}, { get: () => () => {} }) as MultiplexerActionsContextType;
  const state: ExtendedState = {
    workspaces: [], tabs: { [tab.id]: tab }, teams: [], active_workspace_id: null, focused_tab_id: tab.id,
    notifications: [], tabStatuses: {}, toasts: [], activeTabIds: {}, generation: 1, pendingCloses: [],
  };
  try {
    await act(async () => root.render(
      <MuxStateStoreContext.Provider value={createMuxStateStore(() => state)}>
        <MultiplexerActionsContext.Provider value={actions}>
          <SessionResumeRecovery tabId={tab.id} tab={tab} reason={raw} readOnly={false} />
        </MultiplexerActionsContext.Provider>
      </MuxStateStoreContext.Provider>,
    ));
    expect(host.textContent).toContain(title);
    expect(host.textContent).toContain(detail);
    expect(host.textContent).not.toContain(code);
    expect(host.textContent).not.toContain("The tab was asleep and its runtime closed.");
    const primary = host.querySelector<HTMLButtonElement>(`[aria-label="${button}"]`)!;
    expect(primary).not.toBeNull();
    await act(async () => primary.click());
    expect(takeNeighborFocus()).toEqual({ id: FRIENDSHIP_ID, section });

    await act(async () => root.render(
      <MuxStateStoreContext.Provider value={createMuxStateStore(() => state)}>
        <MultiplexerActionsContext.Provider value={actions}>
          <TabFailureNotice
            tab={tab}
            failure={{ kind: "launch_failed", label: "Launch failed", recovery: "restart" }}
            detail={raw}
            workspaceId={null}
          />
        </MultiplexerActionsContext.Provider>
      </MuxStateStoreContext.Provider>,
    ));
    expect(host.textContent).toContain(title);
    expect(host.textContent).toContain(detail);
    expect(host.textContent).not.toContain(code);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("keeps one status control on concierge tabs: recovery replaces model/Sleeping details and clears without replacing the control", async () => {
  setEventStreamId("fixture-stream");
  __setListenForTest(async () => () => {});
  __setInvokeForTest(<T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
    if (command === "chat_start") {
      return Promise.resolve(hostStartPage(args?.subscriptionId, hostPage([], { epoch: "epoch-concierge" })) as T);
    }
    if (command === "wake_tab") return new Promise<T>(() => {});
    const value = command === "delayed_send_list" || command === "list_agent_providers" ? []
      : command === "plugin_manager_snapshot" ? { plugins: [], channels: [], diff: [], marketplace: [] } : {};
    return Promise.resolve(value as T);
  });

  const baseConcierge: Tab = {
    id: "concierge-footer-one-row",
    title: "Concierge 2",
    tab_type: "Terminal",
    pty_id: null,
    cwd: "/repo",
    frozen: true,
    agent_booting: false,
    backing: { kind: "chat_backend", plugin_id: "fixture", session_id: "saved" },
    agent_type: "fixture",
    agent_session_model: "Sonnet 4.6",
    agent_session_id: "saved",
    session_binding_nonce: "bound",
    agent_runtime_state: { state: "loaded", epoch: 1, auth: "signedIn" },
    neighbor_authority: { uid: "owner", friendship_id: FRIENDSHIP_ID, root_tab_id: null },
  };
  let currentTab: Tab = baseConcierge;
  let state: ExtendedState = {
    workspaces: [], tabs: { [baseConcierge.id]: currentTab }, teams: [], active_workspace_id: null,
    focused_tab_id: baseConcierge.id, notifications: [], tabStatuses: {}, toasts: [], activeTabIds: {}, generation: 1, pendingCloses: [],
  };
  const store = createMuxStateStore(() => state);
  const actions = new Proxy({}, { get: () => () => {} }) as MultiplexerActionsContextType;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let statusTrigger: HTMLButtonElement | null = null;

  const renderTab = async (next: Tab) => {
    currentTab = next;
    state = { ...state, tabs: { [next.id]: next }, generation: state.generation + 1 };
    await act(async () => {
      store.notify();
      root.render(
        <MuxStateStoreContext.Provider value={store}>
          <MultiplexerActionsContext.Provider value={actions}>
            <TabContent tab={next} isFocused isVisible onFocusTab={() => {}} onPtySpawned={() => {}} theme={THEME} />
          </MultiplexerActionsContext.Provider>
        </MuxStateStoreContext.Provider>,
      );
    });
    const controls = host.querySelectorAll<HTMLButtonElement>('button[aria-label^="Chat status"]');
    expect(controls).toHaveLength(1);
    if (statusTrigger) expect(controls[0]).toBe(statusTrigger);
    statusTrigger = controls[0];
  };

  try {
    // Asleep status and model identity remain reachable through the shared control.
    await renderTab({ ...baseConcierge, frozen: true, agent_booting: true, boot_stage: "agent_launching" });
    let details = await openChatStatus(host);
    expect(details.querySelector('[data-testid="session-resume-recovery"]')).toBeNull();
    expect(details.textContent).toContain("Sleeping");
    expect(details.textContent).toContain("Sonnet 4.6");

    // Recovery replaces those details without adding a second control or editable input.
    await renderTab({
      ...baseConcierge,
      frozen: true,
      agent_booting: false,
      boot_stage: "spawn_failed",
      boot_failure_reason: "receiver_status_unknown: Receiving status is not known yet; refresh before choosing",
    });
    details = await openChatStatus(host);
    const activeRecovery = details.querySelector('[data-testid="session-resume-recovery"]');
    expect(activeRecovery).not.toBeNull();
    expect(activeRecovery?.textContent).toContain("Waiting for Neighbors status");
    expect(activeRecovery?.textContent).not.toContain("receiver_status_unknown");
    expect(details.textContent).not.toContain("Sleeping");
    expect(details.textContent).not.toContain("Sonnet 4.6");
    expect(host.querySelector("textarea, [contenteditable=true]")).toBeNull();
    expect(host.querySelector('[aria-label="Concierge management"]')?.textContent).toContain("Concierge for");

    // Missing permissions uses the same popup and keeps its concrete recovery action.
    await renderTab({
      ...baseConcierge,
      frozen: true,
      agent_booting: false,
      boot_stage: "spawn_failed",
      boot_failure_reason: "neighbor_restore_grant_required: missing grant",
    });
    details = await openChatStatus(host);
    expect(details.querySelectorAll('[data-testid="session-resume-recovery"]')).toHaveLength(1);
    expect(details.textContent).toContain("Waiting for neighbor permissions");
    expect(details.querySelector('button[aria-label="Review concierge access"]')).not.toBeNull();
    expect(details.textContent).not.toContain("Sleeping");
    expect(details.textContent).not.toContain("Sonnet 4.6");

    // A generic wake failure also leaves only its one recovery in the popup.
    await renderTab({
      ...baseConcierge,
      frozen: true,
      agent_booting: false,
      boot_stage: "spawn_failed",
      boot_failure_reason: "opaque-wake-failure",
    });
    details = await openChatStatus(host);
    expect(details.querySelectorAll('[data-testid="session-resume-recovery"]')).toHaveLength(1);
    expect(details.textContent).toContain("This session didn't resume");
    expect(details.textContent).not.toContain("Sleeping");
    expect(details.textContent).not.toContain("Sonnet 4.6");

    // Recovery clears and restores model identity in the same status control.
    await renderTab({
      ...baseConcierge,
      frozen: false,
      agent_booting: false,
      boot_stage: "agent_ready",
      boot_failure_reason: undefined,
    });
    details = await openChatStatus(host);
    expect(details.querySelector('[data-testid="session-resume-recovery"]')).toBeNull();
    expect(details.textContent).toContain("Sonnet 4.6");

    // Auth recovery is visible directly, with exact Change agent and Account settings targets.
    const openedPanels: string[] = [];
    const onOpenPanel = (event: Event) => {
      const panel = (event as CustomEvent<{ panel?: string }>).detail?.panel;
      if (panel) openedPanels.push(panel);
    };
    window.addEventListener("codeterm:open-panel", onOpenPanel);
    try {
      await renderTab({
        ...baseConcierge,
        frozen: false,
        agent_booting: false,
        boot_stage: "agent_ready",
        boot_failure_reason: undefined,
        agent_runtime_state: {
          state: "loaded",
          epoch: 18,
          auth: "signedIn",
          loginProviderName: "Opaque Harness",
          authAuthority: {
            targetInstallationId: "inst-1",
            targetAccount: "default",
            accountLabel: "owner@example.test",
            billingMode: "subscription",
            cliAuth: "authenticated",
            sdkAuth: "missing",
            entitlement: "blocked_unverified",
            skipLogin: true,
            allowedForInference: false,
          },
        },
      });
      const trigger = host.querySelector<HTMLButtonElement>('button[aria-label^="Chat status"]')!;
      if (trigger.getAttribute("aria-expanded") === "true") await act(async () => trigger.click());
      expect(document.querySelector('[role="dialog"][aria-label="Chat status"]')).toBeNull();
      const card = host.querySelector('[data-testid="chat-auth-blocked"]');
      expect(card).not.toBeNull();
      expect(host.querySelectorAll('[data-testid="chat-auth-blocked"]').length).toBe(1);
      expect(card?.textContent).toContain("This concierge can't answer with your personal Opaque Harness subscription");
      expect(card?.textContent).toContain("Choose an API key or another agent for it.");
      expect(card?.textContent).not.toContain("This account can't be used in this tab");
      expect(host.querySelector('[aria-label="Concierge management"]')?.textContent).not.toContain("Sonnet 4.6");

      const buttons = Array.from(card!.querySelectorAll<HTMLButtonElement>("button"));
      const changeAgent = buttons.find((button) => button.textContent?.trim() === "Change agent");
      const accountSettings = buttons.find((button) => button.textContent?.trim() === "Account settings");
      expect(changeAgent).toBeTruthy();
      expect(accountSettings).toBeTruthy();

      await act(async () => { changeAgent!.click(); });
      expect(takeNeighborFocus()).toEqual({ id: FRIENDSHIP_ID, section: "concierge" });

      await act(async () => { accountSettings!.click(); });
      expect(openedPanels).toEqual(["neighbors", "settings:accounts:fixture"]);
    } finally {
      window.removeEventListener("codeterm:open-panel", onOpenPanel);
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
    clearHostChatPictures();
    setEventStreamId(null);
    __setInvokeForTest(null);
    __setListenForTest(null);
  }
});
