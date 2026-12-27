import { frontendCacheRepository, frontendCacheScope, type FrontendCacheRecord } from "../../lib/frontendCacheRecords";
import { tabSessionBound } from "../../lib/tabFailure";
import { isGeneralAgent } from "../../lib/roleKind";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import type { Tab, Team, Workspace } from "../../lib/types";
import type { BrowsedWorkspace, ObservedPeerTab } from "./pairedWorkspaceProjection";

export interface CachedPeerGeneral {
  publicKey: string;
  sessions: ObservedPeerTab[];
  workspaces?: BrowsedWorkspace[];
}

export const pairedGeneralCacheScope = (accountId: string) => frontendCacheScope(`codeterm:paired-general:${accountId}`);
const schemaVersion = 1;
const MAX_CACHED_SESSIONS_PER_PEER = 64;
const MAX_CACHED_WORKSPACES_PER_PEER = 64;
const MAX_CACHED_TEAMS_PER_WORKSPACE = 64;
const MAX_CACHED_TABS_PER_WORKSPACE = 128;

export async function readPairedGeneralCache(scope: string): Promise<ReadonlyMap<string, CachedPeerGeneral>> {
  const snapshot = await frontendCacheRepository.read(scope).catch(() => null);
  const peers = new Map<string, CachedPeerGeneral>();
  if (snapshot?.manifest.metadata.schemaVersion !== schemaVersion) return peers;
  for (const record of snapshot.records) {
    const value = record.value as Partial<CachedPeerGeneral> | null;
    if (record.kind !== "peer" || typeof value?.publicKey !== "string" || !Array.isArray(value.sessions)) continue;
    const sessions = value.sessions
      .slice(0, MAX_CACHED_SESSIONS_PER_PEER)
      .filter(session => {
        const identity = parseCompositeTabId(session?.viewerId);
        return session?.tab && identity?.peerId === record.id
          && identity.remoteTabId === session.tab.id && isGeneralAgent(session.tab);
      })
      .map(cachedSession);
    const workspaces = readCachedWorkspaces(record.id, value.workspaces);
    peers.set(record.id, {
      publicKey: value.publicKey,
      sessions,
      ...(workspaces !== undefined ? { workspaces } : {}),
    });
  }
  return peers;
}

function cachedSession({ viewerId, tab, status }: ObservedPeerTab): ObservedPeerTab {
  const {
    id, title, description, protected: protectedTab, tab_type, role, role_profile, role_label,
    agent_type, sort_order, frozen, slept_at_ms, boot_stage,
  } = tab;
  const row: Tab = {
    id, title, description, protected: protectedTab, tab_type, role, role_profile, role_label, agent_type,
    sort_order, frozen, slept_at_ms, boot_stage, session_bound: tabSessionBound(tab), cwd: null, pty_id: null,
  };
  return { viewerId, tab: row, status };
}

function cachedWorkspaceTab({ viewerId, tab, status, peerId }: ObservedPeerTab): ObservedPeerTab {
  const base = cachedSession({ viewerId, tab, status });
  const { workspace_id, team_id, parent_tab_id, hidden, show_in_tabbar, icon } = tab;
  const row: Tab = {
    ...base.tab,
    ...(workspace_id ? { workspace_id } : {}),
    ...(team_id ? { team_id } : {}),
    ...(parent_tab_id ? { parent_tab_id } : {}),
    ...(hidden !== undefined ? { hidden } : {}),
    ...(show_in_tabbar !== undefined ? { show_in_tabbar } : {}),
    ...(icon ? { icon } : {}),
  };
  return { viewerId, tab: row, status, ...(peerId ? { peerId } : {}) };
}

function cachedTeam(peerId: string, workspaceId: string, team: Team): Team {
  const lifecycle = team.lifecycle === "forming" || team.lifecycle === "active" || team.lifecycle === "closing"
    ? team.lifecycle
    : "active";
  return {
    id: team.id,
    name: typeof team.name === "string" ? team.name : null,
    lifecycle,
    created_at: typeof team.created_at === "number" ? team.created_at : 0,
    workspace_id: workspaceId,
    remote_peer_id: peerId,
  };
}

