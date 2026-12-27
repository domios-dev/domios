import { invoke } from "../../lib/bridge";
import { isGeneralAgent } from "../../lib/roleKind";
import type { MeshPeersResponse, MultiplexerState, Tab } from "../../lib/types";
import { isPairedMainTab, pairedPeerIdentity, projectPairedGeneral } from "../../store/multiplexer/pairedWorkspaceProjection";
import { displayTitleForTab } from "../../store/multiplexer/tree";
import { toWorkspaceAppAgentTab, type AppAskTabCandidate } from "./workspaceAppAskModel";
import { t } from "../../i18n";

const PEER_ASK_LOOKUP_TIMEOUT_MS = 8_000;

export interface PeerAskInventory {
  machineName: string;
  reachable: boolean;
  tabs: readonly AppAskTabCandidate[];
  general: AppAskTabCandidate | null;
}

export interface AppAskPeerDeps {
  loadPeerInventory?: (peerId: string) => Promise<PeerAskInventory>;
}

function isOwnAgentTab(tab: Tab): boolean {
  if (tab.hidden || tab.id.startsWith("mesh:") || tab.remote_peer_id || tab.remote_tab_id) return false;
  return Boolean(tab.agent_type) || tab.backing?.kind === "chat_backend";
}

export function peerAskInventoryFromSnapshot(
  peerId: string,
  machineName: string,
  snapshot: MultiplexerState,
): PeerAskInventory {
  const agents = Object.values(snapshot.tabs).filter(isOwnAgentTab);
  const main = projectPairedGeneral(peerId, snapshot).find(({ tab }) => isPairedMainTab(tab) && isOwnAgentTab(tab))?.tab;
  const general = agents.find((tab) => isGeneralAgent(tab)) ?? main;
  const candidate = (tab: Tab) => toWorkspaceAppAgentTab(tab, displayTitleForTab(tab));
  return {
    machineName,
    reachable: true,
    tabs: agents.map(candidate),
    general: general ? candidate(general) : null,
  };
}

async function readPeerMachineName(peerId: string): Promise<string> {
  try {
    const roster = await invoke<MeshPeersResponse>("mesh_list_peers");
    const peer = roster.paired.find((item) => item.instance_id === peerId);
    return peer ? pairedPeerIdentity(peer, roster.installations).name : "the remote machine";
  } catch {
    return "the remote machine";
  }
}

export async function loadPeerAskInventory(peerId: string): Promise<PeerAskInventory> {
  const [machineName, snapshot] = await Promise.all([
    readPeerMachineName(peerId),
    invoke<MultiplexerState>("mesh_peer_mux_state", {
      peerId,
      signal: AbortSignal.timeout(PEER_ASK_LOOKUP_TIMEOUT_MS),
    }).catch(() => null),
  ]);
  return snapshot
    ? peerAskInventoryFromSnapshot(peerId, machineName, snapshot)
    : { machineName, reachable: false, tabs: [], general: null };
}

export function appAskNoTargetNotice(peer: PeerAskInventory | null | undefined): string {
  if (!peer) return t("No agent owns this app, and General isn’t running.");
  return peer.reachable
    ? t("No agent owns this app, and General isn’t running on {machineName}.", { machineName: peer.machineName })
    : t("Couldn’t reach {machineName} to find an agent for this app.", { machineName: peer.machineName });
}
