import type { ErrorOperation } from "../../lib/errorOperations";
import { createNoticePublisher } from "../../lib/notices";
import { describeError } from "../../lib/describeError";
import { useMultiplexer } from "../../store/multiplexer/hooks";
import { usePairedWorkspaceInventory } from "../../store/multiplexer/context";
import { findObservedTabOwnerWorkspaceId } from "../Sidebar/remoteWorkspaceManagement";
import { tabActivity } from "../../lib/tabActivity";
import { ComposerContextMeter } from "./ComposerContextMeter";
import { DocumentsButton } from "./DocumentsPanel";
import { ChangesButton } from "./ChangesPanel";
import { useChatDocuments } from "./chatDocumentsStore";
import { usePinnedBlocks } from "./pinnedBlocks";
import { useChatChanges } from "./chatChangesStore";
import { changesTotals } from "./changesViewModel";
import { formatCompact } from "../../lib/formatCompact";
import { planSidePanelStore } from "../Canvas/planSidePanelStore";
import { TabWindowControls, useTabWindowContext } from "./TabWindowChrome";
import { TAB_BAR_NARROW_PILLS_PX } from "./tabWindowModel";
import {
  dockWorkspaceTabRight,
  floatWorkspaceTab,
  moveDockedWorkspaceTab,
  returnWorkspaceTabToFull,
} from "./tabWindowActions";
import { ShellPurposeIcon, ShellStatus } from "../shared/ShellStatus";
import { isUtilityShell } from "../../lib/shellCommandState";
import { useMemo, useCallback, useEffect, useRef, useState } from "react";
import { TabModeSwitch } from "./TabModeSwitch";
import { TabHeaderTitle } from "./TabHeaderTitle";
import { TabHeaderOverflow } from "./TabHeaderOverflow";
import { UsageBubble } from "../Usage/UsageBubble";
import { BalanceBubble, QuotaBubble, UnavailableLimitsBubble } from "../Usage/ProfileLimitsBubble";
import type { TabUsageSource } from "./usageTracking";
import { resolveTabProvider } from "../../lib/tabProvider";
import { PluginBubbles } from "../Extensions/PluginBubbles";
import type { ModelGroup, Tab } from "../../lib/types";
import type { RestoreStageView } from "../../lib/restoreStageView";
import { TAB_BAR_CONTROL_H } from "./tabBarConstants";
import { TabLockMark } from "./TabLockMark";
import { WatcherStatusBadge } from "./WatcherStatusBadge";
import { TabActionsMenu } from "./TabActionsMenu";
import { matchesBinding } from "../../lib/keybindings";
import { usePluginTabMenu } from "../../lib/pluginTabMenu";
import { displayTitleForTab } from "../../store/multiplexer/tree";
import { reconnectTabSession, restartTabSession, tabSessionActionView } from "./tabSessionActions";
import { buildTabMenu, type TabMenuAction, type TabMenuContext } from "./tabMenuModel";
import { splitBesideMainIfRoom, splitCapBlock } from "../Apps/splitDropActions";
import { tabSurface } from "../Apps/surfaceWindowModel";
import { performTabMenuAction } from "./tabMenuActions";
import { useProviderSwitchDialog } from "../Sidebar/ProviderSwitchDialog";
import { useTelegramThreadMenu } from "./useTelegramThreadMenu";
import { ReceiverTargetMarks } from "./ReceiverTargetMark";
import { BlueprintOwnerCloseDialog } from "../Sidebar/BlueprintOwnerCloseDialog";
import { readTabCloseBlueprints } from "../Automation/blueprintOwner";
import { useRemoteMemberClose } from "../Sidebar/useRemoteMemberClose";
import { classifyTabTarget } from "../../lib/remoteTabTransport";
import { useRemoteChatStatus } from "../../lib/remoteChatStatus";
import { UsageMachineContext } from "../../hooks/usageMachine";
import { directTranscriptAvailable } from "../../lib/transport/liveTranscript";
import { isReadOnlyTab } from "../../lib/tabInputPolicy";
import { lockedView } from "../billing/freeLimitModel";
import { useLiveTranscriptHost } from "./useLiveTranscriptPanel";
import { mcpConfigurable, mcpVisible } from "./mcpModel";
import { SessionMcpDialog } from "./SessionMcpDialog";
import { t } from "../../i18n";

