import { remoteMachineName } from "../../lib/remoteChatState";
import { compactTarget, type CompactTarget } from "../../lib/runtimeDeclaredControls";
import { tabActivity } from "../../lib/tabActivity";
import { lockedView, type LockedView } from "../billing/freeLimitModel";
import { isReadOnlyTab } from "../../lib/tabInputPolicy";
import { pluginTabMenuEntries, type PluginTabMenuEntry, type PluginTabMenuState } from "../../lib/pluginTabMenu";
import { canMakeOrchestrator } from "../../lib/orchestratorOnboard";
import { isPlanner } from "../../lib/roleKind";
import type { ProviderDescriptor, Tab, TabStatus } from "../../lib/types";
import type { useTabAccounts } from "../../hooks/useAccountSelectors";
import { accountChoiceDescription, accountChoiceName, accountChoices, accountIdentity } from "../shared/accountChoices";
import type { ProviderAccountRow } from "../../hooks/providerAccountsTypes";
import type { TabTabActivity } from "../Canvas/tabTabActivity";
import { orchestratorRecoveryMenuView, type OrchestratorRecoveryMenuView } from "../Sidebar/orchestratorRecoveryMenu";
import type { TabModelMenuView } from "../Sidebar/tabModelMenu";
import { tabProviderEntryLabel, tabProviderMenuView } from "../Sidebar/tabProviderMenu";
import {
  permissionAutoConfirmMenuState,
  TAB_SESSION_LABELS,
  tabSessionActionView,
  type TabSessionActionView,
} from "./tabSessionActions";
import { TELEGRAM_THREAD_LABELS, telegramThreadHint, type TelegramThreadMenuState } from "./telegramThreadActions";
import type { DockMoveDirection, SurfaceWindowMode } from "../Apps/surfaceWindowModel";
import { mcpVisible } from "./mcpModel";
import { t, msg } from "../../i18n";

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
  menu: msg("Tab actions"),
  rename: msg("Rename"),
  move: msg("Move"),
  floatTab: msg("Float tab"),
  dockRight: msg("Dock right"),
  returnToFull: msg("Return to full tab"),
  moveUpInDock: msg("Move up in dock"),
  moveDownInDock: msg("Move down in dock"),
  splitRight: msg("Split right"),
  splitDown: msg("Split down"),
  makeOrchestrator: msg("Make Orchestrator"),
  makePlanner: msg("Make Planner"),
  replaceOrchestrator: msg("Replace Orchestrator"),
  replaceOrchestratorHint: msg("Starts a new Team owner without resuming this session."),
  providerHint: msg("Change the model in place, or continue on another harness through a handoff."),
  plugins: msg("Plugins"),
  mcpServers: msg("MCP servers"),
  liveTranscript: msg("Live Transcript"),
  closeSession: msg("Close session"),
  closeTab: msg("Close Tab"),
} as const;

