import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { __setInvokeForTest } from "../../lib/bridge";
import type { AgentRuntimeState } from "../../lib/agentRuntimeState";
import type { Tab } from "../../lib/types";
import { useAccountRecheck } from "./useAccountRecheck";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => __setInvokeForTest(null));

it("tells the host when the person comes back, for any kind of sign-in and only in the open tab", async () => {
  const binding = { tabId: "own", providerId: "fixture", account: "default", sessionId: "s", nonce: "n", epoch: 1 };
  const tab = { agent_type: "fixture", agent_session_id: "s", session_binding_nonce: "n" } as Tab;
  const state: AgentRuntimeState = { state: "loaded", epoch: 1, loginBinding: binding, authAuthority: {
    billingMode: "unknown", cliAuth: "unknown", sdkAuth: "unknown", entitlement: "unknown", skipLogin: false } };
  const invoke = vi.fn(async () => ({ access: "ready" }));
  __setInvokeForTest(invoke as never);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let key: string | undefined;
  function Harness({ active }: { active: boolean }) {
    key = useAccountRecheck({ tabId: "own", tab, state, usable: true, active });
    return null;
  }
  const render = (active: boolean) => act(async () => root.render(<Harness active={active} />));
  const comeBack = () => act(async () => { window.dispatchEvent(new Event("focus")); });
  try {
    await render(true);
    expect(key).toBeTruthy();
    expect(invoke).not.toHaveBeenCalled();
    await comeBack();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("agent_runtime_login", { tabId: "own",
      request: { action: "returned", providerId: "fixture", binding } });
    await render(false);
    await comeBack();
    expect(invoke).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
