import { remoteMachineName } from "../../lib/remoteChatState";
import { tabActivity } from "../../lib/tabActivity";
import { lockedView, type LockedView } from "../billing/freeLimitModel";
import { isReadOnlyTab } from "../../lib/tabInputPolicy";
import { isProviderSelectable } from "../../lib/providerAvailability";
import { isGeneralAgent } from "../../lib/roleKind";
import { pluginTabMenuEntries, type PluginTabMenuEntry, type PluginTabMenuState } from "../../lib/pluginTabMenu";
import { canMakeOrchestrator } from "../../lib/orchestratorOnboard";
import { isPlanner } from "../../lib/roleKind";
import type { ProviderDescriptor, Tab, TabStatus } from "../../lib/types";
import type { useTabAccounts } from "../../hooks/useAccountSelectors";
import { accountChoiceDescription, accountChoiceName, accountChoices, accountIdentity } from "../shared/accountChoices";
import type { ProviderAccountRow } from "../../hooks/providerAccountsTypes";
import type { TabTabActivity } from "../Canvas/tabTabActivity";
import { orchestratorRecoveryMenuView, type OrchestratorRecoveryMenuView } from "../Sidebar/orchestratorRecoveryMenu";
import { tabModelEntryLabel, tabModelMenuView, type TabModelMenuView } from "../Sidebar/tabModelMenu";
import { tabProviderEntryLabel, tabProviderMenuView } from "../Sidebar/tabProviderMenu";
import {
  permissionAutoConfirmMenuState,
  TAB_SESSION_LABELS,
  tabSessionActionView,
  type TabSessionActionView,
} from "./tabSessionActions";
import { TELEGRAM_THREAD_LABELS, telegramThreadHint, type TelegramThreadMenuState } from "./telegramThreadActions";
import type { DockMoveDirection, SurfaceWindowMode } from "../Apps/surfaceWindowModel";
import { GENERAL_BRING_IN_SESSIONS_LABEL } from "./generalExistingSessionsModel";

export type TabMenuSurface = "sidebar" | "header";

interface SurfaceCapabilities {
  /** The row above a sidebar menu already names the tab; the header menu has nothing else that does. */
  identity: boolean;
  reconnectShortcut: string | null;
}

// Both surfaces list the same items; only context the surface itself supplies differs.
const SURFACES: Record<TabMenuSurface, SurfaceCapabilities> = {
  sidebar: { identity: false, reconnectShortcut: null },
  // Ctrl+R reconnects only the tab whose header is visible.
  header: { identity: true, reconnectShortcut: "Ctrl+R" },
};

export const TAB_MENU_LABELS = {
  menu: "Tab actions",
  rename: "Rename",
  floatTab: "Float tab",
  dockRight: "Dock right",
  returnToFull: "Return to full tab",
  moveUpInDock: "Move up in dock",
  moveDownInDock: "Move down in dock",
  splitRight: "Split right",
  splitDown: "Split down",
  makeOrchestrator: "Make Orchestrator",
  makePlanner: "Make Planner",
  replaceOrchestrator: "Replace Orchestrator",
  replaceOrchestratorHint: "Starts a new Team owner without resuming this session.",
  providerHint: "Continues through a handoff on the target harness. Full history is not transferred.",
  plugins: "Plugins",
  liveTranscript: "Live Transcript",
  bringInSessions: GENERAL_BRING_IN_SESSIONS_LABEL,
  closeSession: "Close session",
  closeTab: "Close Tab",
} as const;

/** Close on a remote tab names the machine it closes on; a local close keeps its plain label. */
function closeLabel(tab: Tab): string {
  const base = tab.agent_type != null ? TAB_MENU_LABELS.closeSession : TAB_MENU_LABELS.closeTab;
  return tab.remote_peer_id ? `${base} on ${remoteMachineName(tab.remote_peer_id, tab.remote_peer_name)}` : base;
}

function modelHint(providerName: string): string {
  return `Switches in session — ${providerName} keeps this session and its history.`;
}

