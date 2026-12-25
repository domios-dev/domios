import {
  ASK_PRESSED_MIN_CONTRAST,
  ASK_PRESSED_TINT_ALPHA,
  askPressedForegroundToken,
} from "../../lib/themeCss";
import type { ActiveAppInstance } from "../../lib/workspaceApps";
import type { RememberedAppPlacement } from "../../lib/workspaceAppsDeepLink";
import type { WorkspaceAppWindowMode } from "./workspaceAppWindowModel";
import { t } from "../../i18n";

export {
  ASK_PRESSED_MIN_CONTRAST,
  ASK_PRESSED_TINT_ALPHA,
  askPressedForegroundToken,
};

export type HeaderAgentPart =
  | { kind: "agent"; label: string }
  | { kind: "none" };

export function resolveHeaderAgentPart(input: {
  controllerLabel: string | null | undefined;
}): HeaderAgentPart {
  const label = input.controllerLabel?.trim() ?? "";
  return label ? { kind: "agent", label } : { kind: "none" };
}

export interface AskButtonChrome {
  compact: boolean;
  showLabel: boolean;
  label: string;
}

export function resolveAskButtonChrome(mode: WorkspaceAppWindowMode): AskButtonChrome {
  const compact = mode === "docked" || mode === "floating";
  return {
    compact,
    showLabel: !compact,
    label: t("Ask"),
  };
}

export type MoreMenuWindowAction =
  | { id: "float"; label: "Float" }
  | { id: "move-to"; label: "Move to" }
  | { id: "open-as-tab"; label: "Open as tab" }
  | { id: "pop-out"; label: "Pop out" }
  | { id: "close"; label: "Close panel" | "Close"; title: "Close panel" }
  | { id: "dock-right-in-domios"; label: "Dock right in Domios" };

export type MoreMenuAppAction =
  | {
      id: "agent";
      label: "Connect to an agent" | "Change agent";
      submenuLabel: "Connected agent";
      canDisconnect: boolean;
    }
  | { id: "reload"; label: "Reload app" }
  | { id: "copy-link"; label: "Copy link" }
  | { id: "save"; label: "Save to workspace" }
  | {
      id: "developer";
      label: "Developer";
      items: [{ id: "open-handles"; label: "Open handles"; count: number }];
    }
  | { id: "stop"; label: "Stop app"; danger: true };

export interface WorkspaceAppMoreMenuModel {
  windowGroup: MoreMenuWindowAction[];
  appGroup: MoreMenuAppAction[];
}

export interface BuildWorkspaceAppMoreMenuInput {
  mode: WorkspaceAppWindowMode;
  showPopOut: boolean;
  isBound: boolean;
  isSaved: boolean;
  canDisconnect: boolean;
  openHandlesCount: number;
  isSurface?: boolean;
}