function cachedWorkspace(peerId: string, entry: BrowsedWorkspace): BrowsedWorkspace {
  const tabs = entry.tabs.slice(0, MAX_CACHED_TABS_PER_WORKSPACE).map(cachedWorkspaceTab);
  const teams = entry.teams
    .slice(0, MAX_CACHED_TEAMS_PER_WORKSPACE)
    .map(team => cachedTeam(peerId, entry.workspace.id, team));
  const workspace: Workspace = {
    id: entry.workspace.id,
    name: entry.workspace.name,
    tabs: entry.workspace.tabs.slice(0, MAX_CACHED_TABS_PER_WORKSPACE),
    active_tab_id: entry.workspace.active_tab_id ?? null,
    cwd: null,
    protected: false,
    sort_order: entry.workspace.sort_order ?? 0,
  };
  return {
    peerId,
    workspace,
    teams,
    tabs,
    tabIds: tabs.map(session => session.viewerId),
    ...(entry.selected === true ? { selected: true } : {}),
  };
}

function readCachedWorkspaces(peerId: string, raw: unknown): BrowsedWorkspace[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const result: BrowsedWorkspace[] = [];
  for (const entry of raw.slice(0, MAX_CACHED_WORKSPACES_PER_PEER)) {
    const candidate = entry as Partial<BrowsedWorkspace> | null;
    const ws = candidate?.workspace;
    if (!candidate || candidate.peerId !== peerId || !ws || typeof ws.id !== "string"
      || typeof ws.name !== "string" || ws.protected === true || !Array.isArray(candidate.tabs)) continue;
    const tabs = candidate.tabs
      .slice(0, MAX_CACHED_TABS_PER_WORKSPACE)
      .filter((session): session is ObservedPeerTab => {
        const identity = parseCompositeTabId(session?.viewerId);
        if (!session?.tab || !identity || identity.remoteTabId !== session.tab.id) return false;
        return session.peerId ? identity.peerId === session.peerId : identity.peerId === peerId;
      })
      .map(cachedWorkspaceTab);
    const teams = Array.isArray(candidate.teams)
      ? candidate.teams
        .slice(0, MAX_CACHED_TEAMS_PER_WORKSPACE)
        .filter((team): team is Team => Boolean(team && typeof team.id === "string" && team.workspace_id === ws.id))
        .map(team => cachedTeam(peerId, ws.id, team))
      : [];
    result.push({
      peerId,
      workspace: {
        id: ws.id,
        name: ws.name,
        tabs: Array.isArray(ws.tabs)
          ? ws.tabs.filter((id): id is string => typeof id === "string").slice(0, MAX_CACHED_TABS_PER_WORKSPACE)
          : [],
        active_tab_id: typeof ws.active_tab_id === "string" ? ws.active_tab_id : null,
        cwd: null,
        protected: false,
        sort_order: typeof ws.sort_order === "number" ? ws.sort_order : 0,
      },
      teams,
      tabs,
      tabIds: tabs.map(session => session.viewerId),
      ...(candidate.selected === true ? { selected: true } : {}),
    });
  }
  return result;
}

export async function writePairedGeneralCache(scope: string, peers: ReadonlyMap<string, CachedPeerGeneral>): Promise<void> {
  const records: FrontendCacheRecord[] = Array.from(peers, ([id, value]) => ({
    kind: "peer",
    id,
    value: {
      publicKey: value.publicKey,
      sessions: value.sessions.slice(0, MAX_CACHED_SESSIONS_PER_PEER).map(cachedSession),
      ...(value.workspaces !== undefined
        ? { workspaces: value.workspaces.slice(0, MAX_CACHED_WORKSPACES_PER_PEER).map(ws => cachedWorkspace(id, ws)) }
        : {}),
    },
  }));
  await frontendCacheRepository.write(scope, records, { schemaVersion }).catch(() => {});
}
