import { invoke } from "../bridge";
import { failureMessage } from "../../components/MeshPanel/accountMachines";
import type { AccountMeshFailure } from "../../components/MeshPanel/accountMeshClient";
import { cleanMachineName, type MeshIdentityProjection } from "../machineIdentity";
import { machinePlacementChoicesFromPeers, type MachinePlacementChoice } from "../machinePlacement";
import { RELAY_PROTOCOL_VERSION } from "../types";
import { msg, t } from "../../i18n";

type MeshPeersResponse = import("../../../gen/MeshPeersResponse").MeshPeersResponse;
type PairedPeer = import("../../../gen/PairedPeer").PairedPeer;

export interface HostPeer { id: string; name: string }

/** Peers that can host a Team, or the plain reason none is listed. */
export interface HostPeerListing { peers: HostPeer[]; reason: string | null; machines?: MachinePlacementChoice[] }

/** A workspace on the peer the Team can start in. */
export interface PeerWorkspace { id: string; name: string }

export const NO_HOST_PEER = msg("No paired machine with Full access is online.");

/** Peers that can host a Team: paired, online, and with Full access. */
export function hostPeersOf(paired: readonly Pick<PairedPeer, "instance_id" | "instance_name" | "online" | "access_level">[]): HostPeer[] {
  return paired
    .filter((peer) => peer.online && peer.access_level === "full")
    .map((peer) => ({ id: peer.instance_id, name: cleanMachineName(peer.instance_name, peer.instance_id) ?? t("Paired machine") }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** An empty list says why: this machine's own account-mesh refusal comes first. */
export function emptyHostReason(refusal: AccountMeshFailure | null | undefined): string {
  return refusal ? t("This machine can't reach your account mesh: {reason}", { reason: failureMessage(refusal) }) : t(NO_HOST_PEER);
}

export function hostListingFailure(error: unknown): string {
  return t("This machine can't list its paired machines: {error}", { error: error instanceof Error ? error.message : String(error) });
}

export async function listHostPeers(): Promise<HostPeerListing> {
  const response = await invoke<MeshPeersResponse & MeshIdentityProjection>("mesh_list_peers");
  const peers = hostPeersOf(response.paired ?? []);
  const machines = machinePlacementChoicesFromPeers(
    response.local_instance_name,
    response.local_machine_identity,
    (response.paired ?? []).map((peer) => ({
      id: peer.instance_id,
      name: peer.instance_name,
      online: peer.online,
      accessLevel: peer.access_level,
      relayProtocolVersion: peer.relay_protocol_version,
      identity: response.machine_identities?.[peer.instance_id],
    })),
  );
  if (peers.length > 0) return { peers, reason: null, machines };
  const mesh = await invoke<{ last_refusal?: AccountMeshFailure | null }>("account_mesh_state").catch(() => null);
  return { peers, reason: emptyHostReason(mesh?.last_refusal), machines };
}

export function placementMachinesFromHostPeers(peers: readonly HostPeer[]): MachinePlacementChoice[] {
  return machinePlacementChoicesFromPeers("This machine", undefined, peers.map((peer) => ({
    id: peer.id,
    name: peer.name,
    online: true,
    accessLevel: "full",
    relayProtocolVersion: RELAY_PROTOCOL_VERSION,
  })));
}

/** The peer's own workspaces a Team can join; its protected home workspace is not one of them. */
export function peerWorkspacesOf(raw: unknown): PeerWorkspace[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is { id: string; name?: string; protected?: boolean } =>
      typeof item?.id === "string" && item.protected !== true)
    .map((item) => ({ id: item.id, name: item.name || item.id }));
}

export async function listPeerWorkspaces(peerId: string): Promise<PeerWorkspace[]> {
  return peerWorkspacesOf(await invoke<unknown>("mesh_peer_workspaces_list", { peerId }));
}

/** Creates a provisioned workspace on the peer without moving its owner's focus; returns its id. */
export async function createPeerWorkspace(peerId: string, name: string): Promise<string> {
  const created = await invoke<{ id?: string; workspace_id?: string }>("mesh_peer_workspace_create", { peerId, name });
  const id = created?.id ?? created?.workspace_id;
  if (!id) throw new Error("the peer created no workspace");
  return id;
}
