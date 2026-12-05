import { useEffect, useState } from "react";
import { workspaceAppsSelectionStore } from "../../lib/workspaceApps";
import type { DockLayoutSolution, SurfaceWindowState } from "./surfaceWindowModel";

/**
 * Activating a docked app first makes something else give way (see `revealDockedSurface`).
 * If the app still has no room, `openAsMain` shows it as main content instead of nothing.
 */
export function useSplitRevealFallback(input: {
  ready: boolean;
  windowState: SurfaceWindowState;
  layout: DockLayoutSolution;
  liveKeys: ReadonlySet<string>;
  openAsMain: (appId: string) => void;
}): void {
  const { ready, windowState, layout, liveKeys, openAsMain } = input;
  const [pending, setPending] = useState<string | null>(null);

  useEffect(
    () => workspaceAppsSelectionStore.subscribeActivation(({ appId }) => setPending(appId)),
    [],
  );

  useEffect(() => {
    if (!pending) return;
    const entry = windowState.entries[pending];
    if (entry?.mode !== "docked") {
      setPending(null);
      return;
    }
    const zonesLoaded = !entry.workspaceId || entry.workspaceId === windowState.activeWorkspaceId;
    if (!ready || !zonesLoaded || !liveKeys.has(pending)) return;
    setPending(null);
    if (!layout.slotsByKey.has(pending)) openAsMain(pending);
  }, [pending, ready, windowState, layout, liveKeys, openAsMain]);
}
