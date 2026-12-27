import {
  isSurfaceWorkspaceApp,
  surfaceTabIdOfApp,
  type ActiveAppInstance,
  type AppScope,
  type SavedWorkspaceApp,
  type WorkspaceAppSource,
} from "./workspaceAppsTypes";
import { t } from "../i18n";

export type SidebarAppRowState = "running" | "starting" | "stopping" | "stopped";

export interface ScopedAppRowItem {
  key: string;
  orderKey: string;
  title: string;
  icon: string | null;
  description: string | null;
  running: boolean;
  activeInstance: ActiveAppInstance | null;
  savedApp: SavedWorkspaceApp | null;
  slug: string | null;
}

export interface ScopeAgentTabLike {
  id: string;
  team_id?: string | null;
  remote_peer_id?: string | null;
  surface_owner_tab_id?: string | null;
}

export const SIDEBAR_APPS_AUTO_EXPAND_MAX_ITEMS = 3;

export function sameScope(
  a: AppScope | null | undefined,
  b: AppScope | null | undefined,
): boolean {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "general" && b.kind === "general") return true;
  if (a.kind === "team" && b.kind === "team") return a.team_id === b.team_id;
  if (a.kind === "tab" && b.kind === "tab") return a.tab_id === b.tab_id;
  return false;
}

export function resolveInstanceScope(app: {
  scope?: AppScope | null;
  controller_tab_id?: string | null;
}): AppScope {
  if (app.scope) return app.scope;
  if (app.controller_tab_id) return { kind: "tab", tab_id: app.controller_tab_id };
  return { kind: "general" };
}

export function isHomeAppScope(scope: AppScope): scope is { kind: "general" } | { kind: "team"; team_id: string } {
  return scope.kind === "general" || scope.kind === "team";
}

export function isBundledInScope(
  bundledByTeam: string | null | undefined,
  scope: AppScope,
): boolean {
  return scope.kind === "team" && Boolean(bundledByTeam) && bundledByTeam === scope.team_id;
}

export function matchesSavedScope(app: SavedWorkspaceApp, target: AppScope): boolean {
  if (isBundledInScope(app.bundled_by_team, target)) return true;
  if (Array.isArray(app.installed_scopes)) {
    return app.installed_scopes.some((scope) => sameScope(scope, target));
  }
  if (app.scope) return sameScope(app.scope, target);
  return false;
}

export function scopeAgentTabIds(
  scope: AppScope,
  tabs: Readonly<Record<string, ScopeAgentTabLike>> | readonly ScopeAgentTabLike[],
): Set<string> {
  const result = new Set<string>();
  if (scope.kind === "tab") return result;
  const list = Array.isArray(tabs) ? tabs : Object.values(tabs);
  for (const tab of list) {
    if (tab.remote_peer_id || tab.surface_owner_tab_id) continue;
    const teamId = tab.team_id?.trim() || null;
    if (scope.kind === "team") {
      if (teamId === scope.team_id) result.add(tab.id);
    } else if (!teamId) {
      result.add(tab.id);
    }
  }
  return result;
}

export function borrowedSlugsForScope(
  allActive: readonly ActiveAppInstance[],
  scope: AppScope,
  scopeTabIds?: ReadonlySet<string> | readonly string[],
): Set<string> {
  const borrowed = new Set<string>();
  if (!isHomeAppScope(scope)) return borrowed;
  // General's apps belong to the whole machine: lent to any agent, they leave General until they come back.
  if (scope.kind === "general") {
    for (const app of allActive) {
      const slug = app.slug?.trim();
      if (slug && !isSurfaceWorkspaceApp(app) && resolveInstanceScope(app).kind === "tab") borrowed.add(slug);
    }
  }
  if (!scopeTabIds) return borrowed;
  const tabSet = scopeTabIds instanceof Set ? scopeTabIds : new Set(scopeTabIds);
  if (tabSet.size === 0) return borrowed;
  for (const app of allActive) {
    if (isSurfaceWorkspaceApp(app)) continue;
    const slug = app.slug?.trim();
    if (!slug) continue;
    const appScope = resolveInstanceScope(app);
    if (appScope.kind === "tab" && tabSet.has(appScope.tab_id)) {
      borrowed.add(slug);
    }
  }
  return borrowed;
}

