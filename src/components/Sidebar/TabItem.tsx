import { createNoticePublisher } from "../../lib/notices";
import { useInflowPass } from "../../lib/useInflowPass";
import { describeError } from "../../lib/describeError";
import { idleBackgroundLabel, tabActivity } from "../../lib/tabActivity";
import { isFirstRunGeneralTab } from "../AgentPicker/constants";
import { ShellPurposeIcon } from "../shared/ShellStatus";
import { isUtilityShell, shellPurposeLabel } from "../../lib/shellCommandState";
import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Globe, SquareTerminal } from "lucide-react";
import { surfaceBacking, tabRowLabel } from "../../lib/surfaceTab";
import { SurfaceIcon } from "../Surface/surfaceIcon";
import { usePluginTabMenu } from "../../lib/pluginTabMenu";
import { useTabProvider } from "../../lib/useTabProvider";
import { listAgentDescriptors } from "../../lib/agentDescriptorCache";
import { useAgentDescriptor } from "../../lib/useAgentDescriptor";
import { useTabAccounts } from "../../hooks/useAccountSelectors";
import { AccountAvatar } from "../shared/AccountAvatar";
import { accountIdentity, tabAccountIndicator } from "../shared/accountChoices";
import { TabMenu } from "../Terminal/TabMenu";
import { buildTabMenu, unavailableTabMenu, type TabMenuAction } from "../Terminal/tabMenuModel";
import { splitBesideMainIfRoom, splitCapBlock } from "../Apps/splitDropActions";
import { tabSurface } from "../Apps/surfaceWindowModel";
import { performTabMenuAction } from "../Terminal/tabMenuActions";
import { useProviderSwitchDialog } from "./ProviderSwitchDialog";
import { useTelegramThreadMenu } from "../Terminal/useTelegramThreadMenu";
import { WorkingIndicator } from "../shared/WorkingIndicator";
import { RowMenuButton } from "../shared/RowMenuButton";
import { ChoiceIcon, TelegramIcon, TerminalIcon } from "../Icons";
import { ProviderGlyph } from "../ProviderGlyph";
import type { Tab, TabStatus } from "../../lib/types";
import { anchorsTeam, isGeneralAgent as isGeneralAgentTab } from "../../lib/roleKind";
import { pickUiFontScaleValue } from "../../lib/uiFontScale";
import { useLiveTranscriptHost } from "../Terminal/useLiveTranscriptPanel";
import { directTranscriptAvailable } from "../../lib/transport/liveTranscript";
import { activeBootFailureReason } from "../../lib/tabFailure";
import { restoreFailurePresentation } from "../../lib/restoreFailurePresentation";
import { SidebarDisclosure } from "./SidebarDisclosure";
import { RoleBadge } from "./RoleBadge";
import { managedByLabel } from "./remoteOwnership";
import { publishNotice } from "../../lib/notices";
import { remoteChatOpenNotice } from "../../store/multiplexer/remoteChatOpenNotice";
import { remoteObservedTabAllowedMenuIds, remoteTabCloseAction } from "./remoteSidebarActionsModel";
import { RemoteMachineSummary, RemoteTabIcon, RemoteTabMachineGlyph, useRemoteTabPresentation, type ObservedTabMachine } from "./RemoteTabPresentation";
import { matchesSidebarMachine, SidebarWholeTeam, SidebarWholeWorkspace, useSidebarMachineFilter } from "./sidebarMachineFilter";
import { managedTabPresentation } from "../../lib/managedTab";
import { roleShieldLabel, roleShieldTestIdKey } from "./orchestrationSections";
import { ActiveTabPill } from "./ActiveTabPill";
import { useSidebarSelectedRow } from "./sidebarSelectedRow";
import type { TabTabActivity } from "../Canvas/tabTabActivity";
import { displayTitleForTab } from "../../store/multiplexer/tree";
import { TabAttentionMark } from "./TabAttentionMark";
import {
  tabAttention, type TabAttention,
} from "./tabAttention";
import { tabRowText } from "./tabRowModel";
import { ptyPromptStatusBadge } from "../../lib/ptyStartupPromptState";
import { usePtyStartupPromptState } from "../../lib/ptyStartupPromptStore";
import { sameRowTab } from "./tabRowEquality";
import { useLiveRowTab } from "./useLiveRowTab";
import { MultiplexerActionsContext, MuxStateStoreContext } from "../../store/multiplexer/context";
import { useTabItemWindowSummary, type FocusedTabSource } from "../Apps/workspaceAppWindowStore";
import {
  dockWorkspaceTabRight,
  floatWorkspaceTab,
  moveDockedWorkspaceTab,
  returnWorkspaceTabToFull,
} from "../Terminal/tabWindowActions";
import { ChecklistToggleButton, type ChecklistToggle } from "./AgentChecklist";
import { LockBadge } from "../billing/LockBadge";
import { openLockedPlans } from "../billing/freeLimitGate";
import { useTabLock } from "../billing/useTabLock";
import { lockedDimClass } from "../billing/freeLimitModel";
import { requestTabPrewarm, TAB_PREWARM_HOVER_DWELL_MS } from "../../hooks/terminal/tabPrewarmIntent";
import { msg, t, tp } from "../../i18n";

