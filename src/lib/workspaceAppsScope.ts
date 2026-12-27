import {
  isSurfaceWorkspaceApp,
  type ActiveAppInstance,
  type AppAlreadyRunningConflict,
  type AppScope,
  type AppsIndicator,
  type SavedWorkspaceApp,
} from "./workspaceAppsTypes";

export function sameAppScope(
  a: AppScope | null | undefined,
  b: AppScope | null | undefined,
): boolean {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "general" && b.kind === "general") return true;
  if (a.kind === "team" && b.kind === "team") return a.team_id === b.team_id;
  if (a.kind === "tab" && b.kind === "tab") return a.tab_id === b.tab_id;
  return false;
}

export function appScopeKey(scope: AppScope): string {
  if (scope.kind === "team") return `team:${scope.team_id}`;
  if (scope.kind === "tab") return `tab:${scope.tab_id}`;
  return "general";
}

export function resolveAppScope(app: {
  scope?: AppScope | null;
  controller_tab_id?: string | null;
}): AppScope {
  if (app.scope) return app.scope;
  if (app.controller_tab_id) return { kind: "tab", tab_id: app.controller_tab_id };
  return { kind: "general" };
}

export function activeAppMatchesScope(app: ActiveAppInstance, target: AppScope): boolean {
  return sameAppScope(resolveAppScope(app), target);
}

export function savedAppMatchesScope(app: SavedWorkspaceApp, target: AppScope): boolean {
  if (target.kind === "team" && app.bundled_by_team === target.team_id) return true;
  if (Array.isArray(app.installed_scopes)) {
    return app.installed_scopes.some((scope) => sameAppScope(scope, target));
  }
  if (app.scope) return sameAppScope(app.scope, target);
  return false;
}

export function filterAppsByScope(
  active: readonly ActiveAppInstance[],
  saved: readonly SavedWorkspaceApp[],
  scope: AppScope,
): { active: ActiveAppInstance[]; saved: SavedWorkspaceApp[] } {
  return {
    active: active.filter((app) => activeAppMatchesScope(app, scope)),
    saved: saved.filter((app) => savedAppMatchesScope(app, scope)),
  };
}

export function parseAppAlreadyRunningError(error: unknown): AppAlreadyRunningConflict | null {
  if (!error || typeof error !== "object") return null;
  const candidate = error as { status?: unknown; body?: unknown };
  if (candidate.status !== 409 || typeof candidate.body !== "string") return null;
  try {
    const parsed = JSON.parse(candidate.body) as Record<string, unknown>;
    if (parsed.error === "app_already_running" && typeof parsed.app_id === "string") {
      return {
        error: "app_already_running",
        app_id: parsed.app_id,
        controller_tab_id: typeof parsed.controller_tab_id === "string" ? parsed.controller_tab_id : null,
        controller_tab_title: typeof parsed.controller_tab_title === "string" ? parsed.controller_tab_title : null,
      };
    }
  } catch {
    return null;
  }
  return null;
}

export function appsIndicator(
  active: readonly ActiveAppInstance[],
  saved: readonly SavedWorkspaceApp[],
): AppsIndicator {
  const savedSlugs = new Set(saved.map((app) => app.slug));
  const unsavedActive = active.filter((app) => !(app.saved && app.slug && savedSlugs.has(app.slug))).length;
  return {
    count: saved.length + unsavedActive,
    running: active.length,
  };
}

export function slugifyAppTitle(title: string): string {
  const normalized = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  // i18n-ignore: fallback URL slug identifier
  return normalized || "workspace-app";
}

export interface PartitionedWorkspaceApps {
  ownerApps: ActiveAppInstance[];
  boundByTab: Map<string, ActiveAppInstance[]>;
}

export function partitionWorkspaceAppsByController(
  apps: readonly ActiveAppInstance[],
  workspaceTabIds?: ReadonlySet<string> | readonly string[],
): PartitionedWorkspaceApps {
  const tabSet = workspaceTabIds
    ? workspaceTabIds instanceof Set
      ? workspaceTabIds
      : new Set(workspaceTabIds)
    : null;
  const ownerApps: ActiveAppInstance[] = [];
  const boundByTab = new Map<string, ActiveAppInstance[]>();
  for (const app of apps) {
    if (isSurfaceWorkspaceApp(app)) continue;
    const scope = resolveAppScope(app);
    const controllerId = scope.kind === "tab" ? scope.tab_id : null;
    if (controllerId && (!tabSet || tabSet.has(controllerId))) {
      const existing = boundByTab.get(controllerId);
      if (existing) existing.push(app);
      else boundByTab.set(controllerId, [app]);
    } else {
      ownerApps.push(app);
    }
  }
  return { ownerApps, boundByTab };
}
