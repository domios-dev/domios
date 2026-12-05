import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInitialPtyPromptState } from "../../lib/ptyStartupPromptState";
import { clearPtyStartupPromptState, setPtyStartupPromptState } from "../../lib/ptyStartupPromptStore";
import type { Tab } from "../../lib/types";
import { MuxStateStoreContext } from "../../store/multiplexer/context";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import type { ExtendedState } from "../../store/multiplexer/tree";
import { PtyPromptStrip } from "./PtyPromptStrip";
import {
  PtyMidSessionWaitingCard,
  PtyStartupReceiptLine,
  PtyStartupTimeoutCard,
  PtyStartupWaitingCard,
} from "./PtyPromptCard";
import { TabHeaderTitle } from "./TabHeaderTitle";
import { TabModeSwitch } from "./TabModeSwitch";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { usePtyStartupPromptController } from "./usePtyStartupPrompt";
import { ChatSetupState, chatSetupView } from "./ChatSetupState";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeTab(id: string): Tab {
  return {
    id,
    title: "Claude",
    tab_type: "Terminal",
    pty_id: "pty-1",
    cwd: "/work",
    agent_type: "claude",
    backing: { kind: "pty" },
  };
}

describe("PTY startup & mid-session prompt UI wiring", () => {
  afterEach(() => {
    clearPtyStartupPromptState("tab-flow");
  });

  it("publishes launch prompts in Chat before binding, answers once, and advances on events", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const onOpen = vi.fn();
    const onSwitch = vi.fn();
    const invoke = vi.fn(async (command: string) => {
      if (command === "mux_respond_prompt") throw new Error("Uncertain transport");
      return { text: "Opaque screen", pid: 123 };
    });
    __setInvokeForTest(invoke as unknown as Parameters<typeof __setInvokeForTest>[0]);
    __setListenForTest(async () => () => {});
    const prompt = { question: "Opaque first-run choice", options: [{ label: "Choice alpha", value: "opaque-a" }] };
    const tab: Tab = { ...makeTab("tab-flow"), boot_stage: "launch_binding_unconfirmed", agent_booting: false,
      session_binding_nonce: "own-launch", pending_prompt_kind: "provider", pending_prompt: prompt };
    function Flow({ tab }: { tab: Tab }) {
      usePtyStartupPromptController({ tabId: tab.id, tab, descriptor: null, currentView: "chat", onAutoSwitchView: onSwitch });
      return <ChatSetupState tab={tab} view={chatSetupView(tab)} providerName="Fixture" onOpenTerminal={onOpen} />;
    }
    const render = (tab: Tab) => act(async () => root.render(<Flow tab={tab} />));
    const button = (label: string) => [...host.querySelectorAll("button")].find(item => item.textContent?.trim() === label)!;
    try {
      await render(tab);
      expect(button("Choice alpha")).toBeDefined();
      await act(async () => { button("Choice alpha").click(); button("Choice alpha").click(); });
      expect(invoke.mock.calls.filter(([command]) => command === "mux_respond_prompt")).toHaveLength(1);
      expect(invoke).toHaveBeenCalledWith("mux_respond_prompt", { tabId: tab.id, value: "opaque-a",
        identity: { kind: "provider", options: prompt.options } });
      await render({ ...tab, boot_stage: "launch_deadline_elapsed" });
      expect(button("Choice alpha").disabled).toBe(true);
      const next = { ...tab, pending_prompt: { question: "Opaque next question", options: [{ label: "Choice beta", value: "opaque-b" }] } };
      await render(next);
      expect(button("Choice beta").disabled).toBe(false);
      await act(async () => button("Choice beta").click());
      expect(invoke.mock.calls.filter(([command]) => command === "mux_respond_prompt")).toHaveLength(2);
      await render({ ...next, pending_prompt: { question: "Opaque unknown menu", options: [] } });
      await act(async () => button("Open terminal").click());
      expect(onOpen).toHaveBeenCalledOnce();
      await render({ ...tab, boot_stage: "agent_ready", pending_prompt: null, pending_prompt_kind: null,
        agent_session_id: "own-session", reported_session_binding_nonce: "own-launch" });
      expect(host.querySelector('[data-testid="pty-startup-waiting-card"]')).toBeNull();
      expect(onSwitch).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      __setInvokeForTest(null);
      __setListenForTest(null);
    }
  });

  it("updates PtyPromptStrip in place on timeout and invokes Retry / Use another provider", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const onRetry = vi.fn();
    const onSwitch = vi.fn();
    try {
      await act(async () => {
        root.render(
          <PtyPromptStrip
            kind="startup_asking"
            providerName="Claude"
            onRetry={onRetry}
            onUseAnotherProvider={onSwitch}
          />,
        );
      });
      const stripNode = host.querySelector('[data-testid="pty-prompt-strip"]');
      expect(stripNode?.getAttribute("role")).toBe("status");
      expect(host.querySelectorAll("button")).toHaveLength(0);

      await act(async () => {
        root.render(
          <PtyPromptStrip
            kind="timeout"
            providerName="Claude"
            onRetry={onRetry}
            onUseAnotherProvider={onSwitch}
          />,
        );
      });
      expect(host.querySelector('[data-testid="pty-prompt-strip"]')).toBe(stripNode);
      expect(stripNode?.getAttribute("role")).toBe("alert");

      const retryBtn = host.querySelector<HTMLButtonElement>('[data-testid="pty-prompt-strip-retry"]');
      const switchBtn = host.querySelector<HTMLButtonElement>('[data-testid="pty-prompt-strip-switch-provider"]');
      expect(retryBtn).not.toBeNull();
      expect(switchBtn).not.toBeNull();
      await act(async () => {
        retryBtn?.click();
        switchBtn?.click();
      });
      expect(onRetry).toHaveBeenCalledTimes(1);
      expect(onSwitch).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("renders timeout card alert with collapsed Details, screen excerpt, and actions", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const onOpen = vi.fn();
    const onRetry = vi.fn();
    const onSwitch = vi.fn();
    try {
      await act(async () => {
        root.render(
          <PtyStartupTimeoutCard
            tab={makeTab("tab-flow")}
            providerName="Claude"
            binaryName="claude"
            screen={{ excerpt: "Waiting for auth token...", pid: 4821, capturedAtMs: Date.now() }}
            elapsedMs={92_000}
            onOpenTerminal={onOpen}
            onRetry={onRetry}
            onUseAnotherProvider={onSwitch}
          />,
        );
      });
      const card = host.querySelector('[role="alert"]');
      expect(card).not.toBeNull();
      const button = (name: string) => [...host.querySelectorAll("button")].find(item => item.textContent?.trim() === name)!;
      expect(host.querySelector("pre")).toBeNull();
      await act(async () => button("Details").click());
      expect(host.querySelector("pre")?.textContent).toContain("Waiting for auth token...");
      expect(host.querySelector("pre")?.textContent).toContain("pid 4821");

      await act(async () => {
        host.querySelector<HTMLButtonElement>('[data-testid="pty-timeout-open-terminal"]')?.click();
        host.querySelector<HTMLButtonElement>('[data-testid="pty-timeout-retry"]')?.click();
        host.querySelector<HTMLButtonElement>('[data-testid="pty-timeout-switch-provider"]')?.click();
      });
      expect(onOpen).toHaveBeenCalledTimes(1);
      expect(onRetry).toHaveBeenCalledTimes(1);
      expect(onSwitch).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("renders mid-session card, startup waiting card, and startup receipt", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const onOpen = vi.fn();
    try {
      await act(async () => {
        root.render(
          <>
            <PtyStartupWaitingCard
              tab={makeTab("tab-flow")}
              providerName="Claude"
              prompt={null}
              knownPrompt={false}
              screen={{ excerpt: "Choose your theme", pid: 123, capturedAtMs: Date.now() }}
              onOpenTerminal={onOpen}
            />
            <PtyMidSessionWaitingCard
              tab={makeTab("tab-flow")}
              providerName="Claude"
              screen={{ excerpt: "Session expired", pid: 123, capturedAtMs: Date.now() }}
              onOpenTerminal={onOpen}
            />
            <PtyStartupReceiptLine receipt={{ providerName: "Claude", atMs: Date.now() }} />
          </>,
        );
      });
      const buttons = host.querySelectorAll<HTMLButtonElement>('button[data-terminal-fallback-toggle="true"]');
      expect(buttons).toHaveLength(2);
      await act(async () => {
        buttons[0]?.click();
        buttons[1]?.click();
      });
      expect(onOpen).toHaveBeenCalledTimes(2);
      expect(host.querySelector('[data-testid="pty-startup-receipt"]')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("syncs header status badge and terminal toggle pip from ptyStartupPromptStore", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const tab = makeTab("tab-flow");
    const state = { tabs: { [tab.id]: tab } } as unknown as ExtendedState;
    const store = createMuxStateStore(() => state);
    try {
      await act(async () => {
        root.render(
          <MuxStateStoreContext.Provider value={store}>
            <TabHeaderTitle tab={tab} />
            <TabModeSwitch tabId={tab.id} />
          </MuxStateStoreContext.Provider>,
        );
      });
      expect(host.querySelector('[data-testid="tab-header-pty-prompt-status"]')).toBeNull();
      expect(host.querySelector('[data-testid="segmented-pip"]')).toBeNull();

      await act(async () => {
        setPtyStartupPromptState(tab.id, {
          ...createInitialPtyPromptState(),
          phase: "startup_waiting",
          providerName: "Claude",
          showTerminalPip: true,
        });
      });
      expect(host.querySelector('[data-testid="tab-header-pty-prompt-status"]')?.textContent).toContain("Waiting for you");
      expect(host.querySelector('[data-testid="segmented-pip"]')).not.toBeNull();

      await act(async () => {
        setPtyStartupPromptState(tab.id, {
          ...createInitialPtyPromptState(),
          phase: "startup_timeout",
          providerName: "Claude",
          showTerminalPip: false,
        });
      });
      expect(host.querySelector('[data-testid="tab-header-pty-prompt-status"]')?.textContent).toContain("Didn't start");
      expect(host.querySelector('[data-testid="segmented-pip"]')).toBeNull();

      await act(async () => {
        setPtyStartupPromptState(tab.id, {
          ...createInitialPtyPromptState(),
          phase: "ready",
          providerName: "Claude",
          showTerminalPip: false,
        });
      });
      expect(host.querySelector('[data-testid="tab-header-pty-prompt-status"]')).toBeNull();
      expect(host.querySelector('[data-testid="segmented-pip"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