const TAB_STATUS_LABELS: Record<TabStatus, string> = {
  Idle: msg("Idle"),
  Working: msg("Working"),
  Waiting: msg("Waiting"),
  Dead: msg("Dead"),
  Error: msg("Error"),
};

interface TabItemProps {
  tab: Tab;
  index: number;
  isActive: boolean;
  onClick: () => void;
  onClose: () => void;
  canClose: boolean;
  workspaceId: string;
  hasAgent?: boolean;
  status?: TabStatus | null;
  attention?: TabAttention | null;
  onRename?: (title: string) => void;
  orchestrators?: Tab[];
  isAppearing?: boolean;
  isClosing?: boolean;
  touchMode?: boolean;
  uiFontScale?: number;
  /** Plan-membership glance (resolved from the cheap index gate by the Sidebar). */
  activity?: TabTabActivity | null;
  /** Agent report count badge (orchestration worker rows). */
  reportCount?: number;
  /** Group head with children — overlay collapse chevron in the left padding gutter. */
  groupCollapsible?: boolean;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  /** Shown on the head only while collapsed — "1 manager · 2 workers". */
  collapsedSummary?: string | null;
  /** Owner's title, composed into an owner-labelled surface's label. */
  ownerTitle?: string | null;
  /** Compact surface row tucked under its owner. */
  variant?: "attachment";
  /** Left inset in px; an attachment sits one avatar in from its owner. */
  insetPx?: number;
  /** Narrow sidebar: the owner's glyph rides on the surface icon instead of a tether. */
  ownerBadgeTab?: Tab | null;
  /** Owner row folding its surface attachments. */
  attachmentToggle?: AttachmentToggle | null;
  /** Agent row disclosure for its read-only checklist detail. */
  checklistToggle?: ChecklistToggle | null;
  startedBy?: TabStartedBy | null;
  observedMachine?: ObservedTabMachine | null;
  readOnly?: boolean;
}

export interface TabStartedBy {
  id: string | null;
  label: string;
  onOpen?: () => void;
}

export interface AttachmentToggle {
  count: number;
  collapsed: boolean;
  onToggle: () => void;
}

function AttachmentToggleButton({ toggle }: { toggle: AttachmentToggle }) {
  const label = toggle.collapsed
    ? tp("Show {count} surface", "Show {count} surfaces", toggle.count, { count: toggle.count })
    : tp("Hide {count} surface", "Hide {count} surfaces", toggle.count, { count: toggle.count });
  return (
    <button
      type="button"
      data-testid="attachment-toggle"
      data-collapsed={toggle.collapsed ? "true" : "false"}
      aria-expanded={!toggle.collapsed}
      aria-label={label}
      title={label}
      className="sidebar-attachment-toggle"
      onClick={(event) => {
        event.stopPropagation();
        toggle.onToggle();
      }}
    >
      <Globe size={10} aria-hidden="true" />
      {toggle.collapsed && toggle.count > 1 && <span data-testid="attachment-toggle-count">{toggle.count}</span>}
    </button>
  );
}

function OwnerBadgedSurfaceIcon({ tab, ownerTab, size }: { tab: Tab; ownerTab: Tab; size: number }) {
  const owner = useTabProvider(ownerTab);
  return (
    <span data-testid="tab-surface-owner-badge" className="sidebar-surface-badged-icon">
      <SurfaceIcon data-testid="tab-surface-icon" backing={surfaceBacking(tab)} size={size} />
      {owner && (
        <ProviderGlyph
          iconSvg={owner.iconSvg}
          iconColor={owner.iconColor}
          iconHint={owner.iconHint}
          className="sidebar-surface-badged-icon__owner leading-none"
          title={owner.displayName}
        />
      )}
    </span>
  );
}

function GroupCollapseChevron({
  touchMode,
  collapsed,
  onToggleCollapse,
}: {
  touchMode: boolean;
  collapsed: boolean;
  onToggleCollapse?: () => void;
}) {
  return (
    <SidebarDisclosure
      data-testid="group-collapse-toggle"
      data-collapsed={collapsed ? "true" : "false"}
      onClick={(e) => {
        e.stopPropagation();
        onToggleCollapse?.();
      }}
      touchMode={touchMode}
      className="shrink-0"
      title={collapsed ? t("Expand orchestration") : t("Collapse orchestration")}
      expanded={!collapsed}
    />
  );
}

function TabBackgroundActivity({ label }: { label: string }) {
  return (
    <span
      data-testid="tab-background-activity"
      role="img"
      aria-label={label}
      title={label}
      className="inline-flex items-center shrink-0 text-[var(--ct-muted-fg)]"
    >
      <SquareTerminal size={12} aria-hidden="true" />
    </span>
  );
}

/** Set under the General section header, which already says what its General rows are. */
export const GeneralListContext = createContext(false);

