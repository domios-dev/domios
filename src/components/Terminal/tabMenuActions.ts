import { makeOrchestrator, makePlanner } from "../../lib/orchestratorOnboard";
import { guardFreeLimit, openOnRefusal } from "../billing/freeLimitGate";
import {invoke} from "../../lib/bridge";
import { compactRuntime } from "../../lib/runtimeDeclaredControls";
import { runPluginTabMenuItem } from "../../lib/pluginTabMenu";
import { replaceOrchestrator } from "../Sidebar/orchestratorRecoveryMenu";
import { switchTabModel } from "../Sidebar/tabModelMenu";
import type { DockMoveDirection } from "../Apps/surfaceWindowModel";
import type { TabMenuAction } from "./tabMenuModel";
import {
  copyTabSessionId,
  reconnectTabSession,
  restartTabSession,
  setTabPermissionAutoConfirm,
  sleepTabSession,
  stopTabSession,
} from "./tabSessionActions";
import { closeTelegramThread, openTelegramThread } from "./telegramThreadActions";

export interface TabMenuSurfaceHandlers {
  sessionBindingNonce?: string | null;
  switchProvider?: (providerId: string) => void;
  rename?: () => void;
  close?: () => void;
  floatTab?: () => void;
  dockRight?: () => void;
  returnToFull?: () => void;
  moveDocked?: (direction: DockMoveDirection) => void;
  split?: (edge: "right" | "bottom") => void;
  openDocuments?: () => void;
  openChanges?: () => void;
}

export async function performTabMenuAction(
  tabId: string,
  action: TabMenuAction,
  handlers: TabMenuSurfaceHandlers = {},
): Promise<void> {
  switch (action.type) {
    case "rename":
      return handlers.rename?.();
    case "floatTab":
      return handlers.floatTab?.();
    case "dockRight":
      return handlers.dockRight?.();
    case "returnToFull":
      return handlers.returnToFull?.();
    case "moveDocked":
      return handlers.moveDocked?.(action.direction);
    case "split":
      return handlers.split?.(action.edge);
    case "openDocuments":
      return handlers.openDocuments?.();
    case "openChanges":
      return handlers.openChanges?.();
    case "close":
      return handlers.close?.();
    case "makeOrchestrator":
      await openOnRefusal("teams", () => makeOrchestrator(tabId, handlers.sessionBindingNonce ?? undefined));
      return;
    case "makePlanner":
      await openOnRefusal("teams", () => makePlanner(tabId, action.planId, handlers.sessionBindingNonce ?? undefined));
      return;
    case "switchModel":
      return switchTabModel(action.view, action.modelId);
    case "switchProvider":
      if (!handlers.switchProvider) throw new Error("Harness switching requires the handoff confirmation dialog.");
      return handlers.switchProvider(action.providerId);
    case "replaceOrchestrator":
      return replaceOrchestrator(action.view, action.providerId);
    case "reconnect":
      return reconnectTabSession(tabId);
    case "restart":
      return restartTabSession(tabId);
    case "sleep":
      return sleepTabSession(tabId);
    case "stop":
      return stopTabSession(tabId);
    case "compact":
      await compactRuntime(tabId, action.target);
      return;
    case "fork":
      await guardFreeLimit(["agent.tabs"], () => invoke("fork_agent_tab",{tabId}));
      return;
    case "copySessionId":
      return copyTabSessionId(action.sessionId);
    case "setAutoConfirm":
      return setTabPermissionAutoConfirm(tabId, action.enabled);
    case "runPlugin":
      return runPluginTabMenuItem(action.entry, tabId);
    case "openTelegram":
      await openTelegramThread(tabId);
      return;
    case "closeTelegram":
      return closeTelegramThread(tabId);
  }
}
