import { publishNotice } from "../../lib/notices";
import {
  bindWorkspaceApp,
  installWorkspaceApp,
  launchWorkspaceApp,
  normalizeAppPeerId,
  parseAppAlreadyRunningError,
  peekAllActiveApps,
  refreshAllApps,
  sameAppScope,
  uninstallWorkspaceApp,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
  type AppScope,
  type WorkspaceAppSource,
} from "../../lib/workspaceApps";
import {
  findRunningInstanceInScope,
  isBundledInScope,
  isHomeAppScope,
} from "../../lib/workspaceAppsSidebarModel";
import { markAppCardArrival } from "./useAppCardDropAnimation";
import { t } from "../../i18n";

export type SidebarAppDragSource =
  | {
      kind: "running";
      appId: string;
      slug: string | null;
      title: string;
      icon?: string | null;
      source?: WorkspaceAppSource;
      scope: AppScope;
      workspaceId: string;
      peerId: string | null;
      bundledByTeam?: string | null;
      installedInSourceScope: boolean;
    }
  | {
      kind: "stopped";
      slug: string;
      title: string;
      icon?: string | null;
      source?: WorkspaceAppSource;
      scope: AppScope;
      workspaceId: string;
      peerId: null;
      bundledByTeam?: string | null;
    };

export type SidebarAppDropAction =
  | { kind: "noop" }
  | { kind: "focus-existing"; appId: string; workspaceId: string }
  | { kind: "bind"; appId: string; targetScope: AppScope }
  | {
      kind: "move-running-home";
      appId: string;
      slug: string;
      sourceScope: AppScope;
      targetScope: AppScope;
      installTarget: boolean;
      uninstallSource: boolean;
    }
  | {
      kind: "move-stopped-home";
      slug: string;
      sourceScope: AppScope;
      targetScope: AppScope;
      installTarget: boolean;
      uninstallSource: boolean;
    }
  | { kind: "launch-for-agent"; slug: string; targetScope: { kind: "tab"; tab_id: string } };

export function isTabOnlyBuiltinApp(source?: WorkspaceAppSource | null): boolean {
  return source?.kind === "builtin" && source.id === "live-transcript";
}

export function isSidebarAppDropTargetAllowed({
  activeScope,
  activePeerId,
  activeSource,
  targetScope,
  targetPeerId,
}: {
  activeScope?: AppScope;
  activePeerId?: string | null;
  activeSource?: WorkspaceAppSource | null;
  targetScope?: AppScope;
  targetPeerId?: string | null;
}): boolean {
  if (!targetScope) return false;
  if ((activePeerId ?? null) !== (targetPeerId ?? null)) return false;
  if (isTabOnlyBuiltinApp(activeSource) && targetScope.kind !== "tab") return false;
  if (activeScope && sameAppScope(activeScope, targetScope)) return false;
  return true;
}