function TabSubline({ role, roleTestIdKey, generalAgent, local = false }: { role: string | null; roleTestIdKey?: string | null; generalAgent: boolean; local?: boolean }) {
  if (!role) return null;
  return (
    <span data-testid="tab-subline" className="flex min-w-0 items-center gap-1 truncate text-[10px] leading-3 text-[var(--ct-muted-fg)]">
      {generalAgent
        // This machine's General reads as its role, in the role-label blue; a remote General names its machine.
        ? <span className={`min-w-0 truncate ${local ? "text-[var(--ct-accent)]" : ""}`} data-testid="general-agent-subtitle">{role}</span>
        : <span><RoleBadge label={role} testIdKey={roleTestIdKey} /></span>}
    </span>
  );
}

/** A machine handle such as `curator:pl_0i8g3c` is an internal id, not a description a person can read. */
const MACHINE_HANDLE = /^[a-z][a-z0-9_-]*:[a-z0-9]+_[a-z0-9]+$/i;

function TabDescriptionSubtitle({ description }: { description: string | null }) {
  const text = description?.trim() ?? "";
  if (!text || MACHINE_HANDLE.test(text)) return null;
  return (
    <span
      data-testid="tab-description-subtitle"
      className="block truncate text-[10px] leading-3 text-[var(--ct-muted-fg)] opacity-70"
    >
      {text}
    </span>
  );
}

const DETACHED_FOCUS: FocusedTabSource = { subscribe: () => () => {}, read: () => null };

function useFocusedTabSource(): FocusedTabSource {
  const store = useContext(MuxStateStoreContext);
  return useMemo(() => store
    ? { subscribe: store.subscribeFocusedTab ?? store.subscribe, read: () => store.getState()?.focused_tab_id ?? null }
    : DETACHED_FOCUS, [store]);
}

