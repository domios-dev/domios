import { useCallback, useEffect, useRef, useState } from "react";
import { listen, type UnlistenFn } from "../../lib/bridge";
import { selectedDaemonTransport } from "../../lib/daemonRuntime";
import { onDaemonTransport } from "../../lib/daemonBootstrap";
import { currentEventStreamId, EVENT_STREAM_LOST, EVENT_STREAM_READY } from "../../lib/eventStreamReady";
import { PROVIDER_AVAILABILITY_CHANGED } from "../../lib/providerAvailability";
import type { ProviderDescriptor } from "../../lib/types";
import { relayTarget } from "../../lib/webApi";

interface AuthenticationResource {
  candidate: ProviderDescriptor;
  active: boolean;
  connected: boolean;
  subscribed: boolean;
  paused: number;
  sequence: number;
  controller: AbortController | null;
}

export function useFirstRunAuthentication(candidate: ProviderDescriptor | null) {
  const resource = useRef<AuthenticationResource | null>(null);
  const [verified, setVerified] = useState<AuthenticationResource | null>(null);

  const invalidate = useCallback((current: AuthenticationResource) => {
    current.sequence++;
    current.controller?.abort();
    current.controller = null;
    setVerified(null);
  }, []);

  const read = useCallback(async (current: AuthenticationResource) => {
    invalidate(current);
    if (!current.active || !current.connected || !current.subscribed || current.paused || relayTarget() || document.hidden) return;
    const sequence = current.sequence;
    const controller = new AbortController();
    current.controller = controller;
    try {
      const response = await selectedDaemonTransport.localJson<unknown>(
        "GET", `/api/agents/general/first-run-auth/${encodeURIComponent(current.candidate.id)}`,
        undefined, { signal: controller.signal },
      );
      if (current.active && current.connected && !current.paused && sequence === current.sequence
        && !controller.signal.aborted && !relayTarget() && !document.hidden
        && response !== null && typeof response === "object" && "signedIn" in response && response.signedIn === true) {
        setVerified(current);
      }
    } catch {
      // Unknown authentication never changes the installation presentation.
    } finally {
      if (current.controller === controller) current.controller = null;
    }
  }, [invalidate]);

  useEffect(() => {
    setVerified(null);
    if (!candidate) { resource.current = null; return; }
    const current: AuthenticationResource = {
      candidate, active: true, connected: currentEventStreamId() !== null, subscribed: false, paused: 0, sequence: 0, controller: null,
    };
    resource.current = current;
    const stops: UnlistenFn[] = [];
    const refresh = () => { if (current.active) void read(current); };
    const clear = () => { if (current.active) invalidate(current); };
    const lost = () => { current.connected = false; clear(); };
    const ready = () => { current.connected = true; refresh(); };
    const hide = () => { if (document.hidden) clear(); };
    const reset = () => { current.connected = false; clear(); };
    let daemon: unknown;
    stops.push(onDaemonTransport(client => { if (daemon && daemon !== client) reset(); daemon = client; }));
    const events = ["config-changed", "account-changed", "provider-accounts-changed", "contributions-changed", PROVIDER_AVAILABILITY_CHANGED];
    void Promise.all(events.map(event => listen(event, refresh).then(stop => {
      if (current.active) stops.push(stop); else stop();
    }))).then(() => { current.subscribed = true; if (current.active) refresh(); }).catch(() => {
      current.connected = false;
      clear();
    });
    window.addEventListener("blur", clear);
    window.addEventListener("codeterm-peer-switch-reset", reset);
    window.addEventListener("domios:account-changed", refresh);
    window.addEventListener(EVENT_STREAM_LOST, lost);
    window.addEventListener(EVENT_STREAM_READY, ready);
    document.addEventListener("visibilitychange", hide);
    return () => {
      current.active = false;
      current.sequence++;
      current.controller?.abort();
      stops.forEach(stop => stop());
      window.removeEventListener("blur", clear);
      window.removeEventListener("codeterm-peer-switch-reset", reset);
      window.removeEventListener("domios:account-changed", refresh);
      window.removeEventListener(EVENT_STREAM_LOST, lost);
      window.removeEventListener(EVENT_STREAM_READY, ready);
      document.removeEventListener("visibilitychange", hide);
      if (resource.current === current) resource.current = null;
    };
  }, [candidate, invalidate, read]);

  const refreshAfter = useCallback(async (refreshAvailability: () => Promise<void>) => {
    const current = resource.current;
    if (current) { current.paused++; invalidate(current); }
    try {
      await refreshAvailability();
    } finally {
      if (current) {
        current.paused--;
        if (current.active) void read(current);
      }
    }
  }, [invalidate, read]);

  return { signedIn: Boolean(candidate && verified?.active && verified.candidate === candidate && !relayTarget()), refreshAfter };
}
