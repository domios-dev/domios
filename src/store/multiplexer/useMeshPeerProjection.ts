import { useEffect, type RefObject } from "react";
import { invoke, listen } from "../../lib/bridge";
import { EVENT_STREAM_READY } from "../../lib/eventStreamReady";
import { resumeRemoteOutputStreams } from "../../lib/outputStream";
import { createCoalescedWake, PEER_WAKE_EVENT } from "../../lib/peerWakeModel";
import { isMeshDisabledError } from "../../lib/remoteChatState";
import { updateRemoteChatPeers } from "../../lib/remoteChatStatus";
import { resumeRemoteTabEvents } from "../../lib/remoteTabEvents";
import { onResync } from "../../lib/resync";
import type { MeshPeersResponse } from "../../lib/types";
import type { AccountMeshSnapshot } from "../../components/MeshPanel/accountMeshClient";
import { rememberAccountMachineNames, rememberMachineIdentities } from "../../lib/useMeshMachineIdentities";
import { pairedAvailability } from "./pairedWorkspaceProjection";

export interface PairedRoster {
  peers: MeshPeersResponse;
  revision: number;
}

export function peersWithChannelStateChange(
  previous: MeshPeersResponse | null,
  next: MeshPeersResponse,
): string[] {
  if (!previous) return [];
  const prevById = new Map(previous.paired.map(peer => [peer.instance_id, peer]));
  const nextById = new Map(next.paired.map(peer => [peer.instance_id, peer]));
  const changed: string[] = [];
  for (const prev of previous.paired) {
    const current = nextById.get(prev.instance_id);
    if (!current) {
      changed.push(prev.instance_id);
      continue;
    }
    const prevAvailability = pairedAvailability(prev, previous.installations);
    const nextAvailability = pairedAvailability(current, next.installations);
    if (prevAvailability !== nextAvailability
      || prev.public_key !== current.public_key
      || prev.paired_at !== current.paired_at) {
      changed.push(prev.instance_id);
    }
  }
  for (const current of next.paired) {
    if (!prevById.has(current.instance_id)) changed.push(current.instance_id);
  }
  return changed;
}

function offlineMeshPeers(previous: MeshPeersResponse): MeshPeersResponse {
  return {
    ...previous,
    paired: previous.paired.map(peer => (peer.online ? { ...peer, online: false } : peer)),
    installations: previous.installations?.map(row => (row.online ? { ...row, online: false } : row)),
  };
}