function TabItemInner({
  isActive: propIsActive,
  onClick,
  onClose,
  canClose,
  workspaceId,
  hasAgent,
  status,
  attention,
  onRename: _onRename,
  tab: rowTab,
  orchestrators,
  isAppearing,
  isClosing,
  touchMode = false,
  uiFontScale,
  activity,
  reportCount = 0,
  groupCollapsible = false,
  collapsed = false,
  onToggleCollapse,
  collapsedSummary,
  ownerTitle = null,
  variant,
  insetPx,
  ownerBadgeTab = null,
  attachmentToggle = null,
  checklistToggle = null,
  observedMachine = null,
  readOnly = false,
}: TabItemProps) {
  const tab = useLiveRowTab(rowTab);
  const focusSource = useFocusedTabSource();
  const muxActions = useContext(MultiplexerActionsContext);
  const tabWindowSummary = useTabItemWindowSummary(tab.id, focusSource);
  const tabWindowMode = tabWindowSummary.mode;
  const isActive = tabWindowSummary.focusedWindowed
    ? tabWindowSummary.focused
    : tabWindowMode === "floating" || tabWindowMode === "docked"
      ? false
      : propIsActive;
  const tabDockedIndex = tabWindowSummary.dockedIndex;
  const tabDockedCount = tabWindowSummary.dockedCount;
  const machineFilter = useSidebarMachineFilter();
  const wholeTeam = useContext(SidebarWholeTeam);
  const wholeWorkspace = useContext(SidebarWholeWorkspace);
  const inGeneralList = useContext(GeneralListContext);
  const lock = useTabLock(tab);
  const activate = () => {
    if (observedMachine?.cached || observedMachine?.availability === "offline") {
      publishNotice(remoteChatOpenNotice(tab.id, observedMachine.availability === "offline" ? "offline" : "cached"));
      return;
    }
    if (!openLockedPlans(lock)) onClick();
  };
  const attachment = variant === "attachment";
  // A surface chip takes each agent call as a drop into its icon.
  const inflow = useInflowPass(attachment ? tab.id : null);
  // Unified identity for agent (agent_type) AND chatBackend shell (backing.plugin_id)
  // tabs — drives the icon, tooltip, and (for shells) the model badge.
  const provider = useTabProvider(tab);
  const descriptor = useAgentDescriptor(tab.agent_type);
  const showAccountControls = Boolean(descriptor?.accounts && !tab.remote_peer_id && !observedMachine);
  const [accounts, setAccounts] = useState<TabAccountsView | undefined>(undefined);
  const updateAccounts = useCallback((next: TabAccountsView | undefined) => {
    setAccounts((prev) => (sameTabAccounts(prev, next) ? prev : next));
  }, []);
  const accountBadge = showAccountControls && accounts
    ? tabAccountIndicator(accounts.snapshot, accounts.currentAccountId)
    : null;
  const providerName = provider?.displayName || t("Agent");
  const restoreFailure = restoreFailurePresentation(
    {
      bootStage: tab.boot_stage,
      agentType: tab.agent_type,
      protectedTab: tab.protected === true,
    },
    activeBootFailureReason(tab),
    false,
  );
  // The first-run marker lives in the description field; it is an internal flag, not text to show.
  const description = isFirstRunGeneralTab(tab)
    ? (observedMachine || tab.remote_peer_id ? null : t("Choose your General Agent"))
    : tab.description ?? null;
  const canonicalTitle = displayTitleForTab(tab);
  // Under its owner a surface needs no owner prefix ("Browser", not "Lumiere's Browser"); elsewhere it keeps it.
  const rowTitle = tabRowLabel(tab, canonicalTitle, attachment ? null : ownerTitle);
  const displayTitle = hasAgent ? rowTitle.replace(/^[✻✳✴✵✶✷✸✹✺✻✼✽✾✿❀❁❂❃❇❈❉❊❋*]\s*/u, "") : rowTitle;
  const isGeneralAgent = isGeneralAgentTab(tab);
  const utilityShell = isUtilityShell(tab);
  const tabState = tabActivity(tab, status);
  const shellRunning = utilityShell && tabState.active;
  const accessibleTitle = utilityShell ? `${shellPurposeLabel(tab.purpose)}, ${displayTitle}` : displayTitle;
  const roleShield = restoreFailure.showIdentityBadges
    ? roleShieldLabel(tab)
    : null;
  const managedBy = managedTabPresentation(tab.managed).label ?? managedByLabel(tab);
  const remote = useRemoteTabPresentation(tab, tabState, observedMachine);
  const remoteStateLabel = remote?.unavailable;
  const machine = remote?.name;
  const listedGeneral = inGeneralList && isGeneralAgent && !wholeTeam;
  const remoteLabel = remote ? `${displayTitle}, ${remote.label}` : null;
  const accessibleRowLabel = remoteLabel ?? accessibleTitle;
  const showActivityMarkers = !remoteStateLabel;
  const rowAttention = attention ?? tabAttention(tab, status, [], isActive);
  const backgroundLabel = hasAgent && showActivityMarkers ? idleBackgroundLabel(tabState) : null;
  const backgroundActive = Boolean(backgroundLabel);
  // A Team worker reads as name and role label; its description stays in the row's tooltip.
  const labelledWorker = tab.role === "Worker" && Boolean(tab.role_label?.trim());
  const offlineMember = Boolean(tab.remote_team_member) && remote?.connection === "offline";
  const activityDescription = offlineMember
    ? [t("Offline"), description?.trim()].filter(Boolean).join(" · ")
    : hasAgent && tabState.phase === "compacting"
    ? tabState.label
    : backgroundLabel
      ? t("Idle · {label}", { label: backgroundLabel })
      : labelledWorker ? null : description;
  const rowText = tabRowText({ title: displayTitle, description: activityDescription && MACHINE_HANDLE.test(activityDescription.trim()) ? null : activityDescription, typeLabel: listedGeneral ? (remote ? machine ?? null : t("General agent")) : roleShield });
  const isSubTab =
    !anchorsTeam(tab) && (Boolean(tab.parent_tab_id) || (tab.depth ?? 0) > 0);
  const [editing, setEditing] = useState(false);
  const [editName, setEditName] = useState(canonicalTitle);
  const tabRef = useRef<HTMLDivElement>(null);
  const selectedRowRef = useSidebarSelectedRow(tab.id, rowText.title, isActive, tabRef, tab);
  const tabText = attachment
    ? pickUiFontScaleValue(uiFontScale, ["text-[10px]", "text-[10.5px]", "text-xs", "text-sm"])
    : pickUiFontScaleValue(uiFontScale, ["text-[11px]", "text-xs", "text-sm", "text-base"]);
  const tabTouchText = pickUiFontScaleValue(uiFontScale, ["text-[13px]", "text-[14px]", "text-[15px]", "text-base"]);

  const [closePhase, setClosePhase] = useState<0 | 1 | 2>(0);
  const prewarmHoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearPrewarmHover = () => {
    if (prewarmHoverTimer.current !== null) {
      clearTimeout(prewarmHoverTimer.current);
      prewarmHoverTimer.current = null;
    }
  };
  useEffect(() => clearPrewarmHover, []);
  useEffect(() => {
    if (isActive) clearPrewarmHover();
  }, [isActive]);
  const canPrewarmIntent = !isActive && !readOnly && !observedMachine?.cached;
  const schedulePrewarmHover = () => {
    if (!canPrewarmIntent) return;
    clearPrewarmHover();
    prewarmHoverTimer.current = setTimeout(() => {
      prewarmHoverTimer.current = null;
      requestTabPrewarm(tab.id);
    }, TAB_PREWARM_HOVER_DWELL_MS);
  };
  useEffect(() => {
    if (isClosing && closePhase === 0) {
      setClosePhase(1); // Phase 1: visual exit
      const timer = setTimeout(() => setClosePhase(2), 150); // Phase 2: height collapse
      return () => clearTimeout(timer);
    }
  }, [isClosing, closePhase]);

  const { openProviderSwitch, providerSwitchDialog } = useProviderSwitchDialog(tab);
  const pluginTabMenu = usePluginTabMenu();
  const telegramThread = useTelegramThreadMenu(tab.id, !readOnly && !tab.remote_peer_id);
  const observedPeerId = observedMachine?.peerId;
  const observedName = remote?.name;
  const liveTranscript = useLiveTranscriptHost();
  const canOpenLiveTranscript = Boolean(liveTranscript && !readOnly && directTranscriptAvailable());
  const standardMenu = useMemo(() => buildTabMenu({
    tab: readOnly && observedPeerId && !tab.remote_peer_id
      ? { ...tab, remote_peer_id: observedPeerId, remote_peer_name: observedName }
      : tab,
    surface: "sidebar",
    lock,
    status: tabState.status,
    descriptor,
    descriptors: listAgentDescriptors(),
    activity: activity ?? null,
    orchestrators,
    canRename: true,
    canClose,
    canOpenLiveTranscript,
    pluginTabMenu,
    telegramThread: telegramThread.state,
    window: readOnly
      ? undefined
      : {
          mode: tabWindowMode,
          dockedIndex: tabDockedIndex >= 0 ? tabDockedIndex : undefined,
          dockedCount: tabDockedCount,
          splitBlock: splitCapBlock(tabSurface(tab.id)),
        },
  }), [activity, canOpenLiveTranscript, canClose, descriptor, lock, observedName, observedPeerId, orchestrators, pluginTabMenu, readOnly, tabDockedCount, tabDockedIndex, tabState.status, tab, tabWindowMode, telegramThread.state]);

  // Only an observed peer row closes on the peer; an attached remote row keeps its shared close even offline.
  const remoteClose = remote && readOnly
    ? remoteTabCloseAction({
        isProtected: tab.protected === true,
        availability: observedMachine?.availability,
        remoteUnavailableReason: remoteStateLabel,
      })
    : null;

  const menuEntries = remote && remoteClose?.disabled && remoteClose.reason
    ? unavailableTabMenu(standardMenu, remoteClose.reason, { allowClose: false })
    : readOnly
      ? unavailableTabMenu(standardMenu, t("Open this tab to use its actions."), {
          allowClose: true,
          allowIds: remote ? remoteObservedTabAllowedMenuIds(!remoteClose?.disabled) : undefined,
        })
      : standardMenu;

  const runMenuAction = (action: TabMenuAction) => {
    if (action.type === "close" && remoteClose?.disabled) return;
    if (action.type === "openLiveTranscript") {
      onClick();
      liveTranscript?.open(tab.id);
      return;
    }
    performTabMenuAction(tab.id, action, {
      sessionBindingNonce: tab.session_binding_nonce,
      switchProvider: openProviderSwitch,
      rename: () => { setEditName(canonicalTitle); setEditing(true); },
      close: onClose,
      floatTab: () => floatWorkspaceTab(tab.id, workspaceId),
      dockRight: () => dockWorkspaceTabRight(tab.id, workspaceId),
      returnToFull: () => {
        returnWorkspaceTabToFull(tab.id, workspaceId);
        onClick();
      },
      moveDocked: (direction) => moveDockedWorkspaceTab(tab.id, direction),
      split: (edge) => splitBesideMainIfRoom(tabSurface(tab.id), workspaceId, edge),
    }).catch((error) => {
      if ((action.type !== "compact" && action.type !== "sleep") || !muxActions) { console.warn("Tab action failed:", error); return; }
      // i18n-ignore: matched by describeError.ts and translated via KNOWN_OPERATIONS
      const operation = action.type === "sleep" ? "putting this tab to sleep" : "compacting this conversation";
      const description = describeError(error, { operation });
      createNoticePublisher({ upsertToast: muxActions.upsertToast })({ kind: "toast", id: `tab-${action.type}-failure-${tab.id}`,
        title: description.title, detail: description.cause, severity: "Warning", tabId: tab.id, workspaceId });
    });
  };

  const tabMenu = menuEntries.length > 0 || remote ? (
    <TabMenu
      tab={readOnly ? undefined : tab}
      accounts={accounts ?? null}
      entries={menuEntries}
      onAction={runMenuAction}
      onOpenChange={(open) => {
        if (open && !readOnly) telegramThread.refresh();
      }}
      contextMenuTargetRef={tabRef}
      className={touchMode ? remote ? "shrink-0" : "sr-only" : "sidebar-tab-kebab"}
      provenance={remote && <RemoteMachineSummary machine={remote} />}
      trigger={<RowMenuButton label={t("Tab actions")} touchMode={touchMode} />}
    />
  ) : null;

  const iconStatusLabel = tabState.label || backgroundLabel;
  const ptyPrompt = usePtyStartupPromptState(tab.id);
  const ptyPromptBadge = ptyPromptStatusBadge(ptyPrompt);
  const harnessIcon = provider ? (
            <ProviderGlyph
              iconSvg={provider.iconSvg} fallbackIconSvg={provider.fallbackIconSvg}
              iconColor={provider.iconColor}
              iconHint={provider.iconHint}
              className={`leading-none ${touchMode ? "text-[15px]" : isSubTab ? "text-[10px]" : "text-[12px]"}`}
              title={remote ? undefined : iconStatusLabel ? `${providerName} · ${iconStatusLabel}` : providerName}
              ariaLabel={remote ? providerName : undefined}
            />
          ) : surfaceBacking(tab) ? (
            ownerBadgeTab ? (
              <OwnerBadgedSurfaceIcon tab={tab} ownerTab={ownerBadgeTab} size={touchMode ? 14 : 11} />
            ) : (
              <SurfaceIcon data-testid="tab-surface-icon" backing={surfaceBacking(tab)} size={touchMode ? 15 : isSubTab ? 11 : 13} />
            )
          ) : tab.tab_type === "Choice" ? (
            <ChoiceIcon className={`${touchMode ? "scale-110" : isSubTab ? "scale-90" : ""}`} />
          ) : (
            utilityShell ? <ShellPurposeIcon purpose={tab.purpose} icon={tab.icon} running={shellRunning} /> : <TerminalIcon className={`${touchMode ? "scale-110" : isSubTab ? "scale-90" : ""}`} />
          );

  const animClass = isClosing
    ? closePhase === 2
      ? "sidebar-tab-closing-2"
      : "sidebar-tab-closing-1"
    : isAppearing
      ? "sidebar-tab-appear"
      : "";

  const keepActiveRemoteGeneral = inGeneralList && !wholeTeam && Boolean(remote) && isActive && typeof machineFilter !== "object";

  return (
    <div
      ref={selectedRowRef}
      hidden={!wholeWorkspace && !wholeTeam && !keepActiveRemoteGeneral && !matchesSidebarMachine(machineFilter, remote?.peerId)}
      role="group"
      aria-label={accessibleRowLabel}
      data-testid="tab-item"
      data-tab-id={tab.id}
      data-tab-activity={tabState.kind}
      data-background-work={backgroundActive ? "true" : undefined}
      data-entering={isAppearing && !isClosing ? "true" : undefined}
      data-tab-no-task-bubble="true"
      title={[displayTitle, provider?.displayName, description].filter(Boolean).join("\n")}
      data-variant={variant}
      data-inflow={inflow}
      style={insetPx != null ? { paddingLeft: insetPx } : undefined}
      className={`
        sidebar-tab group flex items-center justify-between cursor-pointer transition-colors relative
        ${touchMode ? "sidebar-tab-touch" : ""}
        ${attachment ? "sidebar-tab--attachment" : ""}
        ${touchMode ? (attachment ? "min-h-9 pl-5 pr-2 py-1" : "min-h-11 pl-5 pr-2 py-2") : attachment ? "pl-4 pr-4 py-0.5" : "pl-4 pr-4 py-1.5"}
        ${animClass}
        ${isActive || editing ? "text-[var(--ct-fg)]" : "sidebar-tab-dimmed"}
      `}
    >
      {isActive && <ActiveTabPill />}
      {editing && (
        <div className="flex flex-1 items-center min-w-0 relative z-[1]">
          <input
            autoFocus
            aria-label={t("Rename tab {title}", { title: canonicalTitle })}
            value={editName}
            onChange={(e) => setEditName(e.target.value)}
            onClick={(e) => e.stopPropagation()}
            onBlur={() => {
              const trimmed = editName.trim();
              setEditing(false);
              if (trimmed && trimmed !== canonicalTitle && _onRename) _onRename(trimmed);
            }}
            onKeyDown={(e) => {
              if (e.key !== "Enter" && e.key !== "Escape") return;
              e.preventDefault();
              e.stopPropagation();
              if (e.key === "Enter") {
                (e.target as HTMLInputElement).blur();
              } else {
                setEditName(canonicalTitle);
                setEditing(false);
              }
            }}
            className={`${tabText} ct-input ct-input--compact bg-[var(--ct-bg)] text-[var(--ct-fg)] border border-[var(--ct-border)] rounded px-1 py-0 w-full outline-none`}
          />
        </div>
      )}
      {groupCollapsible && (
        <GroupCollapseChevron
          touchMode={touchMode}
          collapsed={collapsed}
          onToggleCollapse={onToggleCollapse}
        />
      )}
      {!editing && <button
        type="button"
        data-first-run-allowed={isFirstRunGeneralTab(tab) || undefined}
        data-first-run-home={isFirstRunGeneralTab(tab) || undefined}
        aria-disabled={isFirstRunGeneralTab(tab) ? false : undefined}
        aria-label={`${remoteLabel ?? (isGeneralAgent ? accessibleTitle : t("Open tab {title}", { title: accessibleTitle }))}${managedBy ? `, ${managedBy}` : ""}${restoreFailure.showFailureBadge ? `, ${t("launch failed")}` : ""}`}
        aria-description={isGeneralAgent ? t("General Agent") : undefined}
        aria-current={isActive ? "page" : undefined}
        onClick={activate}
        onPointerEnter={schedulePrewarmHover}
        onPointerLeave={clearPrewarmHover}
        onFocus={() => { if (canPrewarmIntent) requestTabPrewarm(tab.id); }}
        className={`sidebar-tab-activation flex flex-1 items-center min-w-0 relative z-[1] border-0 bg-transparent p-0 text-left text-inherit font-inherit cursor-pointer ${touchMode ? "gap-2.5" : "gap-2"}`}
      >
      <div className={`sidebar-tab-body flex-1 min-w-0 ${touchMode ? "gap-x-2.5" : "gap-x-2"}`}>
        <span data-testid="tab-tab-icon" title={remote ? "" : undefined} className={`sidebar-tab-body__icon relative leading-none ${lockedDimClass(lock)}`}>
          {remote ? <RemoteTabIcon machine={remote}>
            {harnessIcon}
            {!restoreFailure.showFailureBadge && <TabAttentionMark title={accessibleTitle} attention={rowAttention} active={isActive} remote />}
          </RemoteTabIcon> : <>
            {harnessIcon}
            {!restoreFailure.showFailureBadge && <TabAttentionMark title={accessibleTitle} attention={rowAttention} active={isActive} />}
          </>}
          {restoreFailure.showFailureBadge && (
            <span
              role="img"
              aria-label={t("{title} launch failed", { title: accessibleTitle })}
              title="Launch failed"
              data-testid="tab-launch-failure-badge"
              className="tab-attention-mark"
              data-kind="failure"
            />
          )}
        </span>
        <span className="sidebar-tab-body__title flex min-w-0 items-center gap-1.5">
          <span
            data-testid="tab-title"
            className={`${touchMode && !attachment ? tabTouchText : tabText} block truncate min-w-0 ${remoteStateLabel ? "text-[var(--ct-fg)]/60" : attachment && !isActive ? "text-[var(--ct-muted-fg)]" : "text-[var(--ct-fg)]"} ${isActive ? "font-semibold" : ""} ${lockedDimClass(lock)}`}
            onDoubleClick={(e) => {
              if ((readOnly && (!remote || remoteClose?.disabled || !_onRename)) || tab?.protected) return;
              e.stopPropagation();
              setEditName(canonicalTitle);
              setEditing(true);
            }}
          >
            {rowText.title}
          </span>
          {showActivityMarkers && !ptyPromptBadge && <TabAttentionMark title={accessibleTitle} attention={rowAttention} active={isActive} placement="title" remote={Boolean(remote)} />}
          {showActivityMarkers && !ptyPromptBadge && hasAgent && (
            tabState.active
              ? <WorkingIndicator active rhythm={tabState.phase} label={tabState.label} testId="tab-working-activity" />
              : backgroundLabel && <TabBackgroundActivity label={backgroundLabel} />
          )}
          {showActivityMarkers && !ptyPromptBadge && shellRunning && (
            <WorkingIndicator active rhythm={tabState.phase} label={t("{title} working", { title: displayTitle })} testId="tab-working-activity" />
          )}
        </span>
        <span className={`sidebar-tab-body__trailing ${touchMode ? "gap-2.5" : "gap-2"}`}>
          <LockBadge view={lock} />
          {tab?.connected_services?.includes("telegram") && (
            <span
              role="img"
              aria-label={t("{title} is connected to Telegram", { title: accessibleTitle })}
              className="shrink-0 text-[var(--ct-muted-fg)]/50"
            >
              <TelegramIcon />
            </span>
          )}
          {reportCount > 0 && (
            <span className="inline-flex shrink-0 items-center justify-center min-w-[14px] h-3.5 px-0.5 rounded-full bg-[var(--ct-accent)]/20 text-[var(--ct-accent)] text-[9px] font-bold leading-none">
              {reportCount}
            </span>
          )}
          {accountBadge && descriptor && (
            <AccountAvatar account={accountBadge} size={14} other label={t("Account: {account}", { account: accountIdentity(accountBadge, descriptor.display_name) })} />
          )}
        </span>
        {(!attachment || remote) && (
          <span className="sidebar-tab-body__sub">
            {remote && <RemoteTabMachineGlyph machine={remote} />}
            {collapsed && groupCollapsible && collapsedSummary ? (
              <span data-testid="group-collapsed-summary" className="truncate text-[10px] leading-3 text-[var(--ct-muted-fg)]">
                {collapsedSummary}
              </span>
            ) : ptyPromptBadge ? (
              <span
                data-testid="tab-pty-prompt-status"
                className="inline-flex items-center gap-1.5 truncate text-[11px] leading-3 text-[var(--ct-muted-fg)]"
              >
                <span
                  aria-hidden="true"
                  className="inline-block shrink-0 rounded-full"
                  style={{
                    width: 6,
                    height: 6,
                    background: ptyPromptBadge.kind === "failed" ? "var(--ct-err, #ff7b72)" : "var(--ct-warn, #d29922)",
                  }}
                />
                <span className="truncate">{ptyPromptBadge.label}</span>
              </span>
            ) : !attachment && (rowText.typeLabel || rowText.description?.trim()) ? (
              // Role and description share one line ("Director · Video Studio Orchestrator"), so a row stays two lines tall.
              <span className="sidebar-tab-subline min-w-0">
                <TabSubline role={rowText.typeLabel} roleTestIdKey={roleShieldTestIdKey(tab)} generalAgent={isGeneralAgent} local={!remote} />
                <TabDescriptionSubtitle description={rowText.description} />
              </span>
            ) : remote?.name ? (
              <span
                data-testid="tab-remote-machine-fallback"
                className="truncate text-[10px] leading-3 text-[var(--ct-muted-fg)] opacity-75"
              >
                {remote.name}
              </span>
            ) : null}
          </span>
        )}
      </div>
      </button>}
      {showActivityMarkers && !utilityShell && <span
        className="sr-only"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        aria-label={`${t("{title} tab status {status}", { title: accessibleTitle, status: ptyPromptBadge ? ptyPromptBadge.label : tabState.phase === "compacting" ? tabState.label : t(TAB_STATUS_LABELS[tabState.status]) })}${backgroundLabel && !ptyPromptBadge ? `, ${backgroundLabel}` : ""}`}
      >
        {`${t("{title} tab status {status}", { title: accessibleTitle, status: ptyPromptBadge ? ptyPromptBadge.label : tabState.phase === "compacting" ? tabState.label : t(TAB_STATUS_LABELS[tabState.status]) })}${backgroundLabel && !ptyPromptBadge ? `, ${backgroundLabel}` : ""}`}
      </span>}
      <div className={`shrink-0 relative z-[1] flex items-center justify-end ${touchMode ? "" : `sidebar-tab-end ${tabText}`}`}>
        {checklistToggle && <ChecklistToggleButton toggle={checklistToggle} title={displayTitle} />}
        {attachmentToggle && attachmentToggle.count > 0 && <AttachmentToggleButton toggle={attachmentToggle} />}
        {touchMode && tabMenu}
      </div>
      {!touchMode && tabMenu}
      {showAccountControls && <TabAccountsBridge tab={tab} onChange={updateAccounts} />}
      {providerSwitchDialog}
    </div>
  );
}

