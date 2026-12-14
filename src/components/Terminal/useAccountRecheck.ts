import { useEffect } from "react";
import { invoke } from "../../lib/bridge";
import type { AgentRuntimeState } from "../../lib/agentRuntimeState";
import type { Tab } from "../../lib/types";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import { accountRecheckBinding } from "./prewriteAuthRefusal";

/**
 * Names the account check this tab's sends belong to, and tells the host when the person comes back to the
 * window. The host reads the account then only where a sign-in can change without leaving a trace in a file.
 */
export function useAccountRecheck({ tabId, tab, state, usable, active }: {
  tabId: string; tab: Tab | null | undefined; state: AgentRuntimeState | null | undefined; usable: boolean; active: boolean;
}): string | undefined {
  const binding = accountRecheckBinding(tabId, tab, state);
  const key = usable && binding?.eligible && state?.state === "loaded" ? binding.key : undefined;
  const returned = useLatestCallback(() => {
    if (!state?.authAuthority) return;
    void invoke("agent_runtime_login", { tabId, request: {
      action: "returned", providerId: tab?.agent_type, binding: state.loginBinding,
    } }).catch(() => { /* The next send checks again and reports its own result. */ });
  }, [tabId]);
  const watching = active && key !== undefined;
  useEffect(() => {
    if (!watching) return;
    window.addEventListener("focus", returned);
    return () => window.removeEventListener("focus", returned);
  }, [watching, returned]);
  return key;
}
