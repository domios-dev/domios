import { sameScope } from "../../lib/workspaceAppsSidebarModel";
import type { AppScope } from "../../lib/workspaceAppsTypes";
import type { MuxContextSnapshot, StoreAppItem } from "./storeModel";
import { t } from "../../i18n";

export interface StoreInstallTarget {
  key: string;
  kind: "general" | "team";
  teamId?: string;
  workspaceId: string;
  label: string;
}

const GENERAL_SCOPE: AppScope = { kind: "general" };

export function isStoreAppInstalledInScope(
  item: Pick<StoreAppItem, "savedApp" | "bundledByTeam">,
  target: AppScope,
): boolean {
  if (target.kind === "team" && item.bundledByTeam === target.team_id) return true;
  const saved = item.savedApp;
  if (!saved) return false;
  if (Array.isArray(saved.installed_scopes)) {
    return saved.installed_scopes.some((scope) => sameScope(scope, target));
  }
  if (saved.scope && typeof saved.scope === "object") {
    return sameScope(saved.scope, target);
  }
  if (typeof saved.scope === "string") {
    return target.kind === "general" && saved.scope.trim().toLowerCase() === "general";
  }
  return false;
}

export function isStoreAppHiddenFromAllScopes(
  item: Pick<StoreAppItem, "savedApp" | "slug" | "source" | "bundledByTeam">,
): boolean {
  if (!item.savedApp || !item.slug || item.source.kind === "builtin" || item.bundledByTeam) {
    return false;
  }
  return Array.isArray(item.savedApp.installed_scopes) && item.savedApp.installed_scopes.length === 0;
}

export function canAddStoreAppToGeneral(
  item: Pick<StoreAppItem, "savedApp" | "slug" | "source" | "bundledByTeam">,
): boolean {
  if (!item.savedApp || !item.slug || item.source.kind === "builtin") return false;
  return !isStoreAppInstalledInScope(item, GENERAL_SCOPE);
}

export function shouldShowAddToGeneralCardAction(
  item: Pick<StoreAppItem, "savedApp" | "slug" | "source" | "bundledByTeam" | "instances">,
): boolean {
  return (
    canAddStoreAppToGeneral(item) &&
    isStoreAppHiddenFromAllScopes(item) &&
    item.instances.length === 0
  );
}

export function generalStoreInstallTarget(
  mux: Pick<MuxContextSnapshot, "workspaces">,
): StoreInstallTarget {
  const generalWs = mux.workspaces.find((ws) => ws.protected);
  return {
    key: "general",
    kind: "general",
    workspaceId: generalWs?.id ?? "general",
    label: t("General", undefined, "workspace"),
  };
}

export function storeAppInstallTargets(
  selected: StoreAppItem | null,
  mux: Pick<MuxContextSnapshot, "workspaces" | "teams">,
): StoreInstallTarget[] {
  if (!selected || !selected.savedApp || !selected.slug || selected.source.kind === "builtin") {
    return [];
  }
  const targets: StoreInstallTarget[] = [generalStoreInstallTarget(mux)];
  for (const team of mux.teams) {
    targets.push({
      key: `team:${team.id}`,
      kind: "team",
      teamId: team.id,
      workspaceId: team.workspace_id,
      label: team.name?.trim() || team.id,
    });
  }
  return targets.filter((target) => {
    const scope: AppScope =
      target.kind === "team" && target.teamId
        ? { kind: "team", team_id: target.teamId }
        : GENERAL_SCOPE;
    return !isStoreAppInstalledInScope(selected, scope);
  });
}
