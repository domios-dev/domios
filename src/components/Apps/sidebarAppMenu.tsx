import type { SyntheticEvent } from "react";
import { ArrowDownLeft, Copy, ExternalLink, EyeOff, Maximize2, PanelRight, Play, RotateCw, Square } from "lucide-react";
import { publishNotice } from "../../lib/notices";
import { relayTarget } from "../../lib/webApi";
import { rememberAppPlacement } from "../../lib/workspaceAppsDeepLink";
import {
  canRemoveAppFromScope,
  closeWorkspaceApp,
  getLocalWorkspaceAppOrigin,
  isSurfaceWorkspaceApp,
  normalizeAppPeerId,
  peekLocalWorkspaceAppOrigin,
  reloadWorkspaceApp,
  resolveAppScope,
  sidebarScopeRemoveLabel,
  uninstallWorkspaceApp,
  workspaceAppsPendingStore,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
  type AppScope,
  type WorkspaceAppSource,
} from "../../lib/workspaceApps";
import type { DropdownMenuEntry } from "../shared/DropdownMenu";
import { resolveWorkspaceAppIframeUrl } from "./workspaceAppBridgeModel";
import { resolveSurfaceAppCopyUrl } from "./workspaceAppHostModel";
import {
  closeWorkspaceAppWindow,
  focusWorkspaceAppWindow,
  getRememberedDetachedApp,
  isNativeDesktopAppWindowsSupported,
  markRememberedDetachedState,
  openWorkspaceAppWindow,
  upsertRememberedDetachedApp,
} from "./workspaceAppNativeWindows";
import { detachedAppOwnerPeer } from "./detachedAppPeer";
import { workspaceAppWindowStore } from "./workspaceAppWindowStore";
import { t } from "../../i18n";

export function stopSidebarMenuEvent(event: SyntheticEvent): void {
  event.stopPropagation();
}

function dockWorkspaceAppRight(app: ActiveAppInstance, workspaceId: string, peerId?: string | null): void {
  const targetWorkspaceId = app.workspace_id || workspaceId;
  const normalizedPeerId = normalizeAppPeerId(peerId);
  workspaceAppsSelectionStore.rememberAppPeer(app.app_id, normalizedPeerId);
  if (workspaceAppWindowStore.isDetached(app.app_id)) {
    markRememberedDetachedState(app.app_id, false);
    void closeWorkspaceAppWindow(app.app_id).catch(() => undefined);
  }
  workspaceAppWindowStore.dockApp(app.app_id, targetWorkspaceId, "right");
  workspaceAppsSelectionStore.closeApp(app.app_id, normalizedPeerId ?? undefined);
}

// A zone that does not fit shows no header, so the row menu must still reach its apps.
function openDockedAppAsTab(app: ActiveAppInstance, workspaceId: string, peerId?: string | null): void {
  const targetWorkspaceId = app.workspace_id || workspaceId;
  workspaceAppWindowStore.setMode(app.app_id, targetWorkspaceId, "full");
  rememberAppPlacement(app.slug, "full");
  workspaceAppsSelectionStore.openApp(targetWorkspaceId, app.app_id, peerId);
}

function popOutWorkspaceApp(app: ActiveAppInstance, workspaceId: string, peerId: string | null): void {
  workspaceAppsSelectionStore.rememberAppPeer(app.app_id, peerId);
  const targetWorkspaceId = app.workspace_id || workspaceId;
  if (!isNativeDesktopAppWindowsSupported()) {
    workspaceAppWindowStore.setMode(app.app_id, targetWorkspaceId, "floating");
    workspaceAppsSelectionStore.closeApp(app.app_id);
    return;
  }

  const remembered = getRememberedDetachedApp(app);
  const cachedBounds = workspaceAppWindowStore.getDetachedBounds(app.app_id);
  const x = cachedBounds?.x ?? remembered?.x;
  const y = cachedBounds?.y ?? remembered?.y;
  const width = cachedBounds?.width ?? remembered?.width;
  const height = cachedBounds?.height ?? remembered?.height;

  workspaceAppWindowStore.detachToOsWindow(app.app_id, targetWorkspaceId);
  workspaceAppsSelectionStore.closeApp(app.app_id);
  upsertRememberedDetachedApp({
    appId: app.app_id,
    slug: app.slug ?? null,
    scope: resolveAppScope(app),
    workspaceId: targetWorkspaceId,
    title: app.title,
    detached: true,
    x,
    y,
    width,
    height,
  });

  void openWorkspaceAppWindow({
    appId: app.app_id,
    workspaceId: targetWorkspaceId,
    title: app.title,
    peerId,
    x,
    y,
    width,
    height,
  })
    .then((opened) => {
      if (!opened) return;
      workspaceAppWindowStore.setDetachedBounds(app.app_id, opened);
      upsertRememberedDetachedApp({
        appId: app.app_id,
        slug: app.slug ?? null,
        scope: resolveAppScope(app),
        workspaceId: targetWorkspaceId,
        title: app.title,
        detached: true,
        x: opened.x,
        y: opened.y,
        width: opened.width,
        height: opened.height,
      });
    })
    .catch(() => {
      markRememberedDetachedState(app.app_id, false);
      workspaceAppWindowStore.setMode(app.app_id, targetWorkspaceId, "floating");
    });
}

