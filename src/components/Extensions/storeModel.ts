import type { Tab, Team, Workspace } from "../../lib/types";
import type { ActiveAppInstance, SavedWorkspaceApp, WorkspaceAppSource } from "../../lib/workspaceApps";
import type { TemplateSummary } from "../../lib/teamTemplates/startModel";
import type { CatalogEntry } from "./pluginCatalog";
import { capabilityKeys, catalogKindLabel } from "./pluginCatalog";
import { pluginCapabilityLabel } from "./CapabilityChip";
import type { ChannelRecord } from "./types";

export type StoreSection = "apps" | "teams" | "plugins";
export type AppsFilter = "all" | "running" | "general" | "teams" | "agents";
export type TeamsFilter = "all" | "running" | "templates";
export type CardStatusKind = "running" | "installed" | "idle" | "error";

export const CORE_CHANNEL = "codeterm-core";
export const PLUGINS_CHANNEL = "codeterm-plugins";
export const PROTECTED_CHANNELS = new Set([CORE_CHANNEL, PLUGINS_CHANNEL]);

export function sectionTitle(section: StoreSection): string {
  switch (section) {
    case "apps":
      return "Apps";
    case "teams":
      return "Teams";
    case "plugins":
      return "Plugins";
  }
}

export function sectionSearchPlaceholder(section: StoreSection): string {
  switch (section) {
    case "apps":
      return "Search apps…";
    case "teams":
      return "Search teams…";
    case "plugins":
      return "Search plugins…";
  }
}

export function sectionEmptyNoun(section: StoreSection): string {
  return section;
}

export function isOfficialPlugin(entry: CatalogEntry): boolean {
  return entry.verified || entry.system || entry.channel === CORE_CHANNEL || entry.channel === PLUGINS_CHANNEL;
}

export function pluginPublisherName(entry: CatalogEntry): string {
  if (isOfficialPlugin(entry)) return "Domios";
  if (entry.dev) return "Workspace";
  if (entry.channel) return entry.channel;
  return "Community";
}

export function pluginVersionText(entry: CatalogEntry, updateAvailable = entry.updateAvailable): string {
  if (updateAvailable && entry.version && entry.remoteVersion && entry.version !== entry.remoteVersion) {
    return `${entry.version} → ${entry.remoteVersion}`;
  }
  const version = entry.version ?? entry.remoteVersion ?? "";
  return version ? `v${version}` : "";
}

export function pluginAddsSummary(entry: CatalogEntry): string | null {
  const keys = capabilityKeys(entry.capabilities);
  if (keys.length === 0) return null;
  const labels = keys.slice(0, 3).map((key) => pluginCapabilityLabel(key));
  return `Adds: ${labels.join(", ")}`;
}

export function pluginDescription(entry: CatalogEntry): string {
  return entry.pitch?.trim() || entry.description?.trim() || `Domios ${catalogKindLabel(entry)}.`;
}

export function selectFeaturedPlugins(entries: readonly CatalogEntry[], limit = 3): CatalogEntry[] {
  const uninstalled = entries.filter((entry) => !entry.installed && entry.inMarketplace);
  const sorted = [...uninstalled].sort((a, b) => {
    const aOfficial = isOfficialPlugin(a) ? 0 : 1;
    const bOfficial = isOfficialPlugin(b) ? 0 : 1;
    if (aOfficial !== bOfficial) return aOfficial - bOfficial;
    return a.displayName.localeCompare(b.displayName);
  });
  return sorted.slice(0, limit);
}

export interface PluginGroup {
  key: string;
  label: string;
  channel?: string;
  installedCount: number;
  entries: CatalogEntry[];
}

function pluginChannelLabel(channel: string): string {
  if (channel === CORE_CHANNEL) return "Core";
  if (channel === PLUGINS_CHANNEL) return "Domios Official";
  return channel;
}

