import type { SyntheticEvent } from "react";
import { ArrowDownLeft, Copy, ExternalLink, PanelRight, Play, RotateCw, Square, Trash2 } from "lucide-react";
import { publishNotice } from "../../lib/notices";
import { relayTarget } from "../../lib/webApi";
import {
  closeWorkspaceApp,
  deleteSavedWorkspaceApp,
  getLocalWorkspaceAppOrigin,
  normalizeAppPeerId,
  peekLocalWorkspaceAppOrigin,
  reloadWorkspaceApp,
  resolveAppScope,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
} from "../../lib/workspaceApps";
import type { DropdownMenuEntry } from "../shared/DropdownMenu";
import { resolveWorkspaceAppIframeUrl } from "./workspaceAppBridgeModel";
import {
  closeWorkspaceAppWindow,
  focusWorkspaceAppWindow,
  getRememberedDetachedApp,
  isNativeDesktopAppWindowsSupported,
  markRememberedDetachedState,
  openWorkspaceAppWindow,
  upsertRememberedDetachedApp,
} from "./workspaceAppNativeWindows";
import { workspaceAppWindowStore } from "./workspaceAppWindowStore";

export function stopSidebarMenuEvent(event: SyntheticEvent): void {
  event.stopPropagation();
}

function dockWorkspaceAppRight(app: ActiveAppInstance, workspaceId: string, peerId?: string | null): void {
  const targetWorkspaceId = app.workspace_id || workspaceId;
  const normalizedPeerId = normalizeAppPeerId(peerId);
  workspaceAppsSelectionStore.rememberAppPeer(app.app_id, normalizedPeerId);
  if (!normalizedPeerId && workspaceAppWindowStore.isDetached(app.app_id)) {
    markRememberedDetachedState(app.app_id, false);
    void closeWorkspaceAppWindow(app.app_id).catch(() => undefined);
  }
  workspaceAppWindowStore.dockRight(app.app_id, targetWorkspaceId);
  workspaceAppsSelectionStore.closeApp(app.app_id, normalizedPeerId ?? undefined);
}

function popOutWorkspaceApp(app: ActiveAppInstance, workspaceId: string): void {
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
  const remotePeerId = normalizeAppPeerId(peerId) ?? relayTarget()?.id ?? null;
  let localAppOrigin = remotePeerId ? peekLocalWorkspaceAppOrigin() : null;
  if (remotePeerId && !localAppOrigin) {
    localAppOrigin = await getLocalWorkspaceAppOrigin().catch(() => null);
  }
  const resolved = resolveWorkspaceAppIframeUrl(app, remotePeerId, localAppOrigin);
  const urlToCopy = resolved?.iframeUrl ?? app.serve_url;
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(urlToCopy).catch(() => undefined);
  }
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
): Promise<boolean> {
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
      title: formatStopAppError(title, err),
    });
    return false;
  }
}

function stopWorkspaceApp(appId: string, title?: string, peerId?: string | null): void {
  const normalizedPeerId = normalizeAppPeerId(peerId);
  void stopWorkspaceAppById(
    appId,
    title,
    normalizedPeerId ? (id) => closeWorkspaceApp(id, normalizedPeerId) : closeWorkspaceApp,
  );
}

function showDetachedWorkspaceApp(app: ActiveAppInstance, workspaceId: string): void {
  const targetWorkspaceId = app.workspace_id || workspaceId;
  void focusWorkspaceAppWindow(app.app_id)
    .then((focused) => {
      if (!focused) {
        markRememberedDetachedState(app.app_id, false);
        workspaceAppWindowStore.undockToTab(app.app_id, targetWorkspaceId);
        workspaceAppsSelectionStore.openApp(targetWorkspaceId, app.app_id);
      }
    })
    .catch(() => {
      markRememberedDetachedState(app.app_id, false);
      workspaceAppWindowStore.undockToTab(app.app_id, targetWorkspaceId);
      workspaceAppsSelectionStore.openApp(targetWorkspaceId, app.app_id);
    });
}