export function resolveSidebarAppDrop({
  source,
  targetScope,
  targetPeerId,
  activeApps = [],
}: {
  source: SidebarAppDragSource;
  targetScope: AppScope;
  targetPeerId?: string | null;
  activeApps?: readonly ActiveAppInstance[];
}): SidebarAppDropAction {
  const sourcePeer = normalizeAppPeerId(source.peerId);
  const targetPeer = normalizeAppPeerId(targetPeerId);
  if (sourcePeer !== targetPeer) return { kind: "noop" };
  if (isTabOnlyBuiltinApp(source.source) && targetScope.kind !== "tab") return { kind: "noop" };
  if (sameAppScope(source.scope, targetScope)) return { kind: "noop" };

  if (source.kind === "running") {
    const existingInTarget = findRunningInstanceInScope(activeApps, source.slug, targetScope);
    if (existingInTarget && existingInTarget.app_id !== source.appId) {
      return {
        kind: "focus-existing",
        appId: existingInTarget.app_id,
        workspaceId: existingInTarget.workspace_id || source.workspaceId,
      };
    }

    if (
      sourcePeer === null &&
      isHomeAppScope(source.scope) &&
      isHomeAppScope(targetScope) &&
      source.slug
    ) {
      return {
        kind: "move-running-home",
        appId: source.appId,
        slug: source.slug,
        sourceScope: source.scope,
        targetScope,
        installTarget: !isBundledInScope(source.bundledByTeam, targetScope),
        uninstallSource:
          source.installedInSourceScope && !isBundledInScope(source.bundledByTeam, source.scope),
      };
    }

    return { kind: "bind", appId: source.appId, targetScope };
  }

  if (sourcePeer !== null) return { kind: "noop" };

  if (targetScope.kind === "tab") {
    const existingInTarget = findRunningInstanceInScope(activeApps, source.slug, targetScope);
    if (existingInTarget) {
      return {
        kind: "focus-existing",
        appId: existingInTarget.app_id,
        workspaceId: existingInTarget.workspace_id || source.workspaceId,
      };
    }
    return { kind: "launch-for-agent", slug: source.slug, targetScope };
  }

  return {
    kind: "move-stopped-home",
    slug: source.slug,
    sourceScope: source.scope,
    targetScope,
    installTarget: !isBundledInScope(source.bundledByTeam, targetScope),
    uninstallSource: !isBundledInScope(source.bundledByTeam, source.scope),
  };
}

export function sidebarAppDropError(
  source: Pick<SidebarAppDragSource, "kind" | "title">,
  targetScope: AppScope,
  rollbackFailed = false,
): string {
  const title = source.title.trim() || t("App");
  const isLaunch = source.kind === "stopped" && targetScope.kind === "tab";
  if (rollbackFailed) {
    return isLaunch
      ? t("Couldn’t launch {title}. It’s still installed here.", { title })
      : t("Couldn’t move {title}. It’s still installed here.", { title });
  }
  return isLaunch ? t("Couldn’t launch {title} here.", { title }) : t("Couldn’t move {title} here.", { title });
}

function rawErrorDetail(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  const text = String(err ?? "").trim();
  return text || t("Unknown error");
}

export interface SidebarAppDropDeps {
  install: typeof installWorkspaceApp;
  uninstall: typeof uninstallWorkspaceApp;
  bind: typeof bindWorkspaceApp;
  launch: typeof launchWorkspaceApp;
  refresh: typeof refreshAllApps;
  peekActive: typeof peekAllActiveApps;
  openApp: (workspaceId: string, appId: string, peerId?: string | null) => void;
  markArrival: (appId: string) => void;
  notifyError: (id: string, title: string, detail: string) => void;
}

const DEFAULT_DROP_DEPS: SidebarAppDropDeps = {
  install: installWorkspaceApp,
  uninstall: uninstallWorkspaceApp,
  bind: bindWorkspaceApp,
  launch: launchWorkspaceApp,
  refresh: refreshAllApps,
  peekActive: peekAllActiveApps,
  openApp: (wsId, appId, peerId) => workspaceAppsSelectionStore.openApp(wsId, appId, peerId),
  markArrival: markAppCardArrival,
  notifyError: (id, title, detail) =>
    publishNotice({ kind: "toast", severity: "Error", id, title, detail }),
};