export type TabMenuAction =
  | { type: "switchAccount"; accountId: string }
  | { type: "rename" }
  | { type: "floatTab" }
  | { type: "dockRight" }
  | { type: "returnToFull" }
  | { type: "moveDocked"; direction: DockMoveDirection }
  | { type: "split"; edge: "right" | "bottom" }
  | { type: "openDocuments" }
  | { type: "openChanges" }
  | { type: "makeOrchestrator" }
  | { type: "makePlanner"; planId: string }
  | { type: "switchModel"; view: TabModelMenuView; modelId: string }
  | { type: "switchProvider"; providerId: string }
  | { type: "replaceOrchestrator"; view: OrchestratorRecoveryMenuView; providerId: string }
  | { type: "reconnect" }
  | { type: "restart" }
  | { type: "stop" }
  | { type: "fork" }
  | { type: "copySessionId"; sessionId: string }
  | { type: "setAutoConfirm"; enabled: boolean }
  | { type: "runPlugin"; entry: PluginTabMenuEntry }
  | { type: "openLiveTranscript" }
  | { type: "bringInSessions" }
  | { type: "openTelegram" }
  | { type: "closeTelegram" }
  | { type: "close" };

export type TabMenuGlyph =
  | "rename"
  | "floatTab"
  | "dockRight"
  | "returnToFull"
  | "moveUp"
  | "moveDown"
  | "splitRight"
  | "splitDown"
  | "documents"
  | "changes"
  | "fork"
  | "role"
  | "model"
  | "provider"
  | "reconnect"
  | "restart"
  | "stop"
  | "autoConfirm"
  | "plugins"
  | "liveTranscript"
  | "bringInSessions"
  | "telegram"
  | "telegramClose"
  | "close";

type AccountMenuIcon = { kind: "account"; account: ProviderAccountRow; other: boolean };
export type TabMenuIcon = TabMenuGlyph | AccountMenuIcon | { svg: string | null; color: string | null } | null;

interface TabMenuEntryBase {
  id: string;
  testId?: string;
}

export interface TabMenuHeaderEntry extends TabMenuEntryBase {
  kind: "header";
  title: string | null;
  sessionId: string | null;
  copyAction: TabMenuAction | null;
}

export interface TabMenuItemEntry extends TabMenuEntryBase {
  kind: "item";
  label: string;
  icon: TabMenuIcon;
  action: TabMenuAction | null;
  selected?: boolean;
  disabled?: boolean;
  unavailable?: boolean;
  hint?: string;
  title?: string;
  danger?: boolean;
  shortcut?: string;
}

export interface TabMenuCheckEntry extends TabMenuEntryBase {
  kind: "check";
  label: string;
  icon: TabMenuIcon;
  checked: boolean;
  disabled?: boolean;
  title?: string;
  description?: string;
  keepOpen?: boolean;
  action: TabMenuAction;
}

export interface TabMenuSeparatorEntry extends TabMenuEntryBase {
  kind: "separator";
}

export type TabMenuLeafEntry = TabMenuItemEntry | TabMenuCheckEntry | TabMenuSeparatorEntry;

export interface TabMenuSubmenuEntry extends TabMenuEntryBase {
  kind: "submenu";
  label: string;
  icon: TabMenuIcon;
  description?: string;
  rowDescription?: string;
  showDescription?: boolean;
  disabled?: boolean;
  title?: string;
  entries: TabMenuLeafEntry[];
}

export type TabMenuEntry = TabMenuHeaderEntry | TabMenuLeafEntry | TabMenuSubmenuEntry;