export function buildWorkspaceAppMoreMenuModel(
  input: BuildWorkspaceAppMoreMenuInput,
): WorkspaceAppMoreMenuModel {
  const windowGroup: MoreMenuWindowAction[] = [];

  if (input.mode === "full") {
    if (input.showPopOut) {
      windowGroup.push({ id: "float", label: t("Float") });
    }
  } else if (input.mode === "docked") {
    windowGroup.push({ id: "move-to", label: t("Move to") });
    windowGroup.push({ id: "float", label: t("Float") });
    windowGroup.push({ id: "open-as-tab", label: t("Open as tab") });
    if (input.showPopOut) {
      windowGroup.push({ id: "pop-out", label: t("Pop out") });
    }
    windowGroup.push({ id: "close", label: t("Close panel"), title: t("Close panel") });
  } else if (input.mode === "floating") {
    if (input.showPopOut) {
      windowGroup.push({ id: "pop-out", label: t("Pop out") });
    }
    windowGroup.push({ id: "close", label: t("Close"), title: t("Close panel") });
  } else if (input.mode === "detached") {
    windowGroup.push({ id: "dock-right-in-domios", label: t("Dock right in Domios") });
  }

  if (input.isSurface) {
    const appGroup: MoreMenuAppAction[] = [
      { id: "copy-link", label: t("Copy link") },
      { id: "stop", label: t("Stop app"), danger: true },
    ];
    return { windowGroup, appGroup };
  }

  const appGroup: MoreMenuAppAction[] = [
    {
      id: "agent",
      label: input.isBound ? t("Change agent") : t("Connect to an agent"),
      submenuLabel: "Connected agent",
      canDisconnect: input.isBound && input.canDisconnect,
    },
    { id: "reload", label: t("Reload app") },
    { id: "copy-link", label: t("Copy link") },
  ];

  if (!input.isSaved) {
    appGroup.push({ id: "save", label: t("Save to workspace") });
  }

  appGroup.push({
    id: "developer",
    label: t("Developer"),
    items: [{ id: "open-handles", label: t("Open handles"), count: Math.max(0, input.openHandlesCount) }],
  });

  appGroup.push({ id: "stop", label: t("Stop app"), danger: true });

  return { windowGroup, appGroup };
}

export interface FrameHealthIndicator {
  kind: "stale" | "backend";
  testId: string;
  popoverTestId: string;
  triggerLabel: string;
  dialogLabel: string;
  message: string;
  detail: string;
}

export function resolveFrameHealthIndicator(input: {
  appTitle: string;
  failedReload: { detail: string } | null;
  backendRuntime?: ActiveAppInstance["backend_runtime"];
}): FrameHealthIndicator | null {
  if (input.failedReload) {
    return {
      kind: "stale",
      testId: "workspace-app-stale-status",
      popoverTestId: "workspace-app-stale-popover",
      triggerLabel: "Not updated",
      dialogLabel: "Reload failed",
      message: t("Couldn’t load the latest version of {appTitle}.", { appTitle: input.appTitle }),
      detail: input.failedReload.detail,
    };
  }
  const backend = input.backendRuntime;
  if (backend && (backend.status === "failed" || backend.status === "exited")) {
    const detail =
      backend.error?.trim() ||
      (backend.status === "exited" && typeof backend.exit_code === "number"
        ? `Backend exited (code ${backend.exit_code})`
        : backend.status === "exited"
          ? "Backend exited"
          : "Backend failed");
    return {
      kind: "backend",
      testId: "workspace-app-backend-status",
      popoverTestId: "workspace-app-backend-popover",
      triggerLabel: backend.status === "exited" ? "Backend stopped" : "Backend failed",
      dialogLabel: "App backend issue",
      message:
        backend.status === "exited"
          ? t("The backend for {appTitle} stopped.", { appTitle: input.appTitle })
          : t("The backend for {appTitle} failed to start.", { appTitle: input.appTitle }),
      detail,
    };
  }
  return null;
}

export type OpenLinkFocusAction =
  | { kind: "focus-detached" }
  | { kind: "focus-docked"; unhide: boolean }
  | { kind: "focus-floating" }
  | { kind: "dock-right" }
  | { kind: "open-floating" }
  | { kind: "open-full" };

export function resolveOpenLinkAction(input: {
  currentMode: WorkspaceAppWindowMode | undefined;
  isDockHidden: boolean;
  rememberedMode: RememberedAppPlacement | null;
}): OpenLinkFocusAction {
  if (input.currentMode === "detached") return { kind: "focus-detached" };
  if (input.currentMode === "docked") return { kind: "focus-docked", unhide: input.isDockHidden };
  if (input.currentMode === "floating") return { kind: "focus-floating" };
  if (input.currentMode === "full") return { kind: "open-full" };
  if (input.rememberedMode === "docked") return { kind: "dock-right" };
  if (input.rememberedMode === "floating") return { kind: "open-floating" };
  return { kind: "open-full" };
}