async function copyWorkspaceAppUrl(app: ActiveAppInstance, peerId?: string | null): Promise<void> {
  if (isSurfaceWorkspaceApp(app)) {
    const surfaceUrl = resolveSurfaceAppCopyUrl(app);
    if (surfaceUrl && typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(surfaceUrl).catch(() => undefined);
    }
    return;
  }
  const remotePeerId = normalizeAppPeerId(peerId) ?? relayTarget()?.id ?? null;
  let remoteAppOrigin = remotePeerId ? peekLocalWorkspaceAppOrigin(remotePeerId, app.app_id) : null;
  if (remotePeerId && !remoteAppOrigin) {
    remoteAppOrigin = await getLocalWorkspaceAppOrigin(remotePeerId, app.app_id).catch(() => null);
  }
  const resolved = resolveWorkspaceAppIframeUrl(app, remotePeerId, remoteAppOrigin);
  const urlToCopy = resolved?.iframeUrl ?? app.frame_url;
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(urlToCopy).catch(() => undefined);
  }
}

function rawErrorDetail(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  const text = String(err ?? "").trim();
  return text || "Unknown error";
}

export function formatSidebarStopErrorTitle(title: string | undefined): string {
  return t("Couldn't stop {name}.", { name: title?.trim() || t("app") });
}

export function formatStopAppError(title: string | undefined, err: unknown): string {
  const name = title?.trim() || "app";
  const raw = err instanceof Error ? err.message : String(err ?? "");
  const clean = raw.replace(/\s+/g, " ").trim();
  if (
    !clean ||
    /^failed to fetch$/i.test(clean) ||
    /networkerror|load failed|connection refused|econnrefused|reconnect/i.test(clean)
  ) {
    return `Could not stop ${name} while reconnecting to Domios.`;
  }
  const sentence = /[.!?]$/.test(clean) ? clean : `${clean}.`;
  return `Could not stop ${name}: ${sentence}`;
}

export async function stopWorkspaceAppById(
  appId: string,
  title?: string,
  closeFn: (id: string) => Promise<void> = closeWorkspaceApp,
  options?: { conciseTitle?: boolean },
): Promise<boolean> {
  workspaceAppsPendingStore.markStopping(appId);
  try {
    await closeFn(appId);
    markRememberedDetachedState(appId, false);
    workspaceAppWindowStore.removeApp(appId);
    workspaceAppsSelectionStore.closeApp(appId);
    void closeWorkspaceAppWindow(appId).catch(() => undefined);
    return true;
  } catch (err) {
    publishNotice({
      kind: "toast",
      severity: "Error",
      id: `workspace-app-stop:${appId}`,
      title: options?.conciseTitle ? formatSidebarStopErrorTitle(title) : formatStopAppError(title, err),
      detail: rawErrorDetail(err),
    });
    return false;
  } finally {
    workspaceAppsPendingStore.clearStopping(appId);
  }
}

export function stopSidebarWorkspaceApp(
  appId: string,
  title?: string,
  peerId?: string | null,
): Promise<boolean> {
  const normalizedPeerId = normalizeAppPeerId(peerId);
  return stopWorkspaceAppById(
    appId,
    title,
    normalizedPeerId ? (id) => closeWorkspaceApp(id, normalizedPeerId) : closeWorkspaceApp,
    { conciseTitle: true },
  );
}

