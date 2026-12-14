import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { __setInvokeForTest } from "../../lib/bridge";
import type { AgentRuntimeState } from "../../lib/agentRuntimeState";
import type { Tab } from "../../lib/types";
import { useAccountRecheck } from "./useAccountRecheck";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => __setInvokeForTest(null));

it("reads the account again after another window or a terminal, for any kind of sign-in", async () => {
  const binding = { tabId: "own", providerId: "fixture", account: "default", sessionId: "s", nonce: "n", epoch: 1 };
  const tab = { agent_type: "fixture", agent_session_id: "s", session_binding_nonce: "n" } as Tab;
  const state: AgentRuntimeState = { state: "loaded", epoch: 1, loginBinding: binding, authAuthority: {
    billingMode: "unknown", cliAuth: "unknown", sdkAuth: "unknown", entitlement: "unknown", skipLogin: false } };
  const invoke = vi.fn(async () => ({ access: "ready" }));
  __setInvokeForTest(invoke as never);
  const host = document.createElement("div");
  document.body.append(host);
  host.innerHTML = '<div class="xterm"><textarea></textarea></div><textarea id="chat"></textarea><div id="root"></div>';
  const [terminal, chat] = host.querySelectorAll("textarea");
  const root = createRoot(host.querySelector("#root")!);
  let key: string | undefined;
  function Harness({ active }: { active: boolean }) {
    key = useAccountRecheck({ tabId: "own", tab, state, usable: true, active });
    return null;
  }
  const render = (active: boolean) => act(async () => root.render(<Harness active={active} />));
  const move = (to: Element) => act(async () => { to.dispatchEvent(new FocusEvent("focusin", { bubbles: true })); });
  try {
    await render(true);
    expect(key).toBeTruthy();
    await move(chat);
    expect(invoke).not.toHaveBeenCalled();
    await move(terminal);
    expect(invoke).not.toHaveBeenCalled();
    await move(chat); await move(chat);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("agent_runtime_login", { tabId: "own",
      request: { action: "returned", providerId: "fixture", binding } });
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(invoke).toHaveBeenCalledTimes(2);
    await render(false);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await move(terminal);
    expect(invoke).toHaveBeenCalledTimes(2);
    await render(true);
    expect(invoke).toHaveBeenCalledTimes(3);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
