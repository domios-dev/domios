import { useEffect, useRef, useState } from "react";
import { daemonTransportForPeer } from "../../lib/daemonBootstrap";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import { mergeRemoteRuntimeLoginReply } from "../../lib/cloudBootstrap/model";
import type { AgentRuntimeState } from "../../lib/agentRuntimeState";
import type { RuntimeLoginReply } from "./useRuntimeLogin";

export function usePendingLoginProjection(tabId: string, incoming: AgentRuntimeState, onReply?: (reply: RuntimeLoginReply) => void) {
  const [recovered, setRecovered] = useState<RuntimeLoginReply | null>(null);
  const [checked, setChecked] = useState(incoming.state !== "loginPending" || Boolean(incoming.login));
  const latest = useRef({ incoming, onReply });
  latest.current = { incoming, onReply };
  useEffect(() => {
    let active = true;
    let pending = false;
    const refresh = async () => {
      if (pending || document.visibilityState === "hidden") return;
      pending = true;
      try {
        const target = parseCompositeTabId(tabId);
        const result = await daemonTransportForPeer(target?.peerId).json<RuntimeLoginReply>("GET",
          `/api/tabs/${encodeURIComponent(target?.remoteTabId ?? tabId)}/agent/runtime/login`);
        if (active) { setRecovered(result); setChecked(true); latest.current.onReply?.(result); }
      } catch { /* The existing card remains available when the computer is unreachable. */ }
      finally { pending = false; }
    };
    const returning = () => { void refresh(); };
    document.addEventListener("visibilitychange", returning);
    window.addEventListener("pageshow", returning);
    window.addEventListener("focus", returning);
    if (latest.current.incoming.state === "loginPending" && !latest.current.incoming.login) void refresh();
    return () => { active = false; document.removeEventListener("visibilitychange", returning); window.removeEventListener("pageshow", returning); window.removeEventListener("focus", returning); };
  }, [tabId]);
  return {state: incoming.login || !recovered ? incoming : mergeRemoteRuntimeLoginReply(incoming, recovered), checked};
}