/** Single height rhythm for every control in the bar (switch + pills). */
export { TAB_BAR_CONTROL_H };

export interface HeaderTabMenu {
  tab: Tab;
  context: TabMenuContext;
  onRename?: (title: string) => void;
  onClose?: () => void;
}

interface TabTopBarProps {
  tabId: string;
  shellTab?: Tab;
  cwd: string | null;
  /** Show the Terminal | Chat switch (chat-capable PTY tabs only). */
  showSwitch: boolean;
  /** What the usage pill shows, or null to omit it. */
  usageSource?: TabUsageSource | null;
  usageVisible?: boolean;
  /** The tab's selected model + its provider-declared groups, so a group-spend
   *  capsule shows for the upstream the tab is actually running. */
  usageModelId?: string | null;
  usageModelGroups?: ModelGroup[];
  /** Watcher tabs surface health from `tab.watcher.last_status` in the header. */
  watcherLastStatus?: string | null;
  isWatcherTab?: boolean;
  isActive?: boolean;
  isFocused?: boolean;
  workspaceId?: string | null;
  tabMenu?: HeaderTabMenu;
  restore?: RestoreStageView | null;
}

function TabRenameField({ title, onDone }: { title: string; onDone: (title: string | null) => void }) {
  const [value, setValue] = useState(title);
  return (
    <input
      autoFocus
      aria-label={t("Rename tab {title}", { title })}
      data-testid="tab-header-rename"
      value={value}
      onChange={(event) => setValue(event.target.value)}
      onBlur={() => {
        const trimmed = value.trim();
        onDone(trimmed && trimmed !== title ? trimmed : null);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "Enter") event.currentTarget.blur();
        else onDone(null);
      }}
      className="min-w-0 rounded border border-[var(--ct-border)] bg-[var(--ct-bg)] px-1.5 text-[12px] text-[var(--ct-fg)] outline-none"
      style={{ height: TAB_BAR_CONTROL_H }}
    />
  );
}