function returnDetachedAppToDomios(app: ActiveAppInstance, workspaceId: string): void {
  const targetWorkspaceId = app.workspace_id || workspaceId;
  markRememberedDetachedState(app.app_id, false);
  workspaceAppWindowStore.undockToTab(app.app_id, targetWorkspaceId);
  workspaceAppsSelectionStore.openApp(targetWorkspaceId, app.app_id);
  void closeWorkspaceAppWindow(app.app_id).catch(() => undefined);
}

export function buildRunningAppMenuItems({
  app,
  workspaceId,
  peerId,
  onStop,
}: {
  app: ActiveAppInstance;
  workspaceId: string;
  peerId?: string | null;
  onStop?: (appId: string) => void;
}): DropdownMenuEntry[] {
  const normalizedPeerId = normalizeAppPeerId(peerId);
  const targetWorkspaceId = app.workspace_id || workspaceId;
  const isDetached = !normalizedPeerId && workspaceAppWindowStore.isDetached(app.app_id);
  const items: DropdownMenuEntry[] = [
    {
      label: "Open in split",
      icon: <PanelRight size={12} strokeWidth={1.8} aria-hidden="true" />,
      "data-testid": "app-menu-split",
      onClick: () => dockWorkspaceAppRight(app, targetWorkspaceId, normalizedPeerId),
    },
  ];

  if (isDetached) {
    items.push(
      {
        label: "Show window",
        icon: <ExternalLink size={12} strokeWidth={1.8} aria-hidden="true" />,
        "data-testid": "app-menu-show-window",
        onClick: () => showDetachedWorkspaceApp(app, targetWorkspaceId),
      },
      {
        label: "Return to Domios",
        icon: <ArrowDownLeft size={12} strokeWidth={1.8} aria-hidden="true" />,
        "data-testid": "app-menu-return-domios",
        onClick: () => returnDetachedAppToDomios(app, targetWorkspaceId),
      },
    );
  } else if (!normalizedPeerId && isNativeDesktopAppWindowsSupported()) {
    items.push({
      label: "Pop out to window",
      icon: <ExternalLink size={12} strokeWidth={1.8} aria-hidden="true" />,
      "data-testid": "app-menu-popout",
      onClick: () => popOutWorkspaceApp(app, targetWorkspaceId),
    });
  }

  items.push(
    {
      label: "Reload app",
      icon: <RotateCw size={12} strokeWidth={1.8} aria-hidden="true" />,
      "data-testid": "app-menu-reload",
      onClick: () => {
        void reloadWorkspaceApp(app.app_id, normalizedPeerId).catch(() => undefined);
      },
    },
    {
      label: "Copy URL",
      icon: <Copy size={12} strokeWidth={1.8} aria-hidden="true" />,
      "data-testid": "app-menu-copy-url",
      onClick: () => {
        void copyWorkspaceAppUrl(app, normalizedPeerId);
      },
    },
    { separator: true, key: "app-danger-sep" },
    {
      label: "Stop app",
      icon: <Square size={12} strokeWidth={1.8} aria-hidden="true" />,
      danger: true,
      "data-testid": "app-menu-stop",
      onClick: () => {
        if (onStop) onStop(app.app_id);
        else stopWorkspaceApp(app.app_id, app.title, normalizedPeerId);
      },
    },
  );

  return items;
}

export function buildSavedAppMenuItems({
  slug,
  workspaceId,
  peerId,
  launching,
  onLaunch,
}: {
  slug: string | null;
  workspaceId: string;
  peerId?: string | null;
  launching: boolean;
  onLaunch: () => void;
}): DropdownMenuEntry[] {
  const normalizedPeerId = normalizeAppPeerId(peerId);
  const items: DropdownMenuEntry[] = [
    {
      label: "Launch app",
      icon: <Play size={12} strokeWidth={1.8} aria-hidden="true" />,
      disabled: launching,
      "data-testid": "app-menu-launch",
      onClick: onLaunch,
    },
  ];

  if (slug) {
    items.push(
      { separator: true, key: "saved-app-danger-sep" },
      {
        label: "Delete saved app",
        icon: <Trash2 size={12} strokeWidth={1.8} aria-hidden="true" />,
        danger: true,
        "data-testid": "app-menu-delete",
        onClick: () => {
          void deleteSavedWorkspaceApp(slug, workspaceId, normalizedPeerId).catch(() => undefined);
        },
      },
    );
  }

  return items;
}
