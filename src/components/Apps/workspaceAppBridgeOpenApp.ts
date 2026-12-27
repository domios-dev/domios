// i18n-ignore-file: programmatic JSON-RPC bridge error payloads returned to app iframes
import {
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
  type OpenAppLinkRequest,
  type OpenAppLinkResult,
  type OpenAppLinkSuccess,
} from "../../lib/workspaceApps";
import { readRememberedAppPlacement } from "../../lib/workspaceAppsDeepLink";
import {
  DOMIOS_APP_PROTOCOL,
  hasAppRevealGesture,
  type AppRevealGate,
  type AppRevealIntent,
} from "./workspaceAppBridgeModel";
import { resolveOpenLinkAction } from "./workspaceAppChromeModel";
import {
  focusWorkspaceAppWindow,
  markRememberedDetachedState,
} from "./workspaceAppNativeWindows";
import { appSurface, findSurfaceZone } from "./workspaceAppWindowModel";
import { workspaceAppWindowStore } from "./workspaceAppWindowStore";
import { appIdentity } from "./placementMemoryModel";

export type DomiosOpenAppResultMessage =
  | {
      protocol: typeof DOMIOS_APP_PROTOCOL;
      type: "domios:open-app-result";
      id: number;
      ok: true;
      appId: string;
      slug: string;
      reused: boolean;
      handle: string;
    }
  | {
      protocol: typeof DOMIOS_APP_PROTOCOL;
      type: "domios:open-app-result";
      id: number;
      ok: false;
      error: string;
      message: string;
      installHint?: string;
    };

export type AppOpenAppOutcome =
  | {
      ok: true;
      appId: string;
      slug: string;
      reused: boolean;
      handle: string;
      deliveryId: string;
      instance: ActiveAppInstance;
    }
  | {
      ok: false;
      error: string;
      message: string;
      installHint?: string;
    };

export interface HandleAppOpenAppParams {
  callerAppId: string;
  rawSlug: unknown;
  rawObject: unknown;
  rawHandle?: unknown;
  payload?: unknown;
  intent: AppRevealIntent;
  gate: AppRevealGate;
  isCurrent: () => boolean;
  openLink: (req: OpenAppLinkRequest) => Promise<OpenAppLinkResult>;
  onOpened?: (opened: OpenAppLinkSuccess) => void;
}

export function buildDomiosOpenAppResultMessage(
  id: number,
  outcome: AppOpenAppOutcome,
): DomiosOpenAppResultMessage {
  if (outcome.ok) {
    return {
      protocol: DOMIOS_APP_PROTOCOL,
      type: "domios:open-app-result",
      id,
      ok: true,
      appId: outcome.appId,
      slug: outcome.slug,
      reused: outcome.reused,
      handle: outcome.handle,
    };
  }
  return {
    protocol: DOMIOS_APP_PROTOCOL,
    type: "domios:open-app-result",
    id,
    ok: false,
    error: outcome.error,
    message: outcome.message,
    ...(outcome.installHint ? { installHint: outcome.installHint } : {}),
  };
}

export async function handleAppOpenAppRequest({
  callerAppId,
  rawSlug,
  rawObject,
  rawHandle,
  payload,
  intent,
  gate,
  isCurrent,
  openLink,
  onOpened,
}: HandleAppOpenAppParams): Promise<AppOpenAppOutcome> {
  if (!hasAppRevealGesture(intent)) {
    return {
      ok: false,
      error: "gesture_required",
      message: "Opening another app requires a direct user gesture in the app",
    };
  }
  const slug = typeof rawSlug === "string" ? rawSlug.trim() : "";
  if (!slug) {
    return {
      ok: false,
      error: "invalid_request",
      message: "A non-empty target app slug is required",
    };
  }
  const object = typeof rawObject === "string" ? rawObject.trim() : "";
  if (!object) {
    return {
      ok: false,
      error: "invalid_request",
      message: "A non-empty object identifier is required",
    };
  }
  const handle =
    typeof rawHandle === "string" && rawHandle.trim() ? rawHandle.trim() : undefined;

  if (!gate.claim()) {
    return {
      ok: false,
      error: "busy",
      message: "An openApp request is already in progress",
    };
  }
  let acted = false;
  try {
    const admitted = await openLink({
      slug,
      object,
      ...(handle ? { handle } : {}),
      ...(payload !== undefined ? { payload } : {}),
      caller_app_id: callerAppId,
    });
    if (!admitted.ok) {
      return {
        ok: false,
        error: admitted.error,
        message: admitted.message,
        ...(admitted.install_hint ? { installHint: admitted.install_hint } : {}),
      };
    }
    if (!isCurrent()) {
      return {
        ok: false,
        error: "stale",
        message: "App frame changed before openApp completed",
      };
    }
    acted = true;
    onOpened?.(admitted);
    return {
      ok: true,
      appId: admitted.app_id,
      slug: admitted.slug,
      reused: admitted.reused,
      handle: admitted.handle,
      deliveryId: admitted.delivery_id,
      instance: admitted.instance,
    };
  } catch (err) {
    return {
      ok: false,
      error: "open_app_failed",
      message: err instanceof Error ? err.message : "Unable to open app",
    };
  } finally {
    gate.release(acted);
  }
}