/** Close on a remote tab names the machine it closes on; a local close keeps its plain label. */
function closeLabel(tab: Tab): string {
  const base = tab.agent_type != null ? t(TAB_MENU_LABELS.closeSession) : t(TAB_MENU_LABELS.closeTab);
  return tab.remote_peer_id
    ? t("{action} on {machine}", { action: base, machine: remoteMachineName(tab.remote_peer_id, tab.remote_peer_name) })
    : base;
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
  | { type: "sleep" }
  | { type: "compact"; target: CompactTarget }
  | { type: "stop" }
  | { type: "fork" }
  | { type: "copySessionId"; sessionId: string }
  | { type: "setAutoConfirm"; enabled: boolean }
  | { type: "runPlugin"; entry: PluginTabMenuEntry }
  | { type: "openMcpServers" }
  | { type: "openLiveTranscript" }
  | { type: "openTelegram" }
  | { type: "closeTelegram" }
  | { type: "close" };

export type TabMenuGlyph =
  | "move"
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
  | "sleep"
  | "compact"
  | "stop"
  | "autoConfirm"
  | "plugins"
  | "mcpServers"
  | "liveTranscript"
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
  /** Render as a setting with a visible on/off switch. */
  switch?: boolean;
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
  return { kind: "submenu", id: "account", label: t("Account"), icon: currentAccount ? icon(currentAccount) : null,
    rowDescription: currentIdentity, title: currentIdentity ? t("Account: {identity}", { identity: currentIdentity }) : undefined,
    description: ownerTrial ? t("Choosing an account tries this conversation there. Its history stays the same.") : undefined,
    showDescription: ownerTrial,
    entries: accounts.map((account): TabMenuItemEntry => {
    const current = account.id === currentAccountId;
    const description = accountChoiceDescription(account);
    const row = { kind: "item" as const, id: `account-${account.id}`, label: accountChoiceName(account, providerName),
      icon: icon(account), selected: current };
    if (snapshot.continuation === "unverified") {
      const canTry = ownerTrial && turnActive === false && !current && account.status === "ready" && !switching;
      const reason = switching ? t("Switching account") : !ownerTrial ? blockedReason ?? t("Account switching is unavailable.")
        : current || turnActive !== false ? t("Wait for this turn to finish")
          : account.status === "signedOut" ? t("Sign in first")
            : description ?? t("This account isn't ready.");
      return { ...row, disabled: switching, unavailable: !canTry, hint: current ? t("Current · {reason}", { reason }) : canTry ? description : reason,
        action: canTry ? { type: "switchAccount", accountId: account.id } : null };
    }
    const blocked = !canContinue || Boolean(blockedReason) || account.status === "signedOut";
    return { ...row, disabled: switching || current, unavailable: !current && blocked,
      hint: current ? t("Current") : blocked ? blockedReason ?? (account.status === "signedOut" ? t("Sign in to this account first.") : t("Account switching is unavailable.")) : description,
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
  canOpenMcpServers?: boolean;
  canOpenLiveTranscript?: boolean;
  pluginTabMenu: PluginTabMenuState;
  telegramThread: TelegramThreadMenuState | null;
  busy?: { reconnecting: boolean; restarting: boolean };
  window?: TabMenuWindowState;
  narrowPanels?: TabMenuNarrowPanels;
}

/**
 * One entry for both changes: the switch dialog opens on the current harness, where picking another model
 * changes it in place; picking another harness continues there through a handoff.
 */
function providerItem({ tab, descriptors, status }: TabMenuInput): TabMenuItemEntry | null {
  const view = tabProviderMenuView(tab, descriptors, status);
  if (!view) return null;
  const target = view.providers.find((provider) => provider.id === view.currentProviderId)!;
  return {
    kind: "item",
    id: "provider",
    testId: "tab-menu-provider",
    label: tabProviderEntryLabel(view),
    icon: "provider",
    title: t(TAB_MENU_LABELS.providerHint),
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
    label: t(TAB_MENU_LABELS.replaceOrchestrator),
    icon: "role",
    description: t(TAB_MENU_LABELS.replaceOrchestratorHint),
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

export function canSleepTab(tab: Tab, status: TabStatus | null): boolean {
  if (tab.protected || tab.role_profile === "general_agent" || tab.frozen) return false;
  if (tab.close_restore?.stopped || isReadOnlyTab(tab)) return false;
  if (tab.tab_type !== "Terminal" || tab.backing?.kind === "surface") return false;
  const isAgent = tab.agent_type != null || tab.backing?.kind === "chat_backend";
  if (!isAgent) return false;
  const activity = tabActivity(tab, status);
  return activity.kind === "idle" && activity.backgroundTasks === 0;
}

function sessionItems(input: TabMenuInput, session: TabSessionActionView): TabMenuItemEntry[] {
  const reconnecting = input.busy?.reconnecting === true;
  const restarting = input.busy?.restarting === true;
  const busy = reconnecting || restarting;
  const shortcut = SURFACES[input.surface].reconnectShortcut;
  const items: TabMenuItemEntry[] = [];
  // One recovery entry: an agent tab restarts (which also reattaches the chat and resumes the session);
  // a tab with nothing to restart reattaches its chat under the same name.
  if (session.canRestart) {
    items.push({
      kind: "item",
      id: "restart",
      testId: "tab-menu-restart-session",
      label: restarting ? t(TAB_SESSION_LABELS.restarting) : t(TAB_SESSION_LABELS.restart),
      icon: "restart",
      disabled: busy,
      action: { type: "restart" },
    });
  } else if (session.canReconnect) {
    items.push({
      kind: "item",
      id: "reconnect",
      testId: "chat-reconnect",
      label: reconnecting ? t(TAB_SESSION_LABELS.reconnecting) : t(TAB_SESSION_LABELS.restart),
      icon: "restart",
      disabled: busy,
      ...(shortcut ? { shortcut } : {}),
      action: { type: "reconnect" },
    });
  }
  if (canSleepTab(input.tab, input.status)) {
    items.push({
      kind: "item",
      id: "sleep",
      testId: "tab-menu-sleep",
      label: t(TAB_SESSION_LABELS.sleep),
      icon: "sleep",
      title: t("Put this idle agent to sleep to free memory; open it or send to it to wake"),
      disabled: busy,
      action: { type: "sleep" },
    });
  }
  const target = compactTarget(input.tab, input.descriptor);
  if (input.tab.agent_type && session.canRestart) {
    items.push({
      kind: "item",
      id: "compact",
      testId: "tab-menu-compact",
      label: t(TAB_SESSION_LABELS.compact),
      icon: "compact",
      title: target ? t("Compact this conversation's context to free room") : t("Context compaction is unavailable for this session"),
      disabled: busy || input.tab.agent_state?.phase === "compacting" || !target,
      action: target ? { type: "compact", target } : null,
    });
  }
  if (tabActivity(input.tab, input.status).canStop) {
    items.push({
      kind: "item",
      id: "stop",
      testId: "tab-menu-stop-agent",
      label: t(TAB_SESSION_LABELS.stop),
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
      label: t(TAB_SESSION_LABELS.autoConfirm),
      title: t(TAB_SESSION_LABELS.autoConfirmHint),
      icon: "autoConfirm",
      checked: enabled,
      switch: true,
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
    label: t(TELEGRAM_THREAD_LABELS.open),
    icon: "telegram",
    unavailable: state !== null && !state.bridgeActive,
    ...(hint ? { hint: t(hint) } : {}),
    action: { type: "openTelegram" },
  };
  if (!state?.bound) return [open];
  return [open, {
    kind: "item",
    id: "telegram-close",
    testId: "tab-menu-telegram-disconnect",
    label: t(TELEGRAM_THREAD_LABELS.close),
    icon: "telegramClose",
    action: { type: "closeTelegram" },
  }];
}

function pluginsSubmenu({ tab, pluginTabMenu, telegramThread }: TabMenuInput): TabMenuSubmenuEntry | null {
  if (tab.remote_peer_id) {
    const reason = t("Telegram controls are only available on the owning machine.");
    const unavailable = (id: string, testId: string, label: string, icon: TabMenuGlyph): TabMenuItemEntry => ({
      kind: "item", id, testId, label, icon, unavailable: true, hint: reason, action: null,
    });
    const entries = [unavailable("telegram-open", "tab-menu-telegram-connect", t(TELEGRAM_THREAD_LABELS.open), "telegram")];
    if (tab.connected_services?.includes("telegram")) {
      entries.push(unavailable("telegram-close", "tab-menu-telegram-disconnect", t(TELEGRAM_THREAD_LABELS.close), "telegramClose"));
    }
    return { kind: "submenu", id: "plugins", testId: "tab-menu-plugins", label: t(TAB_MENU_LABELS.plugins), icon: "plugins", entries };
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
    label: t(TAB_MENU_LABELS.plugins),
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
    label: edge === "right" ? t(TAB_MENU_LABELS.splitRight) : t(TAB_MENU_LABELS.splitDown),
    icon: edge === "right" ? "splitRight" : "splitDown",
    disabled: block !== null,
    hint: block ?? undefined,
    title: block ?? undefined,
    action: block === null ? { type: "split", edge } : null,
  }));
}

/** Every way to place the tab (float, dock, split, reorder) lives in one Move submenu, keeping the root short. */
function windowItems(window?: TabMenuWindowState): TabMenuEntry[] {
  if (!window) return [];
  const entries = [...placementItems(window), ...splitItems(window.splitBlock)];
  if (!entries.length) return [];
  return [{ kind: "submenu", id: "move", testId: "tab-menu-move", label: t(TAB_MENU_LABELS.move), icon: "move", entries }];
}

function placementItems(window: TabMenuWindowState): TabMenuItemEntry[] {
  const { mode, dockedIndex, dockedCount = 0 } = window;
  if (mode === "floating") {
    return [
      {
        kind: "item",
        id: "dock-right",
        testId: "tab-menu-dock-right",
        label: t(TAB_MENU_LABELS.dockRight),
        icon: "dockRight",
        action: { type: "dockRight" },
      },
      {
        kind: "item",
        id: "return-to-full",
        testId: "tab-menu-return-full",
        label: t(TAB_MENU_LABELS.returnToFull),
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
        label: t(TAB_MENU_LABELS.floatTab),
        icon: "floatTab",
        action: { type: "floatTab" },
      },
      {
        kind: "item",
        id: "return-to-full",
        testId: "tab-menu-return-full",
        label: t(TAB_MENU_LABELS.returnToFull),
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
          label: t(TAB_MENU_LABELS.moveUpInDock),
          icon: "moveUp",
          disabled: !canMoveUp,
          action: canMoveUp ? { type: "moveDocked", direction: "up" } : null,
        },
        {
          kind: "item",
          id: "move-dock-down",
          testId: "tab-menu-move-dock-down",
          label: t(TAB_MENU_LABELS.moveDownInDock),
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
      label: t(TAB_MENU_LABELS.floatTab),
      icon: "floatTab",
      action: { type: "floatTab" },
    },
    {
      kind: "item",
      id: "dock-right",
      testId: "tab-menu-dock-right",
      label: t(TAB_MENU_LABELS.dockRight),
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
        kind: "item", id: "close", label: t(TAB_MENU_LABELS.closeTab), icon: "close",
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
    entries.push({ kind: "item", id: "rename", testId: "tab-menu-rename", label: t(TAB_MENU_LABELS.rename), icon: "rename", action: { type: "rename" } });
  }
  if (canMakeOrchestrator(tab)) {
    entries.push({
      kind: "item",
      id: "make-orchestrator",
      testId: "tab-menu-make-orchestrator",
      label: t(TAB_MENU_LABELS.makeOrchestrator),
      icon: "role",
      action: { type: "makeOrchestrator" },
    });
  }
  if (activity?.kind === "worker" && !isPlanner(tab)) {
    entries.push({
      kind: "item",
      id: "make-planner",
      testId: "tab-menu-make-planner",
      label: t(TAB_MENU_LABELS.makePlanner),
      icon: "role",
      action: { type: "makePlanner", planId: activity.planId },
    });
  }
  const agentSubmenus = [providerItem(input)];
  for (const submenu of [...agentSubmenus, recoverySubmenu(input)]) {
    if (submenu) entries.push(submenu);
  }
  entries.push(...sessionItems(input, session), ...autoConfirmEntries(input));
  if (session.sessionId && (input.descriptor?.supports_session_fork === true || tab.agent_runtime_state?.sessionCapabilities?.fork === true) && !tab.remote_peer_id) {
    entries.push({kind:"item",id:"fork",label:t("Fork session"),icon:"fork",action:{type:"fork"}});
  }
  const plugins = pluginsSubmenu(input);
  if (plugins) entries.push(plugins);
  if (
    input.canOpenMcpServers
    && mcpVisible(input.descriptor?.agent_runtime, tab)
    && !tab.remote_peer_id
    && !tab.ownership
    && !tab.neighbor_authority
    && !tab.locked
  ) {
    entries.push({
      kind: "item",
      id: "mcp-servers",
      testId: "tab-menu-mcp-servers",
      label: t(TAB_MENU_LABELS.mcpServers),
      icon: "mcpServers",
      action: { type: "openMcpServers" },
    });
  }
  if (input.canOpenLiveTranscript && !tab.remote_peer_id && !tab.ownership && !tab.neighbor_authority && !tab.locked) {
    entries.push({ kind: "item", id: "live-transcript", testId: "tab-menu-live-transcript", label: t(TAB_MENU_LABELS.liveTranscript), icon: "liveTranscript", action: { type: "openLiveTranscript" } });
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
