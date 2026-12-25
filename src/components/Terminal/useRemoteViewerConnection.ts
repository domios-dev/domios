import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import { remoteMachineName } from "../../lib/remoteChatState";
import type { Tab } from "../../lib/types";
import { usePairedWorkspaceInventory } from "../../store/multiplexer/context";
import { useRemoteChatStatus } from "../../lib/remoteChatStatus";
import { remotePeerVerifiedOnline, remoteViewerConnectionState, remoteViewerObservation, remoteViewerSendUnavailableReason } from "./remoteViewerStatus";

export function useRemoteViewerConnection(tabId: string, tab: Tab | null | undefined) {
  const peerId = parseCompositeTabId(tabId)?.peerId ?? tab?.remote_peer_id ?? null;
  const inventory = usePairedWorkspaceInventory();
  const observation = remoteViewerObservation(inventory.generals, inventory.browse, tabId, peerId);
  const remote = useRemoteChatStatus(tabId, peerId);
  const connectionState = peerId
    ? remoteViewerConnectionState(observation?.availability, tab?.remote_channels?.chat, remote.state)
    : null;
  const state = connectionState === "reconnecting" ? null : connectionState;
  const general = peerId ? inventory.generals.find(item => item.peerId === peerId) : undefined;
  const peerIdentity = general && general.account !== undefined && general.publicKey
    ? { account: general.account, peerPublicKey: general.publicKey, pairedAt: general.pairedAt ?? "" }
    : null;
  const peerVerifiedOnline = remotePeerVerifiedOnline({ general, connectionState, peer: remote.peer });
  const tabPresentInLiveInventory = Boolean(
    peerVerifiedOnline && (
      general?.sessions.some(item => item.viewerId === tabId)
      || inventory.peerWorkspaces?.some(ws => ws.peerId === peerId
        && (ws.tabs.some(item => item.viewerId === tabId) || ws.hiddenTabs?.some(item => item.viewerId === tabId)))
    ),
  );
  const machine = remoteMachineName(peerId ?? "", observation?.name, remote.peer?.name, tab?.remote_peer_name);

  return {
    peerId,
    peer: remote.peer,
    peerIdentity,
    peerVerifiedOnline,
    tabPresentInLiveInventory,
    failure: remote.failure,
    state,
    connectionState,
    observation,
    machine,
    sendUnavailableReason: remoteViewerSendUnavailableReason(connectionState, machine),
  };
}

export type RemoteViewerConnection = ReturnType<typeof useRemoteViewerConnection>;
