import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { setAgentDescriptors } from "../../lib/agentDescriptorCache";
import { getClientTabUiMode } from "../../lib/clientTabUiMode";
import { TransportError } from "../../lib/transportClient";
import type { Notification, ProviderDescriptor, Tab } from "../../lib/types";
import { MultiplexerActionsContext, type MultiplexerActionsContextType } from "../../store/multiplexer/context";
import { NotificationToastContainer } from "../Notifications/NotificationToast";
import { TabItem } from "./TabItem";

vi.mock("./ProviderSwitchDialog", () => ({ useProviderSwitchDialog: () => ({ openProviderSwitch: vi.fn(), providerSwitchDialog: null }) }));
vi.mock("../Terminal/useTelegramThreadMenu", () => ({ useTelegramThreadMenu: () => ({ state: null, refresh: vi.fn() }) }));
vi.mock("../../lib/pluginTabMenu", async original => ({
  ...await original<typeof import("../../lib/pluginTabMenu")>(),
  usePluginTabMenu: () => ({ items: [], receiverTargets: {} }),
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it.each([false, true])("a refused sidebar Restart stays visible and opens its own chat (remote=%s)", async remote => {
  const tabId = remote ? "mesh:peer/sessionless" : "sessionless";
  const diagnostic = "Runtime thread identity missing; an explicit --fresh action is required";
  let refusal: Error = new TransportError(400, "/api/tabs/sessionless/agent/restart",
    JSON.stringify({ code: "restart_conversation_missing", error: diagnostic }));
  const calls: Array<{command: string; args: unknown}> = [];
  __setInvokeForTest(async <T,>(command: string, args?: unknown) => {
    if (command === "restart_agent_tab") { calls.push({command, args}); throw refusal; }
    return {} as T;
  });
  __setListenForTest(async () => () => {});
  setAgentDescriptors([{ id: "fixture", display_name: "Fixture", transport: "pty", available_models: [], supports_chat_ui: true } as unknown as ProviderDescriptor]);
  const open = vi.fn();
  const copied = vi.fn(async (_value: string) => {});
  vi.spyOn(navigator.clipboard, "writeText").mockImplementation(copied);
  const tab: Tab = { id: tabId, title: "Sessionless", tab_type: "Terminal", pty_id: null, cwd: null,
    agent_type: "fixture", backing: {kind:"chat_backend", plugin_id:"fixture", session_id:""},
    agent_runtime_state: {state:"unloaded", epoch:1, auth:"signedOut", loginMethods:["browser"]},
    ...(remote ? {remote_peer_id:"peer", remote_tab_id:"sessionless", remote_peer_name:"Computer",
      remote_channels:{control:"available", output:"available", chat:"available"} as const} : {}) };
  function Harness() {
    const [toasts, setToasts] = useState<Notification[]>([]);
    const actions = { upsertToast: (toast: Omit<Notification, "timestamp" | "read">) => setToasts(current => [
      ...current.filter(item => item.id !== toast.id), {...toast, timestamp:1, read:false},
    ]) } as unknown as MultiplexerActionsContextType;
    return <MultiplexerActionsContext.Provider value={actions}>
      <TabItem tab={tab} index={0} isActive={false} onClick={open} onClose={() => {}} canClose workspaceId="workspace" />
      <NotificationToastContainer toasts={toasts} onDismiss={() => {}} />
    </MultiplexerActionsContext.Provider>;
  }
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Harness />));
    await act(async () => host.querySelector('[data-testid="tab-item"]')!
      .dispatchEvent(new MouseEvent("contextmenu", {bubbles:true, cancelable:true})));
    const menu = document.querySelector('[role="menu"][aria-label="Tab actions"]')!;
    const restart = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(item => item.textContent?.includes("Restart"));
    expect(restart).toBeDefined();
    await act(async () => restart!.click());
    expect(calls).toEqual([{command:"restart_agent_tab", args:{tabId}}]);
    const notice = host.querySelector('[data-testid="notification-toast"]')!;
    expect(notice.getAttribute("role")).toBe("status");
    expect(notice.textContent).toContain("There is no conversation to restart yet.");
    expect(notice.textContent).toContain("Sign in, or start a new session.");
    expect(notice.textContent).not.toMatch(/--fresh|Runtime thread identity|HTTP 400|\/api\//);
    expect(Array.from(notice.querySelectorAll("button")).some(button => button.textContent === "Retry")).toBe(false);
    const button = (label: string) => Array.from(notice.querySelectorAll("button")).find(item => item.textContent === label)!;
    await act(async () => button("Copy details").click());
    expect(copied).toHaveBeenCalledWith("There is no conversation to restart yet.\nSign in, or start a new session.");
    await act(async () => button("Open chat").click());
    expect(open).toHaveBeenCalledOnce();
    expect(getClientTabUiMode(tabId)).toBe("chat");
    expect(calls).toHaveLength(1);
    refusal = new TransportError(409, "/api/tabs/sessionless/agent/restart", JSON.stringify({error:"opaque menu refusal"}));
    await act(async () => host.querySelector('[data-testid="tab-item"]')!
      .dispatchEvent(new MouseEvent("contextmenu", {bubbles:true, cancelable:true})));
    const reopened = document.querySelector('[role="menu"][aria-label="Tab actions"]')!;
    await act(async () => Array.from(reopened.querySelectorAll<HTMLElement>('[role="menuitem"]'))
      .find(item => item.textContent?.includes("Restart"))!.click());
    expect(host.querySelector('[data-testid="notification-toast"]')?.textContent).toContain("opaque menu refusal");
    expect(calls).toHaveLength(2);
  } finally {
    await act(async () => root.unmount()); host.remove();
    __setInvokeForTest(null); __setListenForTest(null);
    setAgentDescriptors([]); vi.restoreAllMocks();
  }
});