export function tabAccountSubmenu(view: Pick<ReturnType<typeof useTabAccounts>, "snapshot" | "currentAccountId" | "switching" | "blockedReason" | "canVerify" | "turnActive">,
  providerName: string): TabMenuSubmenuEntry | null {
  const { snapshot, currentAccountId, switching, blockedReason, canVerify, turnActive } = view;
  const accounts = snapshot ? accountChoices(snapshot) : [];
  if (!snapshot || accounts.length < 2) return null;
  const canContinue = snapshot.continuation === "proven";
  const ownerTrial = snapshot.continuation === "unverified" && canVerify === true;
  const currentAccount = snapshot.accounts.find(account => account.id === currentAccountId);
  const currentIdentity = currentAccount ? accountIdentity(currentAccount, providerName) : undefined;
  const icon = (account: ProviderAccountRow): AccountMenuIcon => ({ kind: "account", account, other: account.id !== accounts[0].id });
  return { kind: "submenu", id: "account", label: "Account", icon: currentAccount ? icon(currentAccount) : null,
    rowDescription: currentIdentity, title: currentIdentity ? `Account: ${currentIdentity}` : undefined,
    description: ownerTrial ? "Choosing an account tries this conversation there. Its history stays the same." : undefined,
    showDescription: ownerTrial,
    entries: accounts.map((account): TabMenuItemEntry => {
    const current = account.id === currentAccountId;
    const description = accountChoiceDescription(account);
    const row = { kind: "item" as const, id: `account-${account.id}`, label: accountChoiceName(account, providerName),
      icon: icon(account), selected: current };
    if (snapshot.continuation === "unverified") {
      const canTry = ownerTrial && turnActive === false && !current && account.status === "ready" && !switching;
      const reason = switching ? "Switching account" : !ownerTrial ? blockedReason ?? "Account switching is unavailable."
        : current || turnActive !== false ? "Wait for this turn to finish"
          : account.status === "signedOut" ? "Sign in first"
            : description ?? "This account isn't ready.";
      return { ...row, disabled: switching, unavailable: !canTry, hint: current ? `Current · ${reason}` : canTry ? description : reason,
        action: canTry ? { type: "switchAccount", accountId: account.id } : null };
    }
    const blocked = !canContinue || Boolean(blockedReason) || account.status === "signedOut";
    return { ...row, disabled: switching || current, unavailable: !current && blocked,
      hint: current ? "Current" : blocked ? blockedReason ?? (account.status === "signedOut" ? "Sign in to this account first." : "Account switching is unavailable.") : description,
      action: current || switching || blocked ? null : { type: "switchAccount", accountId: account.id },
    };
  }) };
}

export interface TabMenuContext {
  lock?: LockedView;
  status: TabStatus | null;
  descriptor: ProviderDescriptor | null | undefined;
  descriptors: ProviderDescriptor[];
  activity: TabTabActivity | null;
  orchestrators: Tab[] | undefined;
}

export interface TabMenuWindowState {
  mode: SurfaceWindowMode;
  dockedIndex?: number;
  dockedCount?: number;
  /** Absent hides "Split right / Split down"; a string disables them and shows why. */
  splitBlock?: string | null;
}

export interface TabMenuNarrowPanels {
  documentsLabel?: string;
  changesLabel?: string;
}

export interface TabMenuInput extends TabMenuContext {
  tab: Tab;
  surface: TabMenuSurface;
  canRename: boolean;
  canClose: boolean;
  canOpenLiveTranscript?: boolean;
  canBringInSessions?: boolean;
  pluginTabMenu: PluginTabMenuState;
  telegramThread: TelegramThreadMenuState | null;
  busy?: { reconnecting: boolean; restarting: boolean };
  window?: TabMenuWindowState;
  narrowPanels?: TabMenuNarrowPanels;
}

function modelSubmenu({ tab, descriptor, status }: TabMenuInput): TabMenuSubmenuEntry | null {
  const view = tabModelMenuView(tab, descriptor, status);
  if (!view) return null;
  return {
    kind: "submenu",
    id: "model",
    testId: "tab-menu-model",
    label: tabModelEntryLabel(view),
    icon: "model",
    disabled: Boolean(view.blockedReason),
    title: view.blockedReason ?? undefined,
    description: modelHint(descriptor?.display_name || "Agent"),
    entries: view.models.map((model): TabMenuItemEntry => ({
      kind: "item",
      id: `model-${model.id}`,
      testId: `tab-menu-model-${model.id}`,
      label: model.display_name,
      icon: null,
      selected: model.id === view.currentModel?.id,
      action: { type: "switchModel", view, modelId: model.id },
    })),
  };
}