export function TabTopBar({
  tabId,
  shellTab,
  cwd,
  showSwitch,
  usageSource,
  usageVisible,
  usageModelId,
  usageModelGroups,
  watcherLastStatus,
  isWatcherTab = false,
  isActive = false,
  isFocused,
  workspaceId,
  tabMenu,
  restore,
}: TabTopBarProps) {
  const effectiveFocused = isFocused ?? isActive;
  const tabWindow = useTabWindowContext();
  const isWindowed = tabWindow !== null && tabWindow.mode !== "full";
  const narrowPillsInMenu = isWindowed && tabWindow.surfaceWidth < TAB_BAR_NARROW_PILLS_PX;
  const documentsCount = useChatDocuments(tabId).length + usePinnedBlocks(tabId).length;
  const changesCumulative = useChatChanges(tabId).cumulative;
  useEffect(() => { if (effectiveFocused) planSidePanelStore.activateTab(tabId); }, [effectiveFocused, tabId]);
  const [reconnecting, setReconnecting] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [mcpOpen, setMcpOpen] = useState(false);
  const [closeBlueprints, setCloseBlueprints] = useState<string[] | null>(null);
  const actionsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const { upsertToast } = useMultiplexer();
  const { generals, peerWorkspaces } = usePairedWorkspaceInventory();
  const memberClose = useRemoteMemberClose(useMemo(() => createNoticePublisher({ upsertToast }), [upsertToast]));
  const liveTranscript = useLiveTranscriptHost();
  const menuTab = tabMenu?.tab ?? null;
  const titleTab = shellTab ?? menuTab;
  const showTitle = titleTab && (showSwitch || titleTab.agent_type || titleTab.backing?.kind === "chat_backend");
  const { openProviderSwitch, providerSwitchDialog } = useProviderSwitchDialog(menuTab);
  const onRename = tabMenu?.onRename;
  const canReconnect = menuTab ? tabSessionActionView(menuTab).canReconnect && !tabMenu?.context.lock?.locked && !menuTab.locked : false;
  const canInspectMcp = Boolean(
    tabMenu
    && !isReadOnlyTab(tabMenu.tab)
    && !tabMenu.tab.locked
    && !tabMenu.tab.ownership
    && !tabMenu.tab.neighbor_authority
    && mcpVisible(tabMenu.context.descriptor?.agent_runtime, tabMenu.tab),
  );
  const mcpLocked = Boolean(tabMenu && (tabMenu.context.lock ?? lockedView("agent.tabs", tabMenu.tab)).locked);
  const mcpSessionKey = `${tabId}:${menuTab?.agent_type ?? ""}:${menuTab?.agent_session_id ?? ""}:${menuTab?.session_binding_nonce ?? ""}:${menuTab?.account?.id ?? ""}`;
  useEffect(() => {
    setMcpOpen(false);
  }, [tabId]);
  useEffect(() => {
    if (!canInspectMcp || mcpLocked) setMcpOpen(false);
  }, [canInspectMcp, mcpLocked]);
  const pluginTabMenu = usePluginTabMenu();
  const telegramThread = useTelegramThreadMenu(tabId, menuTab !== null && !menuTab.remote_peer_id);

  const reportFailure = useCallback((error: unknown, operation: ErrorOperation, retry?: () => void | Promise<void>) => {
    const description = describeError(error, { operation });
    createNoticePublisher({ upsertToast })({ kind: "toast", id: `tab-header-action-failure-${tabId}`,
      title: description.title,
      detail: description.cause,
      severity: "Warning",
      tabId: tabId,
      workspaceId: workspaceId ?? null,
      actions: [
        ...(description.raw ? [{ label: t("Copy details"), run: async () => {
              try {
                await navigator.clipboard.writeText(description.raw);
              }
              catch {
                return;
              }
            } }] : []),
        ...(retry ? [{ label: t("Retry"), run: retry }] : []),
      ] });
  }, [tabId, upsertToast, workspaceId]);

  const runRetryable = useCallback(async (operation: ErrorOperation, action: () => Promise<unknown>): Promise<void> => {
    const run = async () => {
      try {
        await action();
      } catch (error) {
        reportFailure(error, operation, run);
      }
    };
    await run();
  }, [reportFailure]);

  const reconnect = useCallback(async () => {
    if (reconnecting) return;
    setReconnecting(true);
    try {
      await runRetryable("reconnecting this tab", () => reconnectTabSession(tabId));
    } catch (error) {
      reportFailure(error, "reconnecting this tab", () => reconnect());
    } finally {
      setReconnecting(false);
    }
  }, [tabId, reconnecting, runRetryable, reportFailure]);

  const restartSession = useCallback(async () => {
    if (restarting) return;
    setRestarting(true);
    try {
      await runRetryable("restarting this tab", () => restartTabSession(tabId));
    } catch (error) {
      reportFailure(error, "restarting this tab", () => restartSession());
    } finally {
      setRestarting(false);
    }
  }, [tabId, restarting, runRetryable, reportFailure]);

  useEffect(() => {
    if (!effectiveFocused || !canReconnect) return;
    const handleReloadShortcut = (event: KeyboardEvent) => {
      if (!matchesBinding(event, "Ctrl+R")) return;
      event.preventDefault();
      event.stopPropagation();
      void reconnect();
    };
    window.addEventListener("keydown", handleReloadShortcut, true);
    return () => window.removeEventListener("keydown", handleReloadShortcut, true);
  }, [canReconnect, effectiveFocused, reconnect]);

  const narrowChangesSummary = narrowPillsInMenu && changesCumulative.length > 0
    ? (() => {
        const { additions, deletions } = changesTotals(changesCumulative);
        return `Changes (+${formatCompact(additions)} -${formatCompact(deletions)})`;
      })()
    : undefined;
  const narrowPanels = narrowPillsInMenu
    ? {
        documentsLabel: documentsCount > 0 ? `Documents (${formatCompact(documentsCount)})` : undefined,
        changesLabel: narrowChangesSummary,
      }
    : undefined;

  const entries = tabMenu
    ? buildTabMenu({
      ...tabMenu.context,
      tab: tabMenu.tab,
      surface: "header",
      canRename: Boolean(tabMenu.onRename),
      canClose: Boolean(tabMenu.onClose),
      canOpenMcpServers: canInspectMcp,
      canOpenLiveTranscript: Boolean(liveTranscript && directTranscriptAvailable()),
      pluginTabMenu,
      telegramThread: telegramThread.state,
      busy: { reconnecting, restarting },
      window: tabWindow
        ? {
            mode: tabWindow.mode,
            dockedIndex: tabWindow.dockedIndex,
            dockedCount: tabWindow.dockedCount,
            splitBlock: splitCapBlock(tabSurface(tabId)),
          }
        : undefined,
      narrowPanels,
    })
    : [];

  const runMenuAction = (action: TabMenuAction) => {
    if (action.type === "openMcpServers") {
      if (canInspectMcp && !mcpLocked) {
        actionsTriggerRef.current?.focus({ preventScroll: true });
        setMcpOpen(true);
      }
      return;
    }
    if (action.type === "openLiveTranscript") {
      liveTranscript?.open(tabId);
      return;
    }
    if (action.type === "reconnect") {
      void reconnect();
      return;
    }
    if (action.type === "restart") {
      void restartSession();
      return;
    }
    if (action.type === "close") {
      void (async () => {
        if (!tabMenu?.onClose) return;
        const remote = classifyTabTarget(tabId).kind === "remote";
        if (!workspaceId && !remote) {
          reportFailure(new Error("Could not read Blueprint close inventory: workspace unavailable."), "closing this tab");
          return;
        }
        try {
          const gate = await memberClose.gate(menuTab ?? shellTab);
          if (gate === "handled") return;
          const ownerWorkspaceId = remote
            ? menuTab?.remote_workspace_id ?? shellTab?.remote_workspace_id ?? findObservedTabOwnerWorkspaceId(tabId, peerWorkspaces, generals)
            : undefined;
          const running = gate === "uninspected" ? [] : await readTabCloseBlueprints(workspaceId ?? "", tabId, ownerWorkspaceId);
          if (running.length > 0) setCloseBlueprints(running);
          else tabMenu.onClose?.();
        } catch (error) {
          reportFailure(error, "closing this tab", () => runMenuAction(action));
        }
      })();
      return;
    }
    performTabMenuAction(tabId, action, {
      sessionBindingNonce: menuTab?.session_binding_nonce,
      switchProvider: openProviderSwitch,
      rename: () => setRenaming(true),
      close: tabMenu?.onClose,
      floatTab: () => (tabWindow ? tabWindow.onFloat() : floatWorkspaceTab(tabId, workspaceId ?? "")),
      dockRight: () => (tabWindow ? tabWindow.onDockRight() : dockWorkspaceTabRight(tabId, workspaceId ?? "")),
      returnToFull: () => (tabWindow ? tabWindow.onReturnToFull() : returnWorkspaceTabToFull(tabId, workspaceId ?? undefined)),
      moveDocked: (direction) => (tabWindow ? tabWindow.onMoveDocked(direction) : moveDockedWorkspaceTab(tabId, direction)),
      split: (edge) => splitBesideMainIfRoom(tabSurface(tabId), workspaceId ?? "", edge),
      openDocuments: () => {
        const entry = planSidePanelStore.get();
        const open = entry?.target.documentsTabId === tabId && entry.target.tabView !== "changes";
        if (open) planSidePanelStore.close();
        else planSidePanelStore.open({ planId: "", documentsTabId: tabId });
      },
      openChanges: () => {
        const entry = planSidePanelStore.get();
        const open = entry?.target.documentsTabId === tabId && entry.target.tabView === "changes";
        if (open) planSidePanelStore.close();
        else planSidePanelStore.open({ planId: "", documentsTabId: tabId, tabView: "changes" });
      },
    })
      .catch((error) => reportFailure(error, action.type === "sleep" ? "putting this tab to sleep" : "updating this tab"));
  };

  const usageLabel = shellTab ? (shellTab.agent_runtime_state?.agentName ?? resolveTabProvider(shellTab)?.displayName) : undefined;
  const usageContext = shellTab?.context;
  const tabProvider = shellTab?.agent_type ?? (shellTab?.backing?.kind === "chat_backend" ? shellTab.backing.plugin_id : null);
  const accountId = shellTab?.account?.id === "default" ? null : shellTab?.account?.id ?? null;
  const launchProfile = shellTab?.agent_runtime_config?.launchProfile;
  const profileAccountId = typeof launchProfile === "string" && launchProfile ? `profile:${launchProfile}` : null;
  const usageTarget = classifyTabTarget(tabId);
  const usagePeerId = usageTarget.kind === "remote" ? usageTarget.peerId : null;
  const usagePeer = useRemoteChatStatus(tabId, usagePeerId).peer;
  const usageUnavailable = usageTarget.kind === "invalid-remote"
    || (usageTarget.kind === "local" && Boolean(shellTab?.remote_peer_id))
    || (usagePeer && usagePeer.presence !== "online");
  const showUsage = Boolean(usageSource && usageVisible);
  const usageSession = usageSource && {
    provider: usageSource.trackingProvider,
    accountId,
    profileAccountId,
    tabId,
    threadId: shellTab?.agent_session_id,
    context: usageContext,
    label: usageLabel,
    modelId: shellTab?.agent_session_model ?? usageModelId,
    modelGroups: usageModelGroups,
  };

  return (
    <div
      data-testid="tab-top-bar"
      data-toast-obstacle
      data-window-header={isWindowed ? "true" : undefined}
      data-window-mode={isWindowed ? tabWindow.mode : undefined}
      data-dragging={isWindowed && tabWindow.isDragging ? "true" : undefined}
      className="ct-tab-top-bar flex min-w-0 shrink-0 flex-nowrap items-start justify-between gap-1.5 px-3 sm:gap-2"
      style={{ ["--ct-tab-pill-h" as string]: `${TAB_BAR_CONTROL_H}px` }}
      onPointerDown={isWindowed ? tabWindow.onHeaderPointerDown : undefined}
    >
      <div className="ct-tab-top-bar__identity">
        {renaming && menuTab && onRename ? (
          <TabRenameField
            title={displayTitleForTab(menuTab)}
            onDone={(title) => {
              setRenaming(false);
              if (title) onRename(title);
            }}
          />
        ) : <>
          {showSwitch && <TabModeSwitch tabId={tabId} />}
          {showTitle && <TabHeaderTitle tab={titleTab} restore={restore} />}
        </>}
        <TabLockMark tab={menuTab} />
      </div>
      <div className="ml-auto flex min-w-0 flex-1 items-start justify-end gap-1 sm:gap-1.5">
      <TabHeaderOverflow isActive={isActive} isFocused={effectiveFocused}>
        {shellTab && isUtilityShell(shellTab) && <>
          <ShellPurposeIcon purpose={shellTab.purpose} icon={shellTab.icon} running={tabActivity(shellTab).active} />
          <ShellStatus tab={shellTab} />
        </>}
        {isWatcherTab && <WatcherStatusBadge lastStatus={watcherLastStatus} />}
        {/* Order is priority: the first row keeps tokens, then changes, then plugins. */}
        <div className="ct-tab-top-bar__usage">
        {(!showUsage || (usagePeerId && !isActive && !usageUnavailable)) &&
          <ComposerContextMeter key={tabId} context={usageContext} providerLabel={usageLabel} />}
        {showUsage && usageUnavailable &&
          <UnavailableLimitsBubble reason="Usage is unavailable on this machine." context={usageContext} />}
        {showUsage && !usageUnavailable && (!usagePeerId || isActive) && <UsageMachineContext.Provider value={usagePeerId} key={tabId}>
        {usageSource?.kind === "unavailable" && usageSession && usageVisible && (
          <UnavailableLimitsBubble reason={usageSource.reason} session={usageSession} />
        )}
        {usageSource?.kind === "balance" && (
          <BalanceBubble key={usageSource.accountId} provider={usageSource.provider} accountId={usageSource.accountId} trackingEnabled={!!usageVisible} context={usageContext} />
        )}
        {usageSource?.kind === "quota" && usageSession && (
          <QuotaBubble key={usageSource.accountId} provider={usageSource.provider} accountId={usageSource.accountId} trackingEnabled={!!usageVisible}
            session={usageSession} />
        )}
        {usageSource?.kind === "meter" && (
          <UsageBubble
            key={`${tabId}:${usageSource.provider}:${shellTab?.account?.id ?? "default"}`}
            provider={usageSource.provider}
            accountId={usageSource.borrowedAccount && usageSource.provider !== tabProvider ? null : accountId}
            providerLabel={usageLabel}
            tabId={tabId}
            threadId={shellTab?.agent_session_id}
            trackingEnabled={!!usageVisible}
            modelId={usageSource.borrowedAccount ? null : usageModelId}
            modelGroups={usageSource.borrowedAccount ? undefined : usageModelGroups}
            chatBackend={shellTab?.backing?.kind === "chat_backend"}
            context={usageContext}
            borrowedAccount={usageSource.borrowedAccount}
            profileAccountId={usageSource.borrowedAccount ? null : profileAccountId}
            profileQuotaModelId={shellTab?.agent_session_model ?? usageModelId}
          />
        )}
        </UsageMachineContext.Provider>}
        </div>
        <div className="ct-bar-pill-group">
          <DocumentsButton tabId={tabId} />
          <ChangesButton tabId={tabId} />
        </div>
        <ReceiverTargetMarks menu={pluginTabMenu} tabId={tabId} surface="header" />
        <PluginBubbles cwd={cwd} tabId={tabId} isActive={isActive} />
      </TabHeaderOverflow>
        {entries.length > 0 && (
          <TabActionsMenu
            tab={menuTab ?? undefined}
            entries={entries}
            busy={reconnecting || restarting}
            onAction={runMenuAction}
            onOpen={() => {
              setMcpOpen(false);
              telegramThread.refresh();
            }}
            triggerRef={actionsTriggerRef}
          />
        )}
        {(isWindowed || tabWindow?.splitBeside) && tabWindow && (
          <>
            <span className="ct-tab-window-sep" aria-hidden="true" />
            <TabWindowControls chrome={tabWindow} />
          </>
        )}
      </div>
      {providerSwitchDialog}
      {mcpOpen && canInspectMcp && !mcpLocked && (
        <SessionMcpDialog
          open
          tabId={tabId}
          sessionKey={mcpSessionKey}
          anchorRef={actionsTriggerRef}
          onClose={() => setMcpOpen(false)}
          configurable={mcpConfigurable(tabMenu?.context.descriptor?.agent_runtime, menuTab)}
        />
      )}
      {memberClose.dialog}
      {closeBlueprints && tabMenu && <BlueprintOwnerCloseDialog
        owner={menuTab?.title ?? "Tab"}
        machineName={usagePeerId ? generals.find((general) => general.peerId === usagePeerId)?.name : undefined}
        blueprints={closeBlueprints}
        onCancel={() => setCloseBlueprints(null)}
        onConfirm={() => { setCloseBlueprints(null); tabMenu.onClose?.(); }}
      />}
    </div>
  );
}
