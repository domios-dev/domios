import {
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
  type OpenAppLinkRequest,
  type OpenAppLinkResult,
  type OpenAppLinkSuccess,
} from "../../lib/workspaceApps";
import {
  readRememberedAppPlacement,
  resolveOpenLinkPlacement,
} from "../../lib/workspaceAppsDeepLink";
import {
  DOMIOS_APP_PROTOCOL,
  hasAppRevealGesture,
  type AppRevealGate,
  type AppRevealIntent,
} from "./workspaceAppBridgeModel";
import { workspaceAppWindowStore } from "./workspaceAppWindowStore";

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
): void {
  const currentMode = workspaceAppWindowStore.get().entries[instance.app_id]?.mode;
  const placement = resolveOpenLinkPlacement({
    currentMode,
    rememberedMode: readRememberedAppPlacement(instance.slug),
  });
  if (placement === "docked") {
    workspaceAppWindowStore.dockApp(instance.app_id, instance.workspace_id, "right");
  } else if (placement === "floating") {
    workspaceAppWindowStore.setMode(instance.app_id, instance.workspace_id, "floating");
  }
  workspaceAppsSelectionStore.openApp(instance.workspace_id, instance.app_id, peerId);
}
