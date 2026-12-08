import type { Tab, Workspace } from "./types";
import {
  surfaceTabIdFromAppId,
  surfaceTabIdOfApp,
  type ActiveAppInstance,
  type WorkspaceAppSource,
} from "./workspaceAppsTypes";

export interface SurfaceAppTarget {
  pluginId: string;
  surfaceId: string;
}

export interface SurfaceTabCandidate {
  tabId: string;
  workspaceId: string;
  pluginId: string;
  surfaceId: string;
  ownerTabId?: string | null;
  lastActiveAtMs?: number | null;
  closed?: boolean;
}

export type SurfaceOwnerClickDecision =
  | { action: "focus"; tabId: string; workspaceId: string }
  | { action: "open_new" };

export function surfaceAppTargetOf(
  app: { source?: WorkspaceAppSource | null } | null | undefined,
): SurfaceAppTarget | null {
  if (app?.source?.kind !== "surface") return null;
  const pluginId = app.source.plugin_id.trim();
  const surfaceId = app.source.surface_id.trim();
  if (!pluginId || !surfaceId) return null;
  return { pluginId, surfaceId };
}

export function surfaceFocusTabId(tabId: string, peerId?: string | null): string {
  const trimmedPeer = peerId?.trim() ?? "";
  if (!trimmedPeer || tabId.startsWith("mesh:")) return tabId;
  return `mesh:${trimmedPeer}/${tabId}`;
}

function tabActivityMs(tab: Pick<Tab, "last_active_at_ms" | "last_opened_at_ms" | "created_at_ms">): number {
  const active = typeof tab.last_active_at_ms === "number" && Number.isFinite(tab.last_active_at_ms)
    ? tab.last_active_at_ms
    : 0;
  const opened = typeof tab.last_opened_at_ms === "number" && Number.isFinite(tab.last_opened_at_ms)
    ? tab.last_opened_at_ms
    : 0;
  const created = typeof tab.created_at_ms === "number" && Number.isFinite(tab.created_at_ms)
    ? tab.created_at_ms
    : 0;
  return Math.max(active, opened, created);
}

export type SurfaceActiveAppLike = Pick<
  ActiveAppInstance,
  "app_id" | "workspace_id" | "source" | "controller_tab_id" | "created_at"
>;

export function collectSurfaceTabCandidates({
  tabs,
  workspaces,
  activeApps,
  liveTabIds,
  closedTabIds,
  remote = false,
}: {
  tabs?: Readonly<Record<string, Tab>> | null;
  workspaces?: readonly Workspace[] | null;
  activeApps?: readonly SurfaceActiveAppLike[] | null;
  liveTabIds?: ReadonlySet<string> | null;
  closedTabIds?: ReadonlySet<string> | null;
  remote?: boolean;
}): SurfaceTabCandidate[] {
  const workspaceByTabId = new Map<string, string>();
  for (const ws of workspaces ?? []) {
    for (const id of ws.tabs) {
      if (!workspaceByTabId.has(id)) workspaceByTabId.set(id, ws.id);
    }
  }

  const tabEntries = tabs ? Object.values(tabs) : [];
  const hasAuthoritativeLocalTabs =
    !remote && ((workspaces?.length ?? 0) > 0 || tabEntries.length > 0);
  const authoritativeLiveIds =
    liveTabIds ??
    (hasAuthoritativeLocalTabs
      ? new Set(tabEntries.filter((tab) => !tab.remote_peer_id).map((tab) => tab.id))
      : null);

  const byTabId = new Map<string, SurfaceTabCandidate>();

  for (const tab of tabEntries) {
    if (!remote && tab.remote_peer_id) continue;
    if (tab.backing?.kind !== "surface") continue;
    const rawId = tab.id.trim();
    if (!rawId) continue;
    const closed =
      Boolean(closedTabIds?.has(rawId)) ||
      (authoritativeLiveIds !== null && !authoritativeLiveIds.has(rawId));
    const candidate: SurfaceTabCandidate = {
      tabId: rawId,
      workspaceId: tab.workspace_id || workspaceByTabId.get(rawId) || "",
      pluginId: tab.backing.plugin_id,
      surfaceId: tab.backing.surface_id,
      ownerTabId: tab.parent_tab_id ?? null,
      lastActiveAtMs: tabActivityMs(tab),
      closed,
    };
    const existing = byTabId.get(rawId);
    if (!existing || (candidate.lastActiveAtMs ?? 0) >= (existing.lastActiveAtMs ?? 0)) {
      byTabId.set(rawId, candidate);
    }
  }

  for (const app of activeApps ?? []) {
    if (app.source?.kind !== "surface") continue;
    const rawId = surfaceTabIdOfApp(app);
    if (!rawId) continue;
    const activity = typeof app.created_at === "number" && Number.isFinite(app.created_at) ? app.created_at : 0;
    const closed =
      Boolean(closedTabIds?.has(rawId)) ||
      (authoritativeLiveIds !== null && !authoritativeLiveIds.has(rawId));
    const existing = byTabId.get(rawId);
    if (existing) {
      byTabId.set(rawId, {
        ...existing,
        workspaceId: existing.workspaceId || app.workspace_id || workspaceByTabId.get(rawId) || "",
        lastActiveAtMs: Math.max(existing.lastActiveAtMs ?? 0, activity),
        closed: existing.closed || closed,
      });
      continue;
    }
    byTabId.set(rawId, {
      tabId: rawId,
      workspaceId: app.workspace_id || workspaceByTabId.get(rawId) || "",
      pluginId: app.source.plugin_id,
      surfaceId: app.source.surface_id,
      ownerTabId: app.controller_tab_id ?? null,
      lastActiveAtMs: activity,
      closed,
    });
  }

  return Array.from(byTabId.values());
}