export async function executeSidebarAppDrop(
  {
    source,
    targetScope,
    targetWorkspaceId,
    targetPeerId,
    onSuccess,
  }: {
    source: SidebarAppDragSource;
    targetScope: AppScope;
    targetWorkspaceId?: string;
    targetPeerId?: string | null;
    onSuccess?: () => void;
  },
  deps: SidebarAppDropDeps = DEFAULT_DROP_DEPS,
): Promise<boolean> {
  const effectivePeerId = normalizeAppPeerId(targetPeerId ?? source.peerId);
  const workspaceId = targetWorkspaceId || source.workspaceId;
  const activeApps = deps.peekActive(effectivePeerId);
  const action = resolveSidebarAppDrop({
    source,
    targetScope,
    targetPeerId: effectivePeerId,
    activeApps,
  });

  if (action.kind === "noop") return false;

  if (action.kind === "focus-existing") {
    deps.openApp(action.workspaceId || workspaceId, action.appId, effectivePeerId);
    return true;
  }

  const noticeId = `sidebar-app-drop:${source.kind === "running" ? source.appId : source.slug}`;

  if (action.kind === "bind") {
    try {
      const controllerTabId = action.targetScope.kind === "tab" ? action.targetScope.tab_id : null;
      const app = await deps.bind(action.appId, controllerTabId, action.targetScope, effectivePeerId);
      onSuccess?.();
      deps.markArrival(app.app_id);
      return true;
    } catch (err) {
      const conflict = parseAppAlreadyRunningError(err);
      if (conflict) {
        await deps.refresh(effectivePeerId);
        deps.openApp(workspaceId, conflict.app_id, effectivePeerId);
        return true;
      }
      deps.notifyError(noticeId, sidebarAppDropError(source, targetScope), rawErrorDetail(err));
      return false;
    }
  }

  if (action.kind === "move-running-home") {
    let installedTarget = false;
    let boundApp: ActiveAppInstance | null = null;
    try {
      if (action.installTarget) {
        await deps.install(action.slug, action.targetScope, effectivePeerId);
        installedTarget = true;
      }
      boundApp = await deps.bind(action.appId, null, action.targetScope, effectivePeerId);
    } catch (err) {
      const conflict = parseAppAlreadyRunningError(err);
      if (installedTarget) {
        try {
          await deps.uninstall(action.slug, action.targetScope, effectivePeerId);
        } catch {
          if (!conflict) {
            deps.notifyError(noticeId, sidebarAppDropError(source, targetScope, true), rawErrorDetail(err));
            return false;
          }
        }
      }
      if (conflict) {
        await deps.refresh(effectivePeerId);
        deps.openApp(workspaceId, conflict.app_id, effectivePeerId);
        return true;
      }
      deps.notifyError(noticeId, sidebarAppDropError(source, targetScope), rawErrorDetail(err));
      return false;
    }
    if (action.uninstallSource) {
      try {
        await deps.uninstall(action.slug, action.sourceScope, effectivePeerId);
      } catch (err) {
        deps.notifyError(noticeId, sidebarAppDropError(source, targetScope), rawErrorDetail(err));
        return false;
      }
    }
    onSuccess?.();
    deps.markArrival(boundApp.app_id);
    return true;
  }

  if (action.kind === "move-stopped-home") {
    let installedTarget = false;
    try {
      if (action.installTarget) {
        await deps.install(action.slug, action.targetScope, effectivePeerId);
        installedTarget = true;
      }
      if (action.uninstallSource) {
        await deps.uninstall(action.slug, action.sourceScope, effectivePeerId);
      }
      onSuccess?.();
      return true;
    } catch (err) {
      if (installedTarget) {
        try {
          await deps.uninstall(action.slug, action.targetScope, effectivePeerId);
        } catch {
          deps.notifyError(noticeId, sidebarAppDropError(source, targetScope, true), rawErrorDetail(err));
          return false;
        }
      }
      deps.notifyError(noticeId, sidebarAppDropError(source, targetScope), rawErrorDetail(err));
      return false;
    }
  }

  try {
    const app = await deps.launch(action.slug, action.targetScope, workspaceId, effectivePeerId);
    onSuccess?.();
    deps.openApp(app.workspace_id || workspaceId, app.app_id, effectivePeerId);
    deps.markArrival(app.app_id);
    return true;
  } catch (err) {
    const conflict = parseAppAlreadyRunningError(err);
    if (conflict) {
      await deps.refresh(effectivePeerId);
      deps.openApp(workspaceId, conflict.app_id, effectivePeerId);
      return true;
    }
    deps.notifyError(noticeId, sidebarAppDropError(source, targetScope), rawErrorDetail(err));
    return false;
  }
}