export function useMeshPeerProjection(
  remoteProjectionActiveRef: RefObject<boolean>,
  hasPairedPeersRef: RefObject<boolean | null>,
  markRemoteChannelsReconnecting: (peerId?: string) => void,
  requestRemoteRefresh: () => void,
  acceptPairedPeers: (roster: PairedRoster) => void,
  settleInitialRoster: () => void,
) {
  useEffect(() => {
    remoteProjectionActiveRef.current = true;
    let active = true;
    let peerReadGeneration = 0;
    let identityReadGeneration = 0;
    let lastPeers: MeshPeersResponse | null = null;
    let meshUnlisten: (() => void) | undefined;
    let identityUnlisten: (() => void) | undefined;
    const accountUnlisteners: Array<() => void> = [];
    let accountReadGeneration = 0;
    const refreshAccountNames = async () => {
      const generation = ++accountReadGeneration;
      try {
        const account = await invoke<AccountMeshSnapshot>("account_mesh_state");
        if (active && account && generation === accountReadGeneration) rememberAccountMachineNames(account);
      } catch {}
    };
    for (const event of ["account-changed", "account-mesh-changed", "mesh-state-changed"]) {
      void listen(event, refreshAccountNames).then(stop => {
        if (active) {
          accountUnlisteners.push(stop);
          if (event === "account-mesh-changed") void refreshAccountNames();
        } else stop();
      }).catch(() => {
        if (active && event === "account-mesh-changed") void refreshAccountNames();
      });
    }
    let muxUnlisten: (() => void) | undefined;
    const refreshPeers = async (identityOnly = false) => {
      const identityGeneration = ++identityReadGeneration;
      const generation = identityOnly ? peerReadGeneration : ++peerReadGeneration;
      if (!identityOnly) hasPairedPeersRef.current = null;
      let meshDisabled = false;
      try {
        const peers = await invoke<MeshPeersResponse>("mesh_list_peers");
        if (active && generation === peerReadGeneration && Array.isArray(peers?.paired)) {
          const previousPeers = lastPeers;
          lastPeers = peers;
          if (identityGeneration === identityReadGeneration) rememberMachineIdentities(peers);
          if (!identityOnly) {
            for (const peerId of peersWithChannelStateChange(previousPeers, peers)) {
              markRemoteChannelsReconnecting(peerId);
            }
            hasPairedPeersRef.current = peers.paired.length > 0;
            updateRemoteChatPeers(peers);
            acceptPairedPeers({ peers, revision: generation });
            const onlinePeers = peers.paired.filter(peer => peer.online);
            if (onlinePeers.length > 0) {
              resumeRemoteOutputStreams();
              for (const peer of onlinePeers) resumeRemoteTabEvents(peer.instance_id);
            }
          }
        }
      } catch (error) {
        if (active && !identityOnly && generation === peerReadGeneration && isMeshDisabledError(error)) {
          meshDisabled = true;
          if (lastPeers) {
            const previousPeers = lastPeers;
            const offline = offlineMeshPeers(lastPeers);
            lastPeers = offline;
            for (const peerId of peersWithChannelStateChange(previousPeers, offline)) {
              markRemoteChannelsReconnecting(peerId);
            }
            hasPairedPeersRef.current = offline.paired.length > 0;
            updateRemoteChatPeers(offline);
            acceptPairedPeers({ peers: offline, revision: generation });
          }
        }
      }
      if (!identityOnly && active && generation === peerReadGeneration) {
        settleInitialRoster();
        if (!meshDisabled) void requestRemoteRefresh();
      }
    };
    const coalescedWake = createCoalescedWake(refreshPeers);
    const coalescedAccountWake = createCoalescedWake(refreshAccountNames);
    const onMeshStateChanged = () => {
      if (coalescedWake.isRunning()) return;
      void refreshPeers();
    };
    const onStreamWake = () => {
      void coalescedWake.trigger();
      void coalescedAccountWake.trigger();
    };
    window.addEventListener(EVENT_STREAM_READY, onStreamWake);
    window.addEventListener(PEER_WAKE_EVENT, onStreamWake);
    const stopResync = onResync(onStreamWake);
    void listen("mesh-state-changed", onMeshStateChanged).then((fn) => {
      if (active) {
        meshUnlisten = fn;
        void refreshPeers();
      } else fn();
    }).catch(() => { if (active) void refreshPeers(); });
    void listen("mesh-identity-changed", () => { void refreshPeers(true); }).then((fn) => {
      if (active) identityUnlisten = fn;
      else fn();
    });
    void listen("remote-workers-changed", () => {
      void requestRemoteRefresh();
    }).then((fn) => {
      if (active) muxUnlisten = fn;
      else fn();
    });
    return () => {
      active = false;
      remoteProjectionActiveRef.current = false;
      window.removeEventListener(EVENT_STREAM_READY, onStreamWake);
      window.removeEventListener(PEER_WAKE_EVENT, onStreamWake);
      stopResync();
      meshUnlisten?.();
      identityUnlisten?.();
      muxUnlisten?.();
      accountUnlisteners.forEach(stop => stop());
    };
  }, [remoteProjectionActiveRef, hasPairedPeersRef, markRemoteChannelsReconnecting, requestRemoteRefresh, acceptPairedPeers, settleInitialRoster]);
}