/** Opens the switch dialog directly; its chooser owns the target, so the menu only seeds an installed alternative with a model catalog. */
function providerItem({ tab, descriptors, status }: TabMenuInput): TabMenuItemEntry | null {
  const view = tabProviderMenuView(tab, descriptors, status);
  if (!view) return null;
  const others = view.providers.filter((provider) => provider.id !== view.currentProviderId);
  const target = others.find((provider) => isProviderSelectable(provider) && provider.available_models.length > 0)
    ?? others.find(isProviderSelectable) ?? others[0];
  return {
    kind: "item",
    id: "provider",
    testId: "tab-menu-provider",
    label: tabProviderEntryLabel(view),
    icon: "provider",
    title: TAB_MENU_LABELS.providerHint,
    action: { type: "switchProvider", providerId: target.id },
  };
}

function recoverySubmenu({ tab, descriptors, orchestrators }: TabMenuInput): TabMenuSubmenuEntry | null {
  const view = orchestratorRecoveryMenuView(tab, descriptors, orchestrators);
  if (!view) return null;
  return {
    kind: "submenu",
    id: "replace-orchestrator",
    testId: "tab-menu-replace-orchestrator",
    label: TAB_MENU_LABELS.replaceOrchestrator,
    icon: "role",
    description: TAB_MENU_LABELS.replaceOrchestratorHint,
    entries: view.providers.map((candidate): TabMenuItemEntry => ({
      kind: "item",
      id: `replace-orchestrator-${candidate.id}`,
      testId: `tab-menu-replace-orchestrator-${candidate.id}`,
      label: candidate.display_name,
      icon: "provider",
      action: { type: "replaceOrchestrator", view, providerId: candidate.id },
    })),
  };
}

function sessionItems(input: TabMenuInput, session: TabSessionActionView): TabMenuItemEntry[] {
  const reconnecting = input.busy?.reconnecting === true;
  const restarting = input.busy?.restarting === true;
  const busy = reconnecting || restarting;
  const shortcut = SURFACES[input.surface].reconnectShortcut;
  const items: TabMenuItemEntry[] = [];
  if (session.canReconnect) {
    items.push({
      kind: "item",
      id: "reconnect",
      testId: "chat-reconnect",
      label: reconnecting ? TAB_SESSION_LABELS.reconnecting : TAB_SESSION_LABELS.reconnect,
      icon: "reconnect",
      disabled: busy,
      ...(shortcut ? { shortcut } : {}),
      action: { type: "reconnect" },
    });
  }
  if (session.canRestart) {
    items.push({
      kind: "item",
      id: "restart",
      testId: "tab-menu-restart-session",
      label: restarting ? TAB_SESSION_LABELS.restarting : TAB_SESSION_LABELS.restart,
      icon: "restart",
      disabled: busy,
      action: { type: "restart" },
    });
  }
  if (tabActivity(input.tab, input.status).canStop) {
    items.push({
      kind: "item",
      id: "stop",
      testId: "tab-menu-stop-agent",
      label: TAB_SESSION_LABELS.stop,
      icon: "stop",
      disabled: busy,
      action: { type: "stop" },
    });
  }
  return items;
}

function autoConfirmEntries(input: TabMenuInput): TabMenuLeafEntry[] {
  const enabled = permissionAutoConfirmMenuState(input.tab, input.descriptor);
  if (enabled === null) return [];
  return [
    { kind: "separator", id: "auto-confirm-separator" },
    {
      kind: "check",
      id: "auto-confirm",
      testId: "tab-permission-auto-confirm",
      label: TAB_SESSION_LABELS.autoConfirm,
      description: TAB_SESSION_LABELS.autoConfirmHint,
      icon: "autoConfirm",
      checked: enabled,
      keepOpen: true,
      action: { type: "setAutoConfirm", enabled: !enabled },
    },
  ];
}

