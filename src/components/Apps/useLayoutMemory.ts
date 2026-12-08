import { useEffect, useState } from "react";
import { workspaceAppsSelectionStore, type ActiveAppInstance } from "../../lib/workspaceApps";
import { noRoomPanesStore } from "./noRoomPanesStore";
import { appIdentity } from "./placementMemoryModel";
import { appSurface, type DockLayoutSolution, type ShellBounds, type SurfaceWindowState, type ViewportSize } from "./surfaceWindowModel";
import { workspaceAppWindowStore } from "./workspaceAppWindowStore";

/**
 * Host wiring for layout memory: keeps surface identities current, returns a reopened app to its
 * last placement, and publishes which docked panes have no room.
 */
export function useLayoutMemory(input: {
  ready: boolean;
  windowState: SurfaceWindowState;
  apps: ReadonlyMap<string, ActiveAppInstance>;
  layout: DockLayoutSolution;
  liveKeys: ReadonlySet<string>;
  shell: ShellBounds;
  sidebarWidth: number;
  getViewport: () => ViewportSize;
}): void {
  const { ready, windowState, apps, layout, liveKeys, shell, sidebarWidth, getViewport } = input;
  const [pending, setPending] = useState<string | null>(null);

  useEffect(
    () =>
      workspaceAppsSelectionStore.subscribeActivation(({ appId, peerId }) => setPending(peerId ? null : appId)),
    [],
  );

  useEffect(() => {
    for (const app of apps.values()) {
      if (windowState.entries[app.app_id]) {
        workspaceAppWindowStore.rememberIdentity(appSurface(app.app_id), appIdentity(app));
      }
    }
  }, [apps, windowState.entries]);

  useEffect(() => {
    if (!pending) return;
    // An app that already has a window is only focused, never moved.
    if (windowState.entries[pending]) {
      setPending(null);
      return;
    }
    const app = apps.get(pending);
    if (!ready || !app || (app.workspace_id && app.workspace_id !== windowState.activeWorkspaceId)) return;
    setPending(null);
    const result = workspaceAppWindowStore.restoreLastPlacement(
      appSurface(app.app_id),
      app.workspace_id,
      appIdentity(app),
      { shell, sidebarWidth, liveKeys, viewport: getViewport() },
    );
    if (!result || result.placed === "main") return;
    workspaceAppsSelectionStore.closeApp(app.app_id);
    workspaceAppsSelectionStore.focusApp(app.workspace_id, app.app_id);
  }, [pending, ready, windowState, apps, shell, sidebarWidth, liveKeys, getViewport]);

  useEffect(() => {
    noRoomPanesStore.publish(new Set(ready ? [...liveKeys].filter((key) => !layout.slotsByKey.has(key)) : []));
  }, [ready, liveKeys, layout]);
}