function pluginGroupRank(group: { key: string; label: string }): string {
  if (group.key === `channel:${CORE_CHANNEL}`) return "0";
  if (group.key === "bundled") return "1";
  if (group.key === "workspace") return "2";
  if (group.key === `channel:${PLUGINS_CHANNEL}`) return "3";
  if (group.key.startsWith("channel:")) return `4:${group.label}`;
  return "5";
}

export function groupPlugins(entries: readonly CatalogEntry[], excludeIds?: ReadonlySet<string>): PluginGroup[] {
  const groups = new Map<string, PluginGroup>();
  for (const entry of entries) {
    if (excludeIds?.has(entry.id)) continue;
    const key = entry.channel
      ? `channel:${entry.channel}`
      : entry.dev
        ? "workspace"
        : entry.system
          ? "bundled"
          : entry.installed
            ? "installed"
            : "marketplace";
    const label = entry.channel
      ? pluginChannelLabel(entry.channel)
      : entry.dev
        ? "Workspace"
        : entry.system
          ? "Core"
          : entry.installed
            ? "Installed"
            : "Marketplace";
    const group = groups.get(key) ?? {
      key,
      label,
      channel: entry.channel ?? undefined,
      installedCount: 0,
      entries: [],
    };
    group.entries.push(entry);
    if (entry.installed) group.installedCount += 1;
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => pluginGroupRank(a).localeCompare(pluginGroupRank(b)));
}

export function filterChannels(channels: readonly ChannelRecord[], query: string): ChannelRecord[] {
  const q = query.trim().toLowerCase();
  const rank = (channel: ChannelRecord) => {
    if (channel.name === CORE_CHANNEL) return "0";
    if (channel.name === PLUGINS_CHANNEL) return "1";
    if (channel.system) return `2:${channel.name}`;
    return `3:${channel.name}`;
  };
  return [...channels]
    .filter((channel) => !q || `${channel.name} ${channel.url} ${channel.kind}`.toLowerCase().includes(q))
    .sort((a, b) => rank(a).localeCompare(rank(b)));
}

export type AppOwnerKind = "general" | "team" | "agent";

export interface StoreAppWireExtra {
  owner_kind?: string | null;
  scope?: string | null;
  team_id?: string | null;
  owner_team_id?: string | null;
  owner_tab_id?: string | null;
  owner_name?: string | null;
  bundled_by_team?: string | null;
  bundled_by_team_name?: string | null;
  agent_type?: string | null;
}

export type StoreActiveApp = ActiveAppInstance & StoreAppWireExtra;
export type StoreSavedApp = SavedWorkspaceApp & StoreAppWireExtra;

export interface StoreAppsListResponse {
  active: StoreActiveApp[];
  saved: StoreSavedApp[];
}

export interface StoreAppItem {
  id: string;
  key: string;
  title: string;
  description: string;
  icon: string | null;
  workspaceId: string;
  slug: string | null;
  status: "running" | null;
  ownerKind: AppOwnerKind;
  ownerId: string;
  ownerName: string;
  teamId: string | null;
  ownerTabId: string | null;
  agentType: string | null;
  bundledByTeam: string | null;
  bundledByTeamName: string | null;
  openHandles: string[];
  source: WorkspaceAppSource;
  protocolVersion: number;
  activeInstance: StoreActiveApp | null;
  savedApp: StoreSavedApp | null;
}

export interface StoreAppGroup {
  key: string;
  kind: AppOwnerKind;
  title: string;
  countLabel: string;
  teamId: string | null;
  workspaceId: string | null;
  agentType: string | null;
  items: StoreAppItem[];
}

export interface MuxContextSnapshot {
  workspaces: readonly Workspace[];
  teams: readonly Team[];
  tabs: Readonly<Record<string, Tab>>;
  activeWorkspaceId: string | null;
}