function telegramEntries(state: TelegramThreadMenuState | null): TabMenuItemEntry[] {
  const hint = state ? telegramThreadHint(state) : null;
  const open: TabMenuItemEntry = {
    kind: "item",
    id: "telegram-open",
    testId: "tab-menu-telegram-connect",
    label: TELEGRAM_THREAD_LABELS.open,
    icon: "telegram",
    unavailable: state !== null && !state.bridgeActive,
    ...(hint ? { hint } : {}),
    action: { type: "openTelegram" },
  };
  if (!state?.bound) return [open];
  return [open, {
    kind: "item",
    id: "telegram-close",
    testId: "tab-menu-telegram-disconnect",
    label: TELEGRAM_THREAD_LABELS.close,
    icon: "telegramClose",
    action: { type: "closeTelegram" },
  }];
}

function pluginsSubmenu({ tab, pluginTabMenu, telegramThread }: TabMenuInput): TabMenuSubmenuEntry | null {
  if (tab.remote_peer_id) {
    const reason = "Telegram controls are only available on the owning machine.";
    const unavailable = (id: string, testId: string, label: string, icon: TabMenuGlyph): TabMenuItemEntry => ({
      kind: "item", id, testId, label, icon, unavailable: true, hint: reason, action: null,
    });
    const entries = [unavailable("telegram-open", "tab-menu-telegram-connect", TELEGRAM_THREAD_LABELS.open, "telegram")];
    if (tab.connected_services?.includes("telegram")) {
      entries.push(unavailable("telegram-close", "tab-menu-telegram-disconnect", TELEGRAM_THREAD_LABELS.close, "telegramClose"));
    }
    return { kind: "submenu", id: "plugins", testId: "tab-menu-plugins", label: TAB_MENU_LABELS.plugins, icon: "plugins", entries };
  }
  const entries: TabMenuLeafEntry[] = [
    ...pluginTabMenuEntries(pluginTabMenu, tab.id).map((entry): TabMenuCheckEntry => ({
      kind: "check",
      id: `plugin-${entry.pluginId}-${entry.itemId}`,
      testId: `tab-menu-plugin-${entry.pluginId}-${entry.itemId}`,
      label: entry.label,
      icon: { svg: entry.iconSvg ?? null, color: entry.iconColor ?? null },
      checked: entry.checked,
      action: { type: "runPlugin", entry },
    })),
    ...telegramEntries(telegramThread),
  ];
  if (entries.length === 0) return null;
  return {
    kind: "submenu",
    id: "plugins",
    testId: "tab-menu-plugins",
    label: TAB_MENU_LABELS.plugins,
    icon: "plugins",
    entries,
  };
}

export function unavailableTabMenu(
  entries: readonly TabMenuEntry[],
  reason: string,
  options: { allowClose?: boolean; allowIds?: readonly string[] } = {},
): TabMenuEntry[] {
  const allowClose = options.allowClose ?? true;
  const allowed = options.allowIds ? new Set(options.allowIds) : null;
  return entries.map(entry => {
    if (entry.kind === "header" || entry.kind === "separator" || (allowClose && entry.id === "close") || allowed?.has(entry.id)) return entry;
    return {
      kind: "item", id: entry.id, testId: entry.testId, label: entry.label, icon: entry.icon,
      unavailable: true, hint: reason, danger: entry.kind === "item" ? entry.danger : undefined, action: null,
    };
  });
}

function splitItems(block: string | null | undefined): TabMenuItemEntry[] {
  if (block === undefined) return [];
  return (["right", "bottom"] as const).map((edge) => ({
    kind: "item",
    id: `split-${edge}`,
    testId: `tab-menu-split-${edge}`,
    label: edge === "right" ? TAB_MENU_LABELS.splitRight : TAB_MENU_LABELS.splitDown,
    icon: edge === "right" ? "splitRight" : "splitDown",
    disabled: block !== null,
    hint: block ?? undefined,
    title: block ?? undefined,
    action: block === null ? { type: "split", edge } : null,
  }));
}