export function applyOpenAppPlacementAndFocus(
  instance: ActiveAppInstance,
  peerId?: string | null,
  options?: { focus?: boolean },
): void {
  const focus = options?.focus !== false;
  if (peerId) {
    workspaceAppsSelectionStore.rememberAppPeer(instance.app_id, peerId);
  }
  const state = workspaceAppWindowStore.get();
  const entry = state.entries[instance.app_id];
  const targetZones = state.zonesByWorkspace[instance.workspace_id] ?? state.zones;
  const dockZone =
    entry?.mode === "docked"
      ? (findSurfaceZone(targetZones, instance.app_id) ?? findSurfaceZone(state.zones, instance.app_id))
      : null;
  const isDockHidden = Boolean(
    dockZone &&
      ((targetZones[dockZone]?.hidden.includes(instance.app_id) ?? false) ||
        state.zones[dockZone].hidden.includes(instance.app_id)),
  );
  const hasPerWorkspacePlacement =
    !peerId && workspaceAppWindowStore.hasLastPlacement(instance.workspace_id, appIdentity(instance));
  const action = resolveOpenLinkAction({
    currentMode: entry?.mode,
    isDockHidden,
    // A per-workspace placement record beats the per-app default; the host restores it on activation.
    rememberedMode: hasPerWorkspacePlacement
      ? null
      : readRememberedAppPlacement(instance.slug),
  });
  switch (action.kind) {
    case "focus-detached":
      if (!focus) return;
      void focusWorkspaceAppWindow(instance.app_id)
        .then((focused) => {
          if (!focused) {
            markRememberedDetachedState(instance.app_id, false);
            workspaceAppWindowStore.undockToTab(instance.app_id, instance.workspace_id);
            workspaceAppsSelectionStore.openApp(instance.workspace_id, instance.app_id, peerId);
          }
        })
        .catch(() => {
          markRememberedDetachedState(instance.app_id, false);
          workspaceAppWindowStore.undockToTab(instance.app_id, instance.workspace_id);
          workspaceAppsSelectionStore.openApp(instance.workspace_id, instance.app_id, peerId);
        });
      return;
    case "focus-docked":
      if (action.unhide) {
        workspaceAppWindowStore.setSurfaceHidden(appSurface(instance.app_id), false);
      }
      if (focus) {
        workspaceAppsSelectionStore.focusApp(instance.workspace_id, instance.app_id, peerId);
      }
      return;
    case "focus-floating":
      if (focus) {
        workspaceAppWindowStore.bringToFront(instance.app_id);
        workspaceAppsSelectionStore.focusApp(instance.workspace_id, instance.app_id, peerId);
      }
      return;
    case "dock-right":
      workspaceAppWindowStore.dockApp(instance.app_id, instance.workspace_id, "right");
      if (focus) {
        workspaceAppsSelectionStore.focusApp(instance.workspace_id, instance.app_id, peerId);
      }
      return;
    case "open-floating":
      workspaceAppWindowStore.setMode(instance.app_id, instance.workspace_id, "floating");
      if (focus) {
        workspaceAppsSelectionStore.focusApp(instance.workspace_id, instance.app_id, peerId);
      }
      return;
    case "open-full":
      if (focus) {
        workspaceAppsSelectionStore.openApp(instance.workspace_id, instance.app_id, peerId);
      } else if (hasPerWorkspacePlacement) {
        workspaceAppWindowStore.requestPlacementRestore(instance.app_id);
      }
      return;
  }
}