export function dropClosedSurfaceInstances(
  active: readonly ActiveAppInstance[],
  liveTabIds: ReadonlySet<string> | null | undefined,
): ActiveAppInstance[] {
  if (!liveTabIds) return [...active];
  return active.filter((app) => {
    const surfaceTabId = surfaceTabIdOfApp(app);
    return !surfaceTabId || liveTabIds.has(surfaceTabId);
  });
}

export function findStaleSurfaceAppIds(
  active: readonly ActiveAppInstance[],
  liveTabIds: ReadonlySet<string>,
): string[] {
  const stale: string[] = [];
  for (const app of active) {
    const surfaceTabId = surfaceTabIdOfApp(app);
    if (surfaceTabId && !liveTabIds.has(surfaceTabId)) stale.push(app.app_id);
  }
  return stale;
}

export function hasUnlistedSurfaceTab(
  active: readonly ActiveAppInstance[],
  liveSurfaceTabIds: ReadonlySet<string>,
): boolean {
  if (liveSurfaceTabIds.size === 0) return false;
  const activeSurfaceTabIds = new Set<string>();
  for (const app of active) {
    const surfaceTabId = surfaceTabIdOfApp(app);
    if (surfaceTabId) activeSurfaceTabIds.add(surfaceTabId);
  }
  for (const tabId of liveSurfaceTabIds) {
    if (!activeSurfaceTabIds.has(tabId)) return true;
  }
  return false;
}

export function filterAppsForSidebarScope({
  active,
  saved,
  scope,
  remote = false,
  allActive,
  scopeTabIds,
  borrowedSlugs,
  liveTabIds,
}: {
  active: readonly ActiveAppInstance[];
  saved: readonly SavedWorkspaceApp[];
  scope: AppScope;
  remote?: boolean;
  allActive?: readonly ActiveAppInstance[];
  scopeTabIds?: ReadonlySet<string> | readonly string[];
  borrowedSlugs?: ReadonlySet<string>;
  liveTabIds?: ReadonlySet<string>;
}): { active: ActiveAppInstance[]; saved: SavedWorkspaceApp[] } {
  const effectiveActive = !remote && liveTabIds ? dropClosedSurfaceInstances(active, liveTabIds) : active;
  const effectiveAllActive =
    !remote && liveTabIds ? dropClosedSurfaceInstances(allActive ?? active, liveTabIds) : (allActive ?? active);
  const scopedActive = effectiveActive.filter((app) => sameScope(resolveInstanceScope(app), scope));
  if (remote || scope.kind === "team" || !isHomeAppScope(scope)) {
    return { active: scopedActive, saved: [] };
  }
  const borrowed = borrowedSlugs ?? borrowedSlugsForScope(effectiveAllActive, scope, scopeTabIds);
  const scopedSaved = saved.filter(
    (app) => matchesSavedScope(app, scope) && !borrowed.has(app.slug),
  );
  return { active: scopedActive, saved: scopedSaved };
}