export function decideSurfaceAppOwnerClick({
  candidates,
  target,
  workspaceId,
}: {
  candidates: readonly SurfaceTabCandidate[];
  target: SurfaceAppTarget;
  workspaceId?: string | null;
}): SurfaceOwnerClickDecision {
  const targetWs = workspaceId?.trim() ?? "";
  let best: SurfaceTabCandidate | null = null;
  let bestActivity = -1;

  for (const candidate of candidates) {
    if (candidate.closed) continue;
    const tabId = candidate.tabId.trim();
    if (!tabId) continue;
    if (candidate.pluginId !== target.pluginId || candidate.surfaceId !== target.surfaceId) {
      continue;
    }
    if (targetWs && candidate.workspaceId !== targetWs) {
      continue;
    }
    const activity =
      typeof candidate.lastActiveAtMs === "number" && Number.isFinite(candidate.lastActiveAtMs)
        ? candidate.lastActiveAtMs
        : 0;
    if (
      !best ||
      activity > bestActivity ||
      (activity === bestActivity && tabId.localeCompare(best.tabId) > 0)
    ) {
      best = candidate;
      bestActivity = activity;
    }
  }

  if (!best) return { action: "open_new" };
  return {
    action: "focus",
    tabId: best.tabId.trim(),
    workspaceId: best.workspaceId || targetWs,
  };
}

export function decideSurfaceAppClickFromSnapshot({
  target,
  workspaceId,
  tabs,
  workspaces,
  activeApps,
  stoppedAppIds,
  remote = false,
}: {
  target: SurfaceAppTarget;
  workspaceId?: string | null;
  tabs?: Readonly<Record<string, Tab>> | null;
  workspaces?: readonly Workspace[] | null;
  activeApps?: readonly SurfaceActiveAppLike[] | null;
  stoppedAppIds?: ReadonlySet<string> | null;
  remote?: boolean;
}): SurfaceOwnerClickDecision {
  const closedTabIds = new Set<string>();
  if (stoppedAppIds) {
    for (const appId of stoppedAppIds) {
      const tabId = surfaceTabIdFromAppId(appId);
      if (tabId) closedTabIds.add(tabId);
    }
  }
  const liveActiveApps =
    stoppedAppIds && stoppedAppIds.size > 0 && activeApps
      ? activeApps.filter((app) => !stoppedAppIds.has(app.app_id))
      : activeApps;
  const candidates = collectSurfaceTabCandidates({
    tabs,
    workspaces,
    activeApps: liveActiveApps,
    closedTabIds: closedTabIds.size > 0 ? closedTabIds : null,
    remote,
  });
  return decideSurfaceAppOwnerClick({ candidates, target, workspaceId });
}
