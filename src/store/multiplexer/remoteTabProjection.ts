import type { Tab, TabStatus } from "../../lib/types";
import { projectAttachedRemoteTab, remoteViewerIdentity, type RemotePeerTabs } from "../../lib/remoteTabPortal";

export function shouldRefreshRemoteTabs(
  hasPairedPeers: boolean | null,
  ...tabs: Readonly<Record<string, Tab>>[]
): boolean {
  return hasPairedPeers !== false
    || tabs.some((record) => Object.values(record).some((tab) => Boolean(tab.remote_peer_id)));
}

/** The local fields the ordinary projection copies into remote viewers: each controller's title, workspace and team. */
export function remoteControllerSignature(tabs: Readonly<Record<string, Tab>>): string {
  const controllers = new Set<string>();
  for (const tab of Object.values(tabs)) {
    if (tab.remote_peer_id && tab.parent_tab_id) controllers.add(tab.parent_tab_id);
  }
  return JSON.stringify([...controllers].sort().map((id) => {
    const controller = tabs[id];
    return [id, controller?.title ?? null, controller?.workspace_id ?? null, controller?.team_id ?? null];
  }));
}

export function remoteTabsFromOrdinaryProjection(tabs: Tab[]): Record<string, Tab> {
  return Object.fromEntries(
    tabs.filter(remoteViewerIdentity).map(tab => [tab.id, tab]),
  );
}

/**
 * The peer's own current record decides each attachment: its session, launch stage, agent state and PTY. Only this
 * machine's placement and channel availability are kept, so a tab attached while launching follows its peer.
 */
export function applyRemotePeerAgentStates(
  projected: Record<string, Tab>,
  peer: RemotePeerTabs,
): Record<string, Tab> {
  const tabs = { ...projected };
  for (const source of peer.tabs) {
    const id = `mesh:${peer.peer_id}/${source.id}`;
    const tab = tabs[id];
    if (tab?.remote_peer_id !== peer.peer_id || tab.remote_tab_id !== source.id) continue;
    const current = projectAttachedRemoteTab(source, { peer_id: peer.peer_id, peer_name: tab.remote_peer_name ?? peer.peer_name }, tab.workspace_id ?? "");
    const channels = tab.remote_channels
      ? {
          ...tab.remote_channels,
          ...(tab.remote_channels.control === "reconnecting" ? { control: "available" as const } : {}),
        }
      : current.remote_channels;
    const remoteWorkspaceId = current.remote_workspace_id ?? tab.remote_workspace_id;
    tabs[id] = {
      ...current,
      workspace_id: tab.workspace_id,
      ...(remoteWorkspaceId ? { remote_workspace_id: remoteWorkspaceId } : {}),
      remote_channels: channels,
    };
  }
  return tabs;
}

/** An attachment whose tab the answering peer no longer lists is gone there, so it leaves here too. */
export function withoutVanishedAttachments(
  projected: Record<string, Tab>,
  attachments: readonly Tab[],
  peer: RemotePeerTabs,
): Record<string, Tab> {
  const listed = new Set(peer.tabs.map((source) => source.id));
  const tabs = { ...projected };
  for (const tab of attachments) {
    if (tab.remote_peer_id === peer.peer_id && !listed.has(tab.remote_tab_id ?? "")) delete tabs[tab.id];
  }
  return tabs;
}

const PEER_STATUS: Readonly<Record<string, TabStatus>> = {
  working: "Working", question: "Waiting", idle: "Idle", error: "Error", exited: "Dead",
};

/** A remote Team member's activity comes from its own row; an unobserved member has none. */
export function remoteMemberStatuses(tabs: Readonly<Record<string, Tab>>): Record<string, TabStatus | null> {
  return Object.fromEntries(Object.values(tabs)
    .filter((tab) => tab.remote_team_member)
    .map((tab) => [tab.id, PEER_STATUS[tab.status ?? ""] ?? null]));
}

export interface RemoteTabProjection {
  tabs: Record<string, Tab>;
  statuses: Record<string, TabStatus | null>;
}

export async function refreshAttachedRemoteAgentStates(
  projected: Record<string, Tab>,
  ordinary: Record<string, Tab>,
  readPeer: (peerId: string) => Promise<RemotePeerTabs>,
): Promise<RemoteTabProjection> {
  const attachments = Object.values(projected).filter((tab) => !ordinary[tab.id] && tab.remote_peer_id);
  const peerIds = [...new Set(attachments.map((tab) => tab.remote_peer_id!))];
  const peers = await Promise.allSettled(peerIds.map(readPeer));
  let tabs = projected;
  const statuses: Record<string, TabStatus | null> = {};
  for (const [index, peer] of peers.entries()) {
    if (peer.status !== "fulfilled" || peer.value.peer_id !== peerIds[index]) continue;
    for (const source of peer.value.tabs) {
      const id = `mesh:${peer.value.peer_id}/${source.id}`;
      const attachment = tabs[id];
      if (attachment?.remote_peer_id !== peer.value.peer_id || attachment.remote_tab_id !== source.id) continue;
      statuses[id] = peer.value.tab_statuses?.[source.id] ?? null;
    }
    tabs = withoutVanishedAttachments(applyRemotePeerAgentStates(tabs, peer.value), attachments, peer.value);
  }
  return { tabs, statuses };
}

/**
 * Reconciles a completed remote projection with concurrent ref updates while the read was in flight.
 * Peer tab reads prove `control` and tab metadata only — never overwrite `output` or `chat` channels updated in flight.
 */
export function reconcileInFlightRemoteProjection(
  starting: Readonly<Record<string, Tab>>,
  attached: Readonly<Record<string, Tab>>,
  current: Readonly<Record<string, Tab>>,
  projectionTabs: Readonly<Record<string, Tab>>,
  ordinaryRemote: Readonly<Record<string, Tab>>,
): { kept: Record<string, Tab>; tabs: Record<string, Tab> } {
  const tabs: Record<string, Tab> = { ...projectionTabs };
  const kept: Record<string, Tab> = {};
  for (const [id, tab] of Object.entries({ ...starting, ...current })) {
    if (current[id] !== attached[id]) {
      const latest = current[id];
      if (!latest) {
        if (!ordinaryRemote[id]) delete tabs[id];
        continue;
      }
      const projected = projectionTabs[id];
      if (!projected) {
        kept[id] = latest;
        tabs[id] = latest;
        continue;
      }
      const beforeChannels = attached[id]?.remote_channels;
      const currentChannels = latest.remote_channels;
      const mergedChannels = currentChannels
        ? {
            ...(projected.remote_channels ?? currentChannels),
            ...(currentChannels.output !== undefined ? { output: currentChannels.output } : {}),
            ...(currentChannels.chat !== undefined ? { chat: currentChannels.chat } : {}),
            ...(currentChannels.control !== beforeChannels?.control ? { control: currentChannels.control } : {}),
          }
        : projected.remote_channels;
      const merged = mergedChannels ? { ...projected, remote_channels: mergedChannels } : projected;
      kept[id] = merged;
      tabs[id] = merged;
      continue;
    }
    const resolved = projectionTabs[id];
    if (resolved) kept[id] = resolved ?? tab;
  }
  return { kept, tabs };
}