function resolveAppOwner(
  record: StoreAppWireExtra & {
    workspace_id: string;
    controller_tab_id?: string | null;
    controller_tab_title?: string | null;
  },
  mux: MuxContextSnapshot,
): {
  ownerKind: AppOwnerKind;
  ownerId: string;
  ownerName: string;
  teamId: string | null;
  ownerTabId: string | null;
  agentType: string | null;
  bundledByTeamName: string | null;
} {
  const teamsById = new Map(mux.teams.map((team) => [team.id, team]));
  const workspacesById = new Map(mux.workspaces.map((ws) => [ws.id, ws]));
  const generalWorkspace = mux.workspaces.find((ws) => ws.protected) ?? null;

  const rawKind = (record.owner_kind ?? record.scope ?? "").trim().toLowerCase();
  const explicitTeamId = record.team_id ?? record.owner_team_id ?? null;
  const bundledTeamId = record.bundled_by_team ?? null;
  const bundledTeam = bundledTeamId ? teamsById.get(bundledTeamId) : null;
  const bundledByTeamName = record.bundled_by_team_name?.trim() || bundledTeam?.name?.trim() || bundledTeamId;

  const explicitTabId = record.owner_tab_id ?? record.controller_tab_id ?? null;
  const ownerTab = explicitTabId ? mux.tabs[explicitTabId] : undefined;

  if (rawKind === "team" || explicitTeamId || (!rawKind && bundledTeamId)) {
    const teamId = explicitTeamId ?? bundledTeamId ?? record.workspace_id;
    const team = teamsById.get(teamId);
    const workspace = workspacesById.get(record.workspace_id);
    const ownerName = record.owner_name?.trim() || team?.name?.trim() || bundledByTeamName || workspace?.name?.trim() || teamId;
    return {
      ownerKind: "team",
      ownerId: `team:${teamId}`,
      ownerName,
      teamId,
      ownerTabId: null,
      agentType: null,
      bundledByTeamName,
    };
  }

  if (rawKind === "agent" || explicitTabId) {
    const tabId = explicitTabId ?? "agent";
    const ownerName = record.owner_name?.trim() || ownerTab?.title?.trim() || record.controller_tab_title?.trim() || tabId;
    return {
      ownerKind: "agent",
      ownerId: `agent:${tabId}`,
      ownerName,
      teamId: null,
      ownerTabId: explicitTabId,
      agentType: record.agent_type ?? ownerTab?.agent_type ?? null,
      bundledByTeamName,
    };
  }

  if (
    rawKind === "general" ||
    record.workspace_id === "general" ||
    (generalWorkspace && record.workspace_id === generalWorkspace.id)
  ) {
    return {
      ownerKind: "general",
      ownerId: "general",
      ownerName: "General",
      teamId: null,
      ownerTabId: null,
      agentType: null,
      bundledByTeamName,
    };
  }

  const workspaceTeams = mux.teams.filter((team) => team.workspace_id === record.workspace_id);
  if (workspaceTeams.length === 1) {
    const team = workspaceTeams[0];
    return {
      ownerKind: "team",
      ownerId: `team:${team.id}`,
      ownerName: record.owner_name?.trim() || team.name?.trim() || workspacesById.get(record.workspace_id)?.name?.trim() || team.id,
      teamId: team.id,
      ownerTabId: null,
      agentType: null,
      bundledByTeamName,
    };
  }

  return {
    ownerKind: "general",
    ownerId: "general",
    ownerName: "General",
    teamId: null,
    ownerTabId: null,
    agentType: null,
    bundledByTeamName,
  };
}