export function buildScopedAppItems(
  active: readonly ActiveAppInstance[],
  saved: readonly SavedWorkspaceApp[],
  order: readonly string[] = [],
): ScopedAppRowItem[] {
  const savedBySlug = new Map<string, SavedWorkspaceApp>();
  for (const item of saved) savedBySlug.set(item.slug, item);

  const activeSlugCount = new Map<string, number>();
  for (const instance of active) {
    const slug = instance.slug?.trim();
    if (slug) activeSlugCount.set(slug, (activeSlugCount.get(slug) ?? 0) + 1);
  }

  const runningSlugs = new Set<string>();
  const items: ScopedAppRowItem[] = [];

  for (const instance of active) {
    const slug = instance.slug?.trim() || null;
    const uniqueSlug = slug && activeSlugCount.get(slug) === 1 ? slug : null;
    if (slug) runningSlugs.add(slug);
    const matchingSaved = slug ? savedBySlug.get(slug) ?? null : null;
    const orderKey = uniqueSlug ?? instance.app_id;
    items.push({
      key: uniqueSlug ? `slug:${uniqueSlug}` : `active:${instance.app_id}`,
      orderKey,
      title: instance.title,
      icon: instance.icon ?? matchingSaved?.icon ?? null,
      description: instance.description ?? matchingSaved?.description ?? null,
      running: true,
      activeInstance: instance,
      savedApp: matchingSaved,
      slug,
    });
  }

  for (const savedApp of saved) {
    if (runningSlugs.has(savedApp.slug)) continue;
    items.push({
      key: `slug:${savedApp.slug}`,
      orderKey: savedApp.slug,
      title: savedApp.title,
      icon: savedApp.icon ?? null,
      description: savedApp.description ?? null,
      running: false,
      activeInstance: null,
      savedApp,
      slug: savedApp.slug,
    });
  }

  const rank = new Map(order.map((id, index) => [id, index]));
  const rankOf = (item: ScopedAppRowItem): number | undefined =>
    rank.get(item.orderKey) ?? (item.activeInstance ? rank.get(item.activeInstance.app_id) : undefined);

  return items.sort((a, b) => {
    const ra = rankOf(a);
    const rb = rankOf(b);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return a.orderKey.localeCompare(b.orderKey) || a.key.localeCompare(b.key);
  });
}

export function resolveSidebarAppRowState({
  running,
  starting,
  stopping,
}: {
  running: boolean;
  starting: boolean;
  stopping: boolean;
}): SidebarAppRowState {
  if (stopping) return "stopping";
  if (running) return "running";
  if (starting) return "starting";
  return "stopped";
}

export function shouldBreatheDot(state: SidebarAppRowState, isReducedMotion: boolean): boolean {
  return !isReducedMotion && (state === "starting" || state === "stopping");
}

export function sidebarAppRowAriaLabel(title: string, state: SidebarAppRowState): string {
  return `${title}, ${state}`;
}

export function sidebarAppsGroupSummary(
  items: readonly ScopedAppRowItem[],
  userExpanded: boolean | null,
  showEmptyDropTarget: boolean,
  autoExpandMax = SIDEBAR_APPS_AUTO_EXPAND_MAX_ITEMS,
): { count: number; visible: boolean; expanded: boolean } {
  const count = items.length;
  const visible = count > 0 || showEmptyDropTarget;
  const expanded = userExpanded !== null ? userExpanded : count <= autoExpandMax;
  return { count, visible, expanded };
}

export function canRemoveAppFromScope({
  scope,
  peerId,
  slug,
  bundledByTeam,
  sourceKind,
  isBuiltin,
  installedInScope,
}: {
  scope: AppScope;
  peerId?: string | null;
  slug: string | null | undefined;
  bundledByTeam?: string | null;
  bundledByPlugin?: string | null;
  isSurface?: boolean;
  sourceKind?: WorkspaceAppSource["kind"] | null;
  isBuiltin?: boolean;
  installedInScope: boolean;
}): boolean {
  if (peerId?.trim()) return false;
  if (!isHomeAppScope(scope)) return false;
  if (!slug?.trim()) return false;
  if (!installedInScope) return false;
  if (isBuiltin || sourceKind === "builtin") return false;
  if (isBundledInScope(bundledByTeam, scope)) return false;
  return true;
}

export function sidebarScopeRemoveLabel(scope: AppScope): string | null {
  if (scope.kind === "team") return t("Remove from Team");
  if (scope.kind === "general") return t("Remove from General");
  return null;
}

export function findRunningInstanceInScope(
  active: readonly ActiveAppInstance[],
  slug: string | null | undefined,
  scope: AppScope,
): ActiveAppInstance | null {
  const normalizedSlug = slug?.trim();
  if (!normalizedSlug) return null;
  return (
    active.find(
      (app) => app.slug?.trim() === normalizedSlug && sameScope(resolveInstanceScope(app), scope),
    ) ?? null
  );
}
