import { useEffect } from "react";
import { listen, type UnlistenFn } from "../../lib/bridge";
import { peerEventRail } from "../../lib/peerEventRail";
import {
  normalizeAppPeerId,
  upsertActiveWorkspaceApp,
  type WorkspaceAppOpenLinkEvent,
} from "../../lib/workspaceApps";
import { enqueuePendingAppLinkMessage } from "../../lib/workspaceAppsDeepLink";
import { applyOpenAppPlacementAndFocus } from "./workspaceAppBridgeOpenApp";

function handleOpenLinkEvent(
  event: WorkspaceAppOpenLinkEvent,
  peerId?: string | null,
): void {
  if (!event || !event.app_id || !event.instance) return;
  upsertActiveWorkspaceApp(event.instance, peerId);
  if (event.delivery_id) {
    enqueuePendingAppLinkMessage(peerId, {
      delivery_id: event.delivery_id,
      app_id: event.app_id,
      workspace_id: event.workspace_id,
      handle: event.handle || "open",
      sender_tab_id: event.sender_tab_id ?? null,
      sender_tab_title: event.sender_tab_title ?? null,
      payload: event.payload,
    });
  }
  applyOpenAppPlacementAndFocus(event.instance, peerId, { focus: event.focus === true });
}

export function useWorkspaceAppOpenLinkEvents(selectedPeerId?: string | null): void {
  const explicitPeerId = normalizeAppPeerId(selectedPeerId);

  useEffect(() => {
    let alive = true;
    let unlisten: UnlistenFn | undefined;
    listen<WorkspaceAppOpenLinkEvent>("workspace-app-open-link", (event) => {
      if (!alive) return;
      handleOpenLinkEvent(event.payload, null);
    })
      .then((release) => {
        if (!alive) {
          release();
          return;
        }
        unlisten = release;
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!explicitPeerId) return;
    return peerEventRail.observe(explicitPeerId, (event) => {
      if (event.type === "workspace-app-open-link") {
        handleOpenLinkEvent(event.data, explicitPeerId);
      }
    });
  }, [explicitPeerId]);
}
