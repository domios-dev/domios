import { useEffect, useRef } from "react";
import { invoke } from "../../lib/bridge";
import type { AgentRuntimeState } from "../../lib/agentRuntimeState";
import type { Tab } from "../../lib/types";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import { accountRecheckBinding } from "./prewriteAuthRefusal";

let terminalVisits = 0;
let watchingTerminals = false;
const inTerminal = (target: EventTarget | null) => target instanceof Element && target.closest(".xterm") !== null;

/** Counts visits to terminals, where the person may have signed in with the CLI. */
function watchTerminals() {
  if (watchingTerminals) return;
  watchingTerminals = true;
  window.addEventListener("focusin", event => { if (inTerminal(event.target)) terminalVisits += 1; }, true);
}

/**
 * Names the account check this tab's sends belong to, and reads the account again when the person comes back
 * from another window or from a terminal, so a sign-in made there is known before the next message.
 */
export function useAccountRecheck({ tabId, tab, state, usable, active }: {
  tabId: string; tab: Tab | null | undefined; state: AgentRuntimeState | null | undefined; usable: boolean; active: boolean;
}): string | undefined {
  const binding = accountRecheckBinding(tabId, tab, state);
  const key = usable && binding?.eligible && state?.state === "loaded" ? binding.key : undefined;
  const seenVisits = useRef(terminalVisits);
  const returned = useLatestCallback(() => {
    seenVisits.current = terminalVisits;
    if (!key || !state?.authAuthority) return;
    void invoke("agent_runtime_login", { tabId, request: {
      action: "returned", providerId: tab?.agent_type, binding: state.loginBinding,
    } }).catch(() => { /* The next send checks again and reports its own result. */ });
  }, [tabId]);
  const watching = active && key !== undefined;
  useEffect(() => {
    watchTerminals();
    if (!watching) return;
    const leftTerminal = (event?: FocusEvent) => {
      if (seenVisits.current !== terminalVisits && !(event && inTerminal(event.target))) returned();
    };
    leftTerminal();
    window.addEventListener("focus", returned);
    window.addEventListener("focusin", leftTerminal);
    return () => {
      window.removeEventListener("focus", returned);
      window.removeEventListener("focusin", leftTerminal);
    };
  }, [watching, returned]);
  return key;
}