export function buildStoreAppItems(
  response: StoreAppsListResponse,
  mux: MuxContextSnapshot,
): StoreAppItem[] {
  const active = Array.isArray(response.active) ? response.active : [];
  const saved = Array.isArray(response.saved) ? response.saved : [];
  const items: StoreAppItem[] = [];
  const matchedActiveIds = new Set<string>();

  for (const savedApp of saved) {
    const running = active.find(
      (instance) => instance.workspace_id === savedApp.workspace_id && instance.slug === savedApp.slug,
    ) ?? null;
    if (running) matchedActiveIds.add(running.app_id);

    const savedWorkspaceId = savedApp.workspace_id ?? running?.workspace_id ?? "";
    const mergedWire: StoreAppWireExtra & {
      workspace_id: string;
      controller_tab_id?: string | null;
      controller_tab_title?: string | null;
    } = {
      workspace_id: savedWorkspaceId,
      owner_kind: savedApp.owner_kind ?? running?.owner_kind,
      scope: savedApp.scope ?? running?.scope,
      team_id: savedApp.team_id ?? running?.team_id,
      owner_team_id: savedApp.owner_team_id ?? running?.owner_team_id,
      owner_tab_id: savedApp.owner_tab_id ?? running?.owner_tab_id,
      owner_name: savedApp.owner_name ?? running?.owner_name,
      bundled_by_team: savedApp.bundled_by_team ?? running?.bundled_by_team,
      bundled_by_team_name: savedApp.bundled_by_team_name ?? running?.bundled_by_team_name,
      agent_type: savedApp.agent_type ?? running?.agent_type,
      controller_tab_id: running?.controller_tab_id,
      controller_tab_title: running?.controller_tab_title,
    };
    const owner = resolveAppOwner(mergedWire, mux);
    items.push({
      id: savedApp.id || `${savedWorkspaceId}:${savedApp.slug}`,
      key: `saved:${savedWorkspaceId}:${savedApp.slug}`,
      title: running?.title || savedApp.title,
      description: running?.description?.trim() || savedApp.description?.trim() || "Saved workspace app.",
      icon: running?.icon ?? savedApp.icon ?? null,
      workspaceId: savedWorkspaceId,
      slug: savedApp.slug,
      status: running ? "running" : null,
      ownerKind: owner.ownerKind,
      ownerId: owner.ownerId,
      ownerName: owner.ownerName,
      teamId: owner.teamId,
      ownerTabId: owner.ownerTabId,
      agentType: owner.agentType,
      bundledByTeam: mergedWire.bundled_by_team ?? null,
      bundledByTeamName: owner.bundledByTeamName,
      openHandles: running?.open_handles ?? savedApp.open_handles ?? [],
      source: running?.source ?? savedApp.source,
      protocolVersion: savedApp.protocol_version ?? 1,
      activeInstance: running,
      savedApp,
    });
  }

  for (const instance of active) {
    if (matchedActiveIds.has(instance.app_id)) continue;
    const owner = resolveAppOwner(instance, mux);
    items.push({
      id: instance.app_id,
      key: `active:${instance.app_id}`,
      title: instance.title,
      description: instance.description?.trim() || "Running ephemeral workspace app.",
      icon: instance.icon ?? null,
      workspaceId: instance.workspace_id,
      slug: instance.slug ?? null,
      status: "running",
      ownerKind: owner.ownerKind,
      ownerId: owner.ownerId,
      ownerName: owner.ownerName,
      teamId: owner.teamId,
      ownerTabId: owner.ownerTabId,
      agentType: owner.agentType,
      bundledByTeam: instance.bundled_by_team ?? null,
      bundledByTeamName: owner.bundledByTeamName,
      openHandles: instance.open_handles ?? [],
      source: instance.source,
      protocolVersion: 1,
      activeInstance: instance,
      savedApp: null,
    });
  }

  return items.sort((a, b) => a.title.localeCompare(b.title));
}

