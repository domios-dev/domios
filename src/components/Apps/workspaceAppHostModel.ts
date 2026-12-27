import { isSurfaceTab, surfaceOwnerId } from "../../lib/surfaceTab";
import type { SurfaceOwnerClickDecision } from "../../lib/surfaceAppOpenDecision";
import type { Tab } from "../../lib/types";
import { normalizeAppPeerId } from "../../lib/workspaceAppsClient";
import {
  isSurfaceWorkspaceApp,
  SURFACE_APP_ID_PREFIX,
  type ActiveAppInstance,
  type WorkspaceAppSource,
} from "../../lib/workspaceAppsTypes";
import type { RememberedAppPlacement } from "../../lib/workspaceAppsDeepLink";
import type { SurfaceChromeSpec } from "../Surface/surfaceChromeModel";
import { resolveOpenLinkAction, type OpenLinkFocusAction } from "./workspaceAppChromeModel";
import type { WorkspaceAppWindowMode } from "./workspaceAppWindowModel";
import { t } from "../../i18n";

export type WorkspaceAppBodyKind = "surface" | "iframe";

export function isNativeSurfaceApp(
  app: { source?: WorkspaceAppSource | null } | null | undefined,
): boolean {
  return isSurfaceWorkspaceApp(app);
}

export function resolveWorkspaceAppBodyKind(
  app: { source?: WorkspaceAppSource | null } | null | undefined,
): WorkspaceAppBodyKind {
  return isNativeSurfaceApp(app) ? "surface" : "iframe";
}

/**
 * Keeps the browser's page toolbar and Take control inside the app frame while
 * removing duplicate inner Ask buttons so the host header Ask is the single Ask route.
 */
export function stripSurfaceAskChrome(spec: SurfaceChromeSpec): SurfaceChromeSpec {
  return {
    ...spec,
    pointAndAsk: false,
    snip: false,
  };
}

export function resolveSurfaceStreamOwner(
  controllerLabel: string | null | undefined,
  controllerTabId: string | null | undefined,
): string {
  const trimmed = controllerLabel?.trim();
  if (trimmed) return trimmed;
  return controllerTabId ? "" : t("User");
}

export function resolveSurfaceAppCopyUrl(
  app: Pick<ActiveAppInstance, "serve_url" | "state">,
  liveUrl?: string | null,
): string | null {
  const fromLive = liveUrl?.trim();
  if (fromLive) return fromLive;
  if (app.state && typeof app.state === "object" && !Array.isArray(app.state)) {
    const raw = (app.state as { url?: unknown }).url;
    if (typeof raw === "string" && raw.trim()) return raw.trim();
  }
  const fallback = app.serve_url?.trim();
  return fallback || null;
}

export function surfaceAppIdForTab(tabId: string): string {
  return `${SURFACE_APP_ID_PREFIX}${tabId.trim()}`;
}

/** Owner-opened (unowned) surfaces live in the Apps host, never as separate loose tabs in the tab strip. */
export function isOwnerOpenedSurfaceTab(
  tab: Pick<Tab, "backing" | "parent_tab_id"> | null | undefined,
): boolean {
  return Boolean(tab && isSurfaceTab(tab) && !surfaceOwnerId(tab));
}

export function shouldShowTabInSidebarStrip(
  tab: Pick<Tab, "backing" | "parent_tab_id"> | null | undefined,
): boolean {
  return !isOwnerOpenedSurfaceTab(tab);
}

export type SurfaceHostOpenAction =
  | { kind: "focus-app"; appId: string; workspaceId: string; peerId: string | null }
  | { kind: "launch"; workspaceId: string };

export function decideSurfaceHostOpenAction(input: {
  decision: SurfaceOwnerClickDecision;
  workspaceId: string;
  peerId?: string | null;
}): SurfaceHostOpenAction {
  const peerId = normalizeAppPeerId(input.peerId);
  if (input.decision.action === "focus") {
    return {
      kind: "focus-app",
      appId: surfaceAppIdForTab(input.decision.tabId),
      workspaceId: input.decision.workspaceId || input.workspaceId,
      peerId,
    };
  }
  return {
    kind: "launch",
    workspaceId: input.workspaceId,
  };
}

export function resolveHostedSurfaceOpenPlacement(input: {
  currentMode: WorkspaceAppWindowMode | undefined;
  isDockHidden: boolean;
  rememberedMode: RememberedAppPlacement | null;
}): OpenLinkFocusAction {
  return resolveOpenLinkAction(input);
}
