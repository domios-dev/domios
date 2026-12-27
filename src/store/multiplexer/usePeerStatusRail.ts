import { useEffect, useRef } from "react";
import { EVENT_STREAM_READY } from "../../lib/eventStreamReady";
import { peerEventRail, type PeerEvent } from "../../lib/peerEventRail";
import { onResync } from "../../lib/resync";
import { pairedAvailability } from "./pairedWorkspaceProjection";
import type { PairedRoster } from "./useMeshPeerProjection";

export function usePeerStatusRail(roster: PairedRoster | null, wake: (peerId: string, event: PeerEvent) => void) {
  const subscriptions = useRef(new Map<string, { link: string; stop: () => void }>());
  useEffect(() => {
    const active = subscriptions.current;
    const peers = new Map((roster?.peers.paired ?? [])
      .filter(peer => pairedAvailability(peer, roster?.peers.installations) === "reconnecting")
      .map(peer => [peer.instance_id, JSON.stringify([peer.public_key, peer.paired_at])]));
    for (const [peerId, current] of active) {
      if (current.link === peers.get(peerId)) continue;
      current.stop();
      active.delete(peerId);
    }
    for (const [peerId, link] of peers) {
      if (active.has(peerId)) peerEventRail.resume(peerId);
      else active.set(peerId, { link, stop: peerEventRail.subscribe(peerId, link, event => wake(peerId, event)) });
    }
  }, [roster, wake]);
  useEffect(() => {
    const active = subscriptions.current;
    const resumeAll = () => {
      for (const peerId of active.keys()) peerEventRail.resume(peerId, { wake: true });
    };
    const gateway = (event: Event) => {
      if ((event as CustomEvent<{ available?: boolean }>).detail?.available) resumeAll();
    };
    window.addEventListener("codeterm-gateway-state", gateway);
    window.addEventListener(EVENT_STREAM_READY, resumeAll);
    const stopResync = onResync(resumeAll);
    return () => {
      window.removeEventListener("codeterm-gateway-state", gateway);
      window.removeEventListener(EVENT_STREAM_READY, resumeAll);
      stopResync();
      for (const { stop } of active.values()) stop();
      active.clear();
    };
  }, []);
}