export async function removeSidebarAppFromScope(
  slug: string,
  scope: AppScope,
  title?: string,
): Promise<boolean> {
  try {
    await uninstallWorkspaceApp(slug, scope);
    return true;
  } catch (err) {
    publishNotice({
      kind: "toast",
      severity: "Error",
      id: `workspace-app-remove:${slug}`,
      title: t("Couldn't remove {name}.", { name: title?.trim() || t("app") }),
      detail: rawErrorDetail(err),
    });
    return false;
  }
}

function showDetachedWorkspaceApp(app: ActiveAppInstance, workspaceId: string): void {
  const targetWorkspaceId = app.workspace_id || workspaceId;
  void focusWorkspaceAppWindow(app.app_id)
    .then((focused) => {
      if (!focused) {
        markRememberedDetachedState(app.app_id, false);
        workspaceAppWindowStore.undockToTab(app.app_id, targetWorkspaceId);
        workspaceAppsSelectionStore.openApp(targetWorkspaceId, app.app_id, detachedAppOwnerPeer(app.app_id));
      }
    })
    .catch(() => {
      markRememberedDetachedState(app.app_id, false);
      workspaceAppWindowStore.undockToTab(app.app_id, targetWorkspaceId);
      workspaceAppsSelectionStore.openApp(targetWorkspaceId, app.app_id, detachedAppOwnerPeer(app.app_id));
    });
}

function returnDetachedAppToDomios(app: ActiveAppInstance, workspaceId: string): void {
  const targetWorkspaceId = app.workspace_id || workspaceId;
  markRememberedDetachedState(app.app_id, false);
  workspaceAppWindowStore.undockToTab(app.app_id, targetWorkspaceId);
  workspaceAppsSelectionStore.openApp(targetWorkspaceId, app.app_id, detachedAppOwnerPeer(app.app_id));
  void closeWorkspaceAppWindow(app.app_id).catch(() => undefined);
}