function backingPluginId(p: Tab | null | undefined): string | undefined {
  return p?.backing?.kind === "chat_backend" ? p.backing.plugin_id : undefined;
}

/** What a row shows; its click, close and rename handlers stay out because their identity never changes the row. */
export type TabItemState = Omit<TabItemProps, "onClick" | "onClose" | "onRename">;

export function tabItemPropsEqual(prev: TabItemState, next: TabItemState): boolean {
  if (
    prev.isActive !== next.isActive ||
    prev.status !== next.status ||
    prev.attention !== next.attention ||
    prev.canClose !== next.canClose ||
    prev.hasAgent !== next.hasAgent ||
    prev.isAppearing !== next.isAppearing ||
    prev.isClosing !== next.isClosing ||
    prev.touchMode !== next.touchMode ||
    prev.uiFontScale !== next.uiFontScale ||
    prev.index !== next.index ||
    prev.tab.id !== next.tab.id ||
    prev.tab.description !== next.tab.description ||
    prev.groupCollapsible !== next.groupCollapsible ||
    prev.collapsed !== next.collapsed ||
    prev.collapsedSummary !== next.collapsedSummary ||
    prev.ownerTitle !== next.ownerTitle ||
    prev.observedMachine?.peerId !== next.observedMachine?.peerId ||
    prev.observedMachine?.name !== next.observedMachine?.name ||
    prev.observedMachine?.availability !== next.observedMachine?.availability ||
    prev.observedMachine?.cached !== next.observedMachine?.cached ||
    prev.observedMachine?.teamName !== next.observedMachine?.teamName ||
    prev.readOnly !== next.readOnly ||
    prev.variant !== next.variant ||
    prev.insetPx !== next.insetPx ||
    prev.ownerBadgeTab?.id !== next.ownerBadgeTab?.id ||
    prev.ownerBadgeTab?.agent_type !== next.ownerBadgeTab?.agent_type ||
    backingPluginId(prev.ownerBadgeTab) !== backingPluginId(next.ownerBadgeTab) ||
    prev.attachmentToggle?.count !== next.attachmentToggle?.count ||
    prev.attachmentToggle?.collapsed !== next.attachmentToggle?.collapsed ||
    prev.attachmentToggle?.onToggle !== next.attachmentToggle?.onToggle ||
    prev.checklistToggle !== next.checklistToggle ||
    prev.startedBy?.id !== next.startedBy?.id ||
    prev.startedBy?.label !== next.startedBy?.label ||
    prev.onToggleCollapse !== next.onToggleCollapse ||
    prev.reportCount !== next.reportCount
  ) return false;

  // so a non-task tab (both null) and an unchanged indicator skip the re-render.
  const pa = prev.activity;
  const na = next.activity;
  if (!!pa !== !!na) return false;
  if (pa && na && (
    pa.kind !== na.kind ||
    pa.planId !== na.planId ||
    pa.planTitle !== na.planTitle ||
    pa.taskCount !== na.taskCount ||
    pa.planCount !== na.planCount
  )) return false;

  return sameRowTab(prev.tab, next.tab);
}

type TabAccountsView = ReturnType<typeof useTabAccounts>;

function sameTabAccounts(a: TabAccountsView | undefined, b: TabAccountsView | undefined): boolean {
  return a === b || Boolean(
    a && b &&
    a.snapshot === b.snapshot &&
    a.currentAccountId === b.currentAccountId &&
    a.switching === b.switching &&
    a.canVerify === b.canVerify &&
    a.turnActive === b.turnActive &&
    a.blockedReason === b.blockedReason &&
    a.error === b.error &&
    a.transition === b.transition &&
    a.choose === b.choose,
  );
}

// Subscribes to tab accounts inside the stable row tree so descriptor arrival never remounts the activation button.
function TabAccountsBridge({ tab, onChange }: { tab: Tab; onChange: (next: TabAccountsView | undefined) => void }) {
  const accounts = useTabAccounts(tab);
  useLayoutEffect(() => { onChange(accounts); });
  useLayoutEffect(() => () => onChange(undefined), [onChange]);
  return null;
}

export const TabItem = memo(TabItemInner, tabItemPropsEqual);