function windowItems(window?: TabMenuWindowState): TabMenuItemEntry[] {
  if (!window) return [];
  return [...placementItems(window), ...splitItems(window.splitBlock)];
}

function placementItems(window: TabMenuWindowState): TabMenuItemEntry[] {
  const { mode, dockedIndex, dockedCount = 0 } = window;
  if (mode === "floating") {
    return [
      {
        kind: "item",
        id: "dock-right",
        testId: "tab-menu-dock-right",
        label: TAB_MENU_LABELS.dockRight,
        icon: "dockRight",
        action: { type: "dockRight" },
      },
      {
        kind: "item",
        id: "return-to-full",
        testId: "tab-menu-return-full",
        label: TAB_MENU_LABELS.returnToFull,
        icon: "returnToFull",
        action: { type: "returnToFull" },
      },
    ];
  }
  if (mode === "docked") {
    const items: TabMenuItemEntry[] = [
      {
        kind: "item",
        id: "float-tab",
        testId: "tab-menu-float",
        label: TAB_MENU_LABELS.floatTab,
        icon: "floatTab",
        action: { type: "floatTab" },
      },
      {
        kind: "item",
        id: "return-to-full",
        testId: "tab-menu-return-full",
        label: TAB_MENU_LABELS.returnToFull,
        icon: "returnToFull",
        action: { type: "returnToFull" },
      },
    ];
    if (dockedCount > 1) {
      const canMoveUp = typeof dockedIndex === "number" && dockedIndex > 0;
      const canMoveDown = typeof dockedIndex === "number" && dockedIndex < dockedCount - 1;
      items.push(
        {
          kind: "item",
          id: "move-dock-up",
          testId: "tab-menu-move-dock-up",
          label: TAB_MENU_LABELS.moveUpInDock,
          icon: "moveUp",
          disabled: !canMoveUp,
          action: canMoveUp ? { type: "moveDocked", direction: "up" } : null,
        },
        {
          kind: "item",
          id: "move-dock-down",
          testId: "tab-menu-move-dock-down",
          label: TAB_MENU_LABELS.moveDownInDock,
          icon: "moveDown",
          disabled: !canMoveDown,
          action: canMoveDown ? { type: "moveDocked", direction: "down" } : null,
        },
      );
    }
    return items;
  }
  return [
    {
      kind: "item",
      id: "float-tab",
      testId: "tab-menu-float",
      label: TAB_MENU_LABELS.floatTab,
      icon: "floatTab",
      action: { type: "floatTab" },
    },
    {
      kind: "item",
      id: "dock-right",
      testId: "tab-menu-dock-right",
      label: TAB_MENU_LABELS.dockRight,
      icon: "dockRight",
      action: { type: "dockRight" },
    },
  ];
}

function narrowPanelItems(narrowPanels?: TabMenuNarrowPanels): TabMenuItemEntry[] {
  if (!narrowPanels) return [];
  const items: TabMenuItemEntry[] = [];
  if (narrowPanels.documentsLabel) {
    items.push({
      kind: "item",
      id: "narrow-documents",
      testId: "tab-menu-documents",
      label: narrowPanels.documentsLabel,
      icon: "documents",
      action: { type: "openDocuments" },
    });
  }
  if (narrowPanels.changesLabel) {
    items.push({
      kind: "item",
      id: "narrow-changes",
      testId: "tab-menu-changes",
      label: narrowPanels.changesLabel,
      icon: "changes",
      action: { type: "openChanges" },
    });
  }
  return items;
}