export function buildRunningAppMenuItems({
  app,
  workspaceId,
  scope,
  peerId,
  bundledByTeam,
  installedInScope = false,
  stopping = false,
  onStop,
  onRemove,
}: {
  app: ActiveAppInstance;
  workspaceId: string;
  scope?: AppScope;
  peerId?: string | null;
  bundledByTeam?: string | null;
  installedInScope?: boolean;
  stopping?: boolean;
  onOpen?: () => void;
  onStop?: (appId: string) => void;
  onRemove?: () => void;
}): DropdownMenuEntry[] {
  const normalizedPeerId = normalizeAppPeerId(peerId);
  const targetWorkspaceId = app.workspace_id || workspaceId;
  const effectiveScope = scope ?? resolveAppScope(app);
  const isSurface = isSurfaceWorkspaceApp(app);
  const removeLabel = sidebarScopeRemoveLabel(effectiveScope);
  const removeRunningTeamApp = effectiveScope.kind === "team";
  const canRemove = removeRunningTeamApp || Boolean(
    removeLabel &&
      app.slug &&
      canRemoveAppFromScope({
        scope: effectiveScope,
        peerId: normalizedPeerId,
        slug: app.slug,
        bundledByTeam: bundledByTeam ?? app.bundled_by_team,
        bundledByPlugin: app.bundled_by_plugin,
        isSurface,
        sourceKind: app.source?.kind ?? null,
        installedInScope,
      }),
  );
  const removeItem: DropdownMenuEntry | null =
    canRemove && removeLabel
      ? {
          label: removeLabel,
          icon: <EyeOff size={12} strokeWidth={1.8} aria-hidden="true" />,
          "data-testid": "app-menu-remove",
          onClick: () => {
            if (onRemove) onRemove();
            else if (removeRunningTeamApp) void stopSidebarWorkspaceApp(app.app_id, app.title, normalizedPeerId);
            else if (app.slug) void removeSidebarAppFromScope(app.slug, effectiveScope, app.title);
          },
        }
      : null;

  const isDetached = !normalizedPeerId && workspaceAppWindowStore.isDetached(app.app_id);
  const items: DropdownMenuEntry[] = [
    {
      label: t("Dock right"),
      icon: <PanelRight size={12} strokeWidth={1.8} aria-hidden="true" />,
      "data-testid": "app-menu-split",
      onClick: () => dockWorkspaceAppRight(app, targetWorkspaceId, normalizedPeerId),
    },
  ];

  if (workspaceAppWindowStore.get().entries[app.app_id]?.mode === "docked") {
    items.push({
      label: t("Open as tab"),
      icon: <Maximize2 size={12} strokeWidth={1.8} aria-hidden="true" />,
      "data-testid": "app-menu-open-tab",
      onClick: () => openDockedAppAsTab(app, targetWorkspaceId, normalizedPeerId),
    });
  }

  if (isDetached) {
    items.push(
      {
        label: t("Show window"),
        icon: <ExternalLink size={12} strokeWidth={1.8} aria-hidden="true" />,
        "data-testid": "app-menu-show-window",
        onClick: () => showDetachedWorkspaceApp(app, targetWorkspaceId),
      },
      {
        label: t("Return to Domios"),
        icon: <ArrowDownLeft size={12} strokeWidth={1.8} aria-hidden="true" />,
        "data-testid": "app-menu-return-domios",
        onClick: () => returnDetachedAppToDomios(app, targetWorkspaceId),
      },
    );
  } else if (!normalizedPeerId && isNativeDesktopAppWindowsSupported()) {
    items.push({
      label: t("Pop out to window"),
      icon: <ExternalLink size={12} strokeWidth={1.8} aria-hidden="true" />,
      "data-testid": "app-menu-popout",
      onClick: () => popOutWorkspaceApp(app, targetWorkspaceId, normalizedPeerId),
    });
  }

  if (!isSurface) {
    items.push({
      label: t("Reload app"),
      icon: <RotateCw size={12} strokeWidth={1.8} aria-hidden="true" />,
      "data-testid": "app-menu-reload",
      onClick: () => {
        void reloadWorkspaceApp(app.app_id, normalizedPeerId).catch(() => undefined);
      },
    });
  }

  items.push(
    {
      label: t("Copy link"),
      icon: <Copy size={12} strokeWidth={1.8} aria-hidden="true" />,
      "data-testid": "app-menu-copy-url",
      onClick: () => {
        void copyWorkspaceAppUrl(app, normalizedPeerId);
      },
    },
  );

  if (removeItem) {
    items.push(removeItem);
  }

  items.push(
    { separator: true, key: "app-danger-sep" },
    {
      label: t("Stop app"),
      icon: <Square size={12} strokeWidth={1.8} aria-hidden="true" />,
      danger: true,
      disabled: stopping,
      "data-testid": "app-menu-stop",
      onClick: () => {
        if (onStop) onStop(app.app_id);
        else void stopSidebarWorkspaceApp(app.app_id, app.title, normalizedPeerId);
      },
    },
  );

  return items;
}

export function buildSavedAppMenuItems({
  slug,
  title,
  scope,
  peerId,
  bundledByTeam,
  bundledByPlugin,
  isSurface = false,
  sourceKind = null,
  launching,
  onLaunch,
  onRemove,
}: {
  slug: string | null;
  title?: string;
  scope?: AppScope;
  peerId?: string | null;
  bundledByTeam?: string | null;
  bundledByPlugin?: string | null;
  isSurface?: boolean;
  sourceKind?: WorkspaceAppSource["kind"] | null;
  launching: boolean;
  onLaunch: () => void;
  onRemove?: () => void;
}): DropdownMenuEntry[] {
  const normalizedPeerId = normalizeAppPeerId(peerId);
  const items: DropdownMenuEntry[] = [
    {
      label: isSurface ? t("Open") : t("Launch app"),
      icon: <Play size={12} strokeWidth={1.8} aria-hidden="true" />,
      disabled: launching,
      "data-testid": "app-menu-launch",
      onClick: onLaunch,
    },
  ];

  const removeLabel = scope ? sidebarScopeRemoveLabel(scope) : null;
  if (
    scope &&
    removeLabel &&
    slug &&
    canRemoveAppFromScope({
      scope,
      peerId: normalizedPeerId,
      slug,
      bundledByTeam,
      bundledByPlugin,
      isSurface,
      sourceKind,
      installedInScope: true,
    })
  ) {
    items.push({
      label: removeLabel,
      icon: <EyeOff size={12} strokeWidth={1.8} aria-hidden="true" />,
      "data-testid": "app-menu-remove",
      onClick: () => {
        if (onRemove) onRemove();
        else void removeSidebarAppFromScope(slug, scope, title);
      },
    });
  }

  return items;
}
