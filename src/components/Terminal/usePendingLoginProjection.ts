import { useCallback, useEffect, useRef, useState } from "react";
import { daemonTransportForPeer } from "../../lib/daemonBootstrap";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import { mergeRemoteRuntimeLoginReply } from "../../lib/cloudBootstrap/model";
import type { AgentRuntimeState } from "../../lib/agentRuntimeState";
import type { RuntimeLoginReply } from "./useRuntimeLogin";
import { loginIdentityKey, newerLoginState } from "./runtimeLoginIdentity";

export function usePendingLoginProjection(tabId: string, incoming: AgentRuntimeState, isActive: boolean, onReply?: (reply: RuntimeLoginReply) => void) {
  const [, render] = useState(0);
  const [checked, setChecked] = useState(incoming.state !== "loginPending" || Boolean(incoming.login));
  const state = useRef(incoming);
  const instances = useRef(new Set(incoming.loginIdentity ? [incoming.loginIdentity.instance] : []));
  const latest = useRef(onReply);
  latest.current = onReply;
  if (newerLoginState(incoming, state.current, instances.current, false)) {
    state.current = incoming;
    if (incoming.loginIdentity) instances.current.add(incoming.loginIdentity.instance);
  }
  const receive = useCallback((reply: RuntimeLoginReply) => {
    if (state.current.loginIdentity && !reply.loginIdentity && !reply.state?.loginIdentity) return false;
    const candidate = mergeRemoteRuntimeLoginReply(state.current, reply);
    if (!newerLoginState(candidate, state.current, instances.current)) return false;
    state.current = candidate;
    if (candidate.loginIdentity) instances.current.add(candidate.loginIdentity.instance);
    setChecked(true);
    render(value => value + 1);
    latest.current?.(reply);
    return true;
  }, []);
  useEffect(() => {
    if (!isActive) return;
    let active = true;
    let pending = false;
    let transition = 0;
    let lastRead = -1;
    const controller = new AbortController();
    const refresh = async () => {
      if (!active || pending || transition === lastRead || document.visibilityState === "hidden") return;
      pending = true;
      const reading = transition;
      lastRead = reading;
      try {
        const target = parseCompositeTabId(tabId);
        const result = await daemonTransportForPeer(target?.peerId).json<RuntimeLoginReply>("GET",
          `/api/tabs/${encodeURIComponent(target?.remoteTabId ?? tabId)}/agent/runtime/login`,
          { signal: controller.signal, timeoutMs: 5000 });
        if (active && reading === transition) receive(result);
      } catch { /* The existing card remains available when the computer is unreachable. */ }
      finally {
        pending = false;
        if (active && lastRead !== transition) void refresh();
      }
    };
    const away = () => { transition++; };
    const visible = () => { if (document.visibilityState === "hidden") away(); else void refresh(); };
    const returning = () => { void refresh(); };
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("pagehide", away);
    window.addEventListener("blur", away);
    window.addEventListener("pageshow", returning);
    window.addEventListener("focus", returning);
    void refresh();
    return () => {
      active = false; controller.abort();
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("pagehide", away); window.removeEventListener("blur", away);
      window.removeEventListener("pageshow", returning); window.removeEventListener("focus", returning);
    };
  }, [tabId, isActive, receive]);
  return {state: state.current, checked, receive, currentIdentity: () => loginIdentityKey(state.current)};
}