export function buildTabMenu(input: TabMenuInput): TabMenuEntry[] {
  const { tab, activity } = input;
  const winEntries = windowItems(input.window);
  if (isReadOnlyTab(tab)) {
    const readOnlyEntries: TabMenuEntry[] = [...winEntries];
    if (input.canClose) {
      readOnlyEntries.push({
        kind: "item", id: "close", label: TAB_MENU_LABELS.closeTab, icon: "close",
        danger: true, action: { type: "close" },
      });
    }
    return readOnlyEntries;
  }
  const session = tabSessionActionView(tab);
  const entries: TabMenuEntry[] = [];
  if (session.canReconnect) {
    entries.push({
      kind: "header",
      id: "session",
      title: SURFACES[input.surface].identity ? tab.title : null,
      testId: "tab-menu-copy-session-id",
      sessionId: session.sessionId,
      copyAction: session.sessionId ? { type: "copySessionId", sessionId: session.sessionId } : null,
    });
  }
  entries.push(...narrowPanelItems(input.narrowPanels));
  entries.push(...winEntries);
  if (input.canRename && !tab.protected) {
    entries.push({ kind: "item", id: "rename", testId: "tab-menu-rename", label: TAB_MENU_LABELS.rename, icon: "rename", action: { type: "rename" } });
  }
  if (canMakeOrchestrator(tab)) {
    entries.push({
      kind: "item",
      id: "make-orchestrator",
      testId: "tab-menu-make-orchestrator",
      label: TAB_MENU_LABELS.makeOrchestrator,
      icon: "role",
      action: { type: "makeOrchestrator" },
    });
  }
  if (activity?.kind === "worker" && !isPlanner(tab)) {
    entries.push({
      kind: "item",
      id: "make-planner",
      testId: "tab-menu-make-planner",
      label: TAB_MENU_LABELS.makePlanner,
      icon: "role",
      action: { type: "makePlanner", planId: activity.planId },
    });
  }
  const agentSubmenus = [...(isGeneralAgent(tab) ? [modelSubmenu(input)] : []), providerItem(input)];
  for (const submenu of [...agentSubmenus, recoverySubmenu(input)]) {
    if (submenu) entries.push(submenu);
  }
  entries.push(...sessionItems(input, session), ...autoConfirmEntries(input));
  if (session.sessionId && (input.descriptor?.supports_session_fork === true || tab.agent_runtime_state?.sessionCapabilities?.fork === true) && !tab.remote_peer_id) {
    entries.push({kind:"item",id:"fork",label:"Fork session",icon:"fork",action:{type:"fork"}});
  }
  const plugins = pluginsSubmenu(input);
  if (plugins) entries.push(plugins);
  if (input.canBringInSessions && isGeneralAgent(tab) && !tab.remote_peer_id && !tab.ownership && !tab.neighbor_authority && !tab.locked) {
    entries.push({ kind: "item", id: "bring-in-sessions", testId: "tab-menu-bring-in-sessions", label: TAB_MENU_LABELS.bringInSessions, icon: "bringInSessions", action: { type: "bringInSessions" } });
  }
  if (input.canOpenLiveTranscript && !tab.remote_peer_id && !tab.ownership && !tab.neighbor_authority && !tab.locked) {
    entries.push({ kind: "item", id: "live-transcript", testId: "tab-menu-live-transcript", label: TAB_MENU_LABELS.liveTranscript, icon: "liveTranscript", action: { type: "openLiveTranscript" } });
  }
  if (input.canClose && !tab.protected) {
    entries.push({
      kind: "item",
      id: "close",
      testId: "tab-menu-close",
      label: closeLabel(tab),
      icon: "close",
      danger: true,
      action: { type: "close" },
    });
  }
  const lock = input.lock ?? lockedView("agent.tabs", tab);
  if (!lock.locked) return entries;
  return entries.map((entry): TabMenuEntry => {
    if (entry.kind === "header" || entry.kind === "separator" || entry.id === "close") return entry;
    if (entry.kind === "submenu") {
      return { ...entry, disabled: true, title: lock.label, entries: entry.entries.map(child =>
        child.kind === "separator" ? child : { ...child, disabled: true, title: lock.label }) };
    }
    return { ...entry, disabled: true, title: lock.label };
  });
}
