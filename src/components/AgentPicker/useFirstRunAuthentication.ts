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
  key: string;
  providerId: string;
  active: boolean;
  connected: boolean;
  subscribed: boolean;
  paused: number;
  sequence: number;
  controller: AbortController | null;
}

const candidateIdentities = new WeakMap<ProviderDescriptor, number>();
let nextCandidateIdentity = 0;

function authenticationCandidateKey(candidate: ProviderDescriptor | null): string {
  if (!candidate) return "";
  let identity = candidateIdentities.get(candidate);
  if (identity === undefined) {
    identity = ++nextCandidateIdentity;
    candidateIdentities.set(candidate, identity);
  }
  return `${candidate.id}:${identity}`;
}

export function useFirstRunAuthentication(candidate: ProviderDescriptor | null) {
  const candidateRef = useRef(candidate);
  candidateRef.current = candidate;
  const candidateKey = authenticationCandidateKey(candidate);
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
        "GET", `/api/agents/general/first-run-auth/${encodeURIComponent(current.providerId)}`,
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
    const selectedCandidate = candidateRef.current;
    if (!candidateKey || !selectedCandidate) { resource.current = null; return; }
    const current: AuthenticationResource = {
      candidate: selectedCandidate, key: candidateKey, providerId: selectedCandidate.id,
      active: true, connected: currentEventStreamId() !== null, subscribed: false, paused: 0, sequence: 0, controller: null,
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
  }, [candidateKey, invalidate, read]);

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

  return { signedIn: Boolean(candidate && verified?.active && verified.key === candidateKey && verified.candidate === candidate && !relayTarget()), refreshAfter };
}