export function filterAndGroupStoreApps(
  items: readonly StoreAppItem[],
  filter: AppsFilter,
  query: string,
): StoreAppGroup[] {
  const q = query.trim().toLowerCase();
  const filtered = items.filter((item) => {
    if (filter === "running" && item.status !== "running") return false;
    if (filter === "general" && item.ownerKind !== "general") return false;
    if (filter === "teams" && item.ownerKind !== "team") return false;
    if (filter === "agents" && item.ownerKind !== "agent") return false;
    if (!q) return true;
    return [item.title, item.description, item.ownerName, item.slug ?? ""]
      .join(" ")
      .toLowerCase()
      .includes(q);
  });

  const groups = new Map<string, StoreAppGroup>();
  for (const item of filtered) {
    const existing = groups.get(item.ownerId);
    if (existing) {
      existing.items.push(item);
    } else {
      groups.set(item.ownerId, {
        key: item.ownerId,
        kind: item.ownerKind,
        title: item.ownerName,
        countLabel: "",
        teamId: item.teamId,
        workspaceId: item.workspaceId,
        agentType: item.agentType,
        items: [item],
      });
    }
  }

  const kindOrder: Record<AppOwnerKind, number> = { general: 0, team: 1, agent: 2 };
  return [...groups.values()]
    .map((group) => ({
      ...group,
      countLabel: `${group.items.length} ${group.items.length === 1 ? "app" : "apps"}`,
    }))
    .sort((a, b) => {
      if (kindOrder[a.kind] !== kindOrder[b.kind]) return kindOrder[a.kind] - kindOrder[b.kind];
      return a.title.localeCompare(b.title);
    });
}

export interface LiveTeamCardModel {
  id: string;
  name: string;
  workspaceId: string;
  workspaceName: string;
  status: "running" | "idle";
  description: string;
  meta: string;
  memberTitles: string[];
  appCount: number;
  anchorTabId: string | null;
}

export function buildLiveTeamModels(
  mux: MuxContextSnapshot,
  appCountByTeam: ReadonlyMap<string, number>,
): LiveTeamCardModel[] {
  const workspacesById = new Map(mux.workspaces.map((ws) => [ws.id, ws]));
  return mux.teams.map((team) => {
    const members = Object.values(mux.tabs).filter((tab) => tab.team_id === team.id);
    const running = members.some(
      (tab) => tab.agent_state?.state === "working" || tab.agent_state?.state === "question",
    ) || team.lifecycle === "active";

    const managers = members.filter((tab) => tab.role === "Manager");
    const workers = members.filter((tab) => tab.role != null && tab.role !== "Manager");
    const roleParts: string[] = [];
    for (const mgr of managers.slice(0, 3)) {
      const label = mgr.role_profile?.trim() || mgr.title.trim();
      if (label && !roleParts.includes(label)) roleParts.push(label);
    }
    if (workers.length > 0) {
      roleParts.push(`${workers.length} ${workers.length === 1 ? "worker" : "workers"}`);
    }
    if (roleParts.length === 0) {
      roleParts.push(members.length > 0 ? `${members.length} ${members.length === 1 ? "member" : "members"}` : "No active members");
    }

    const appCount = appCountByTeam.get(team.id) ?? 0;
    const metaParts = [roleParts.join(", ")];
    if (appCount > 0) metaParts.push(`${appCount} ${appCount === 1 ? "app" : "apps"}`);

    const workspace = workspacesById.get(team.workspace_id);
    const workspaceName = workspace?.name?.trim() || "Workspace";
    const anchorTab = managers[0] ?? members[0] ?? null;

    return {
      id: team.id,
      name: team.name?.trim() || "Team",
      workspaceId: team.workspace_id,
      workspaceName,
      status: running ? "running" : "idle",
      description: `Active team in ${workspaceName}.`,
      meta: metaParts.join(" · "),
      memberTitles: members.map((tab) => tab.title.trim()).filter(Boolean),
      appCount,
      anchorTabId: anchorTab?.id ?? null,
    };
  });
}

export function templateCardMeta(template: TemplateSummary): string {
  const parts: string[] = [];
  if (template.workers > 0) {
    parts.push(`${template.workers} ${template.workers === 1 ? "worker" : "workers"}`);
  }
  if ((template.skills ?? 0) > 0) {
    parts.push(`${template.skills} ${template.skills === 1 ? "skill" : "skills"}`);
  }
  if (parts.length === 0) {
    parts.push(template.provenance === "builtin" ? "Built-in template" : `v${template.version}`);
  }
  return parts.join(" · ");
}

export function monogramFor(title: string): string {
  const words = title.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return `${words[0][0] ?? ""}${words[1][0] ?? ""}`.toUpperCase();
}
