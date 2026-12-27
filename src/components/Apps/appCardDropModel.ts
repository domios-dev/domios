import { resolveAppScope, sameAppScope, savedAppMatchesScope, type ActiveAppInstance, type AppScope, type SavedWorkspaceApp } from "../../lib/workspaceApps";
import type { AppOwnerKind, StoreAppItem, StoreAppWireExtra } from "../Extensions/storeModel";
import type { SortableGroupData } from "../Sidebar/sidebarReorderModel";
import { t } from "../../i18n";

export type AppCardSource = { kind: "running"; app: ActiveAppInstance } | { kind: "saved"; app: SavedWorkspaceApp };
export type AppCardDrop = { kind: "noop" } | { kind: "bind"; appId: string; scope: AppScope }
  | { kind: "launch" | "install-launch"; slug: string; scope: AppScope };

function normalizeWireScope(
  raw: Pick<StoreAppWireExtra, "scope" | "team_id" | "owner_team_id" | "owner_tab_id"> & {
    controller_tab_id?: string | null;
  },
  idFallback?: { teamId: string | null; ownerTabId: string | null },
  ownerFallback?: { ownerKind: AppOwnerKind; teamId: string | null; ownerTabId: string | null },
): AppScope | undefined {
  if (raw.scope && typeof raw.scope === "object" && "kind" in raw.scope) return raw.scope;
  if (typeof raw.scope === "string") {
    const kind = raw.scope.trim().toLowerCase();
    if (kind === "general") return { kind: "general" };
    if (kind === "team") {
      const teamId = raw.team_id ?? raw.owner_team_id ?? idFallback?.teamId ?? ownerFallback?.teamId ?? null;
      if (teamId) return { kind: "team", team_id: teamId };
    }
    if (kind === "tab" || kind === "agent") {
      const tabId = raw.owner_tab_id ?? raw.controller_tab_id ?? idFallback?.ownerTabId ?? ownerFallback?.ownerTabId ?? null;
      if (tabId) return { kind: "tab", tab_id: tabId };
    }
  }
  if (ownerFallback) {
    if (ownerFallback.ownerKind === "team" && ownerFallback.teamId) return { kind: "team", team_id: ownerFallback.teamId };
    if (ownerFallback.ownerKind === "agent" && ownerFallback.ownerTabId) return { kind: "tab", tab_id: ownerFallback.ownerTabId };
    if (ownerFallback.ownerKind === "general") return { kind: "general" };
  }
  return undefined;
}

export function storeAppCardSource(item: StoreAppItem): AppCardSource | null {
  const slug = item.savedApp?.slug?.trim() || item.slug?.trim() || "";
  if (slug) {
    if (item.savedApp) {
      const { scope: _rawScope, ...savedRest } = item.savedApp;
      const app: SavedWorkspaceApp = {
        ...savedRest,
        id: item.savedApp.id || item.id,
        slug,
        workspace_id: item.savedApp.workspace_id ?? (item.workspaceId || undefined),
        title: item.title,
        description: item.savedApp.description ?? item.description,
        icon: item.icon ?? item.savedApp.icon ?? null,
        source: item.savedApp.source ?? item.source,
        protocol_version: item.savedApp.protocol_version ?? item.protocolVersion,
        scope: normalizeWireScope(item.savedApp, { teamId: item.teamId, ownerTabId: item.ownerTabId }),
        bundled_by_team: item.savedApp.bundled_by_team ?? item.bundledByTeam,
        bundled_by_plugin: item.savedApp.bundled_by_plugin ?? item.bundledByPlugin,
        bundled_by_plugin_name: item.savedApp.bundled_by_plugin_name ?? item.bundledByPluginName,
        installed_scopes: item.savedApp.installed_scopes,
        created_at: item.savedApp.created_at,
        updated_at: item.savedApp.updated_at,
      };
      return { kind: "saved", app };
    }
    const app: SavedWorkspaceApp = {
      id: item.id,
      slug,
      workspace_id: item.workspaceId || undefined,
      title: item.title,
      description: item.description,
      icon: item.icon,
      open_handles: item.openHandles,
      source: item.source,
      protocol_version: item.protocolVersion,
      scope: item.activeInstance
        ? normalizeWireScope(item.activeInstance, { teamId: item.teamId, ownerTabId: item.ownerTabId })
        : undefined,
      bundled_by_team: item.bundledByTeam,
      bundled_by_plugin: item.bundledByPlugin,
      bundled_by_plugin_name: item.bundledByPluginName,
      installed_scopes: item.activeInstance?.installed_scopes,
      created_at: item.createdAt,
      updated_at: item.createdAt,
    };
    return { kind: "saved", app };
  }
  if (item.instances.length === 1) {
    const inst = item.instances[0];
    const { scope: _rawScope, ...activeRest } = inst.raw;
    const app: ActiveAppInstance = {
      ...activeRest,
      title: item.title,
      icon: item.icon ?? inst.raw.icon ?? null,
      scope: normalizeWireScope(inst.raw, inst, inst),
    };
    return { kind: "running", app };
  }
  return null;
}

export function resolveAppCardDrop(source: AppCardSource, scope: AppScope): AppCardDrop {
  if (source.kind === "running") {
    return sameAppScope(resolveAppScope(source.app), scope) ? { kind: "noop" } : { kind: "bind", appId: source.app.app_id, scope };
  }
  if (source.app.source?.kind === "builtin") {
    return { kind: "launch", slug: source.app.slug, scope };
  }
  return { kind: savedAppMatchesScope(source.app, scope) ? "launch" : "install-launch", slug: source.app.slug, scope };
}

export function appCardTarget(
  id: string,
  data: SortableGroupData | undefined,
  source?: AppCardSource,
  options?: { allowSameScope?: boolean; peerId?: string | null },
): AppScope | undefined {
  if (!data) return;
  if ((options?.peerId ?? null) !== (data.peerId ?? null)) return;
  const tabId = data.bindTabId ?? id.slice(4);
  const scope: AppScope | undefined = id.startsWith("tab:") && data.canBindApp !== false
    ? { kind: "tab", tab_id: tabId }
    : data.group === "app-scope-drop" ? data.targetScope
    : data.group === "app-owner-drop" ? { kind: "general" } : undefined;
  if (scope && source?.app.source?.kind === "builtin" && source.app.source.id === "live-transcript" && scope.kind !== "tab") {
    return;
  }
  if (!options?.allowSameScope && scope && source?.kind === "running" && sameAppScope(resolveAppScope(source.app), scope)) return;
  return scope;
}

export function appCardDropError(source: AppCardSource, rollbackFailed = false): string {
  const title = source.app.title;
  if (rollbackFailed) return t("Couldn’t launch {title}. It’s still installed here.", { title });
  return source.kind === "saved" ? t("Couldn’t launch {title} here.", { title }) : t("Couldn’t move {title} here.", { title });
}

export interface AppCardDragData {
  group: "app-card";
  source: AppCardSource;
  peerId?: string | null;
  onDrop: (scope: AppScope, workspaceId?: string, onSuccess?: () => void, peerId?: string | null) => void;
}

export function isAppCardDrag(data: unknown): data is AppCardDragData {
  return typeof data === "object" && data !== null && "group" in data && data.group === "app-card";
}
