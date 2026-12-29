import { useCallback, useEffect, useRef, useState } from "react";
import { daemonTransportForPeer } from "../../lib/daemonBootstrap";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import { onRemoteTabEventSignal } from "../../lib/remoteTabEvents";
import { TERMINAL_VIEWER_RECONNECTED_EVENT } from "../../lib/terminalViewerEvents";
import { mergeRemoteRuntimeLoginReply } from "../../lib/cloudBootstrap/model";
import type { AgentRuntimeState } from "../../lib/agentRuntimeState";
import type { RuntimeLoginOperationGuard, RuntimeLoginReply } from "./useRuntimeLogin";
import { loginIdentityKey, newerLoginState, publicLoginView } from "./runtimeLoginIdentity";

type OwnerConfirmation = {
  promise: Promise<string | null>;
  resolve: (instance: string | null) => void;
  settled: boolean;
};

export function usePendingLoginProjection(tabId: string, incoming: AgentRuntimeState, isActive: boolean, onReply?: (reply: RuntimeLoginReply) => void) {
  const [, render] = useState(0);
  const state = useRef(publicLoginView(incoming));
  const privateIdentity = useRef<string | null>(null);
  const failure = useRef<RuntimeLoginReply["failure"]>(null);
  const activation = useRef({tabId, active:false});
  const incomingIdentity = loginIdentityKey(incoming);
  const instances = useRef(new Set(incoming.loginIdentity ? [incoming.loginIdentity.instance] : []));
  const latest = useRef(onReply);
  const confirmation = useRef<OwnerConfirmation | null>(null);
  const finishConfirmation = useCallback((instance: string | null) => {
    const pending = confirmation.current;
    if (pending && !pending.settled) {
      pending.settled = true;
      pending.resolve(instance);
    }
  }, []);
  const beginOperation = useCallback((): RuntimeLoginOperationGuard => {
    const instance = state.current.loginIdentity?.instance;
    const baseline = confirmation.current?.settled ? confirmation.current : null;
    return async (apply, discard) => {
      let checked = baseline;
      while (confirmation.current && confirmation.current !== checked) {
        const pending = confirmation.current;
        const confirmed = await pending.promise;
        if (!confirmed || confirmed !== instance) return discard(!confirmed);
        if (confirmation.current !== pending) continue;
        checked = pending;
      }
      return apply();
    };
  }, []);
  useEffect(() => () => finishConfirmation(null), [finishConfirmation]);
  latest.current = onReply;
  if ((incoming.loginIdentity || privateIdentity.current === null) && newerLoginState(incoming, state.current, instances.current, false)) {
    state.current = publicLoginView(incoming);
    if (incoming.loginIdentity) instances.current.add(incoming.loginIdentity.instance);
  }
  const receive = useCallback((reply: RuntimeLoginReply) => {
    if (state.current.loginIdentity && !reply.loginIdentity && !reply.state?.loginIdentity) return false;
    const candidate = mergeRemoteRuntimeLoginReply(state.current, reply);
    if (!newerLoginState(candidate, state.current, instances.current)) return false;
    state.current = candidate;
    if (candidate.loginIdentity) instances.current.add(candidate.loginIdentity.instance);
    privateIdentity.current = loginIdentityKey(candidate);
    failure.current = reply.failure ?? null;
    render(value => value + 1);
    latest.current?.(reply);
    return true;
  }, []);
  useEffect(() => {
    const activated = activation.current.tabId !== tabId || !activation.current.active;
    activation.current = {tabId, active:isActive};
    if (!isActive) { finishConfirmation(null); return; }
    let active = true;
    let request: AbortController | null = null;
    let reconnectQueued = false;
    let transition = 0;
    let lastRead = activated || privateIdentity.current !== incomingIdentity || confirmation.current && !confirmation.current.settled ? -1 : 0;
    const refresh = async () => {
      if (!active || request || transition === lastRead || document.visibilityState === "hidden") return;
      const controller = new AbortController();
      request = controller;
      const reading = transition;
      lastRead = reading;
      try {
        const target = parseCompositeTabId(tabId);
        const result = await daemonTransportForPeer(target?.peerId).json<RuntimeLoginReply>("GET",
          `/api/tabs/${encodeURIComponent(target?.remoteTabId ?? tabId)}/agent/runtime/login`,
          { signal: controller.signal, timeoutMs: 5000 });
        if (active && request === controller && reading === transition) {
          receive(result);
          const instance = result.loginIdentity?.instance ?? result.state?.loginIdentity?.instance;
          finishConfirmation(instance && instance === state.current.loginIdentity?.instance ? instance : null);
        }
      } catch {
        if (active && request === controller && reading === transition) finishConfirmation(null);
      }
      finally {
        if (request === controller) {
          request = null;
          if (active && lastRead !== transition) void refresh();
        }
      }
    };
    const reconnect = () => {
      if (!confirmation.current || confirmation.current.settled) {
        let resolve!: OwnerConfirmation["resolve"];
        const promise = new Promise<string | null>(done => { resolve = done; });
        confirmation.current = {promise, resolve, settled:false};
      }
      if (reconnectQueued) return;
      reconnectQueued = true;
      transition++;
      request?.abort();
      request = null;
      queueMicrotask(() => {
        reconnectQueued = false;
        if (!active) return;
        void refresh();
      });
    };
    const target = parseCompositeTabId(tabId);
    const stopResync = target
      ? onRemoteTabEventSignal(`agent-runtime-state:${tabId}`, signal => {
        if (signal === "ready" || signal === "resync") reconnect();
      })
      : (() => {
        window.addEventListener(TERMINAL_VIEWER_RECONNECTED_EVENT, reconnect);
        return () => window.removeEventListener(TERMINAL_VIEWER_RECONNECTED_EVENT, reconnect);
      })();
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
      active = false; request?.abort(); stopResync();
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("pagehide", away); window.removeEventListener("blur", away);
      window.removeEventListener("pageshow", returning); window.removeEventListener("focus", returning);
    };
  }, [tabId, isActive, incomingIdentity, receive, finishConfirmation]);
  const checked = privateIdentity.current === loginIdentityKey(state.current);
  return {state: state.current, checked, failure: checked ? failure.current : null, receive, beginOperation, currentIdentity: () => loginIdentityKey(state.current)};
}
