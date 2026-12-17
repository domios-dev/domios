import { isReadOnlyTab } from "../../lib/tabInputPolicy";
import {isRemoteTaskTab} from "../../lib/remoteExecution";
import { transcriptWindowKey, useTranscriptWindowSelector } from "./transcriptStore";
import { RecoveryDock, RecoveryScope } from "./recovery/RecoveryScope";
import { SessionResumeRecovery } from "./recovery/SessionResumeRecovery";
import { RestoreStatePanel } from "./RestoreStatePanel";
import { DeferredPresence } from "../shared/DeferredPresence";
import { dockedTabFailure, headerRestoreStageView, restoreActivityVisible, restorePanelOwnsBody, restoreStageView, transcriptLoadingStageView } from "../../lib/restoreStageView";
import { useCurrentTabUiMode } from "../../hooks/useCurrentTabUiMode";
import { getClientTabUiMode, resolveInitialTabUiMode } from "../../lib/clientTabUiMode";
import { tabSessionBound } from "../../lib/tabFailure";
import { hasExitedChatRecipient } from "../../lib/tabActivity";
import { runtimeSessionUnavailable } from "../../lib/agentRuntimeState";
import { useWakeOnOpen } from "./useWakeOnOpen";
import { useRemoteChatStatus } from "../../lib/remoteChatStatus";
import { TerminalTab } from "./TerminalTab";
import { RemoteSetupPending } from "./RemoteSetupPending";
import { useContext, useEffect, useLayoutEffect, useRef } from "react";
import { TransientTabChatContext } from "./transientTabChat";
import { useBodyPainted } from "./useBodyPainted";
import { consumePendingCommand, consumePendingCwd } from "../../lib/pendingCommands";
import { RestoredShell } from "./RestoredShell";
import { TabSessionChat } from "./TabSessionChat";
import { TAB_BAR_CONTROL_H, TabTopBar } from "./TabTopBar";
import { isTabVisible } from "../MemoryPanel/workerFocusStore";
import { useAgentDescriptor } from "../../lib/useAgentDescriptor";
import { FirstRunGeneralPicker, isFirstRunGeneralTab } from "../AgentPicker";
import { useAgentProviders } from "../../hooks/useAgentProviders";
import type {
  ApiConfig,
  Tab,
  ThemeConfig,
  FontConfig,
  TerminalConfigSettings,
} from "../../lib/types";
import { hasUsageTrackingSetting, usageTrackingEnabled, tabUsageSource } from "./usageTracking";
import { configureRemoteTabTransport } from "../../lib/remoteTabTransport";
import { useHeaderTabMenu } from "./useHeaderTabMenu";
import { workspaceAppsSelectionStore } from "../../lib/workspaceApps";
import { surfaceAppIdForTab } from "../Apps/workspaceAppHostModel";
import { SurfaceIcon } from "../Surface/surfaceIcon";
import { displayTitleForTab } from "../../store/multiplexer/tree";
import { FloatingTabCompactHeader, useTabWindowContext } from "./TabWindowChrome";
import { Lock } from "lucide-react";
import { RemoteTaskTab, RemoteTaskUnavailable } from "./RemoteTaskTab";
import { surfaceBacking } from "../../lib/surfaceTab";
import { hasSleepingTranscript } from "../../lib/tabSleep";
import { usePanelInputBoundary } from "./usePanelInputBoundary";
import { useTabLock } from "../billing/useTabLock";
import { LockBadge, LockedOverlay } from "../billing/LockBadge";
import { openLockedPlans } from "../billing/freeLimitGate";

interface TabContentProps {
  tab: Tab | undefined;
  isFocused: boolean;
  onFocusTab: (tabId: string) => void;
  onPtySpawned: (tabId: string, ptyId: string) => void;
  theme: ThemeConfig;
  fontConfig?: FontConfig;
  terminalConfig?: TerminalConfigSettings;
  usageEnabledByProvider?: Record<string, boolean | undefined>;
  api?: ApiConfig;
  workspaceCwd?: string | null;
  workspaceId?: string | null;
  uiFontScale?: number;
  isVisible: boolean;
}

function SurfaceAppTabHandoff({
  tab,
  workspaceId,
  isVisible,
}: {
  tab: Tab;
  workspaceId?: string | null;
  isVisible: boolean;
}) {
  const targetWorkspaceId = workspaceId ?? tab.workspace_id ?? "";
  const appId = surfaceAppIdForTab(tab.id);
  const peerId = tab.remote_peer_id ?? null;
  useEffect(() => {
    if (!isVisible) return;
    if (workspaceAppsSelectionStore.get().activeAppId !== appId) {
      workspaceAppsSelectionStore.openApp(targetWorkspaceId, appId, peerId);
    }
  }, [isVisible, targetWorkspaceId, appId, peerId]);
  return null;
}

export function TabContent({
  tab,
  isFocused,
  onFocusTab,
  onPtySpawned,
  theme,
  fontConfig,
  terminalConfig,
  usageEnabledByProvider,
  workspaceCwd,
  workspaceId = null,
  uiFontScale,
  isVisible,
  api,
}: TabContentProps) {
  const transientChat = useContext(TransientTabChatContext);
  if (tab?.remote_peer_id) configureRemoteTabTransport(api);
  const lock = useTabLock(tab);
  const uiMode = useCurrentTabUiMode(tab?.id);
  const remoteChat = useRemoteChatStatus(tab?.id ?? "", tab?.remote_peer_id);
  const wake = useWakeOnOpen(tab, !remoteChat.state && isVisible && !lock.locked && Boolean(tab && isTabVisible(tab)));
  const providerId = tab?.agent_type ?? (tab?.backing?.kind === "chat_backend" ? tab.backing.plugin_id : null);
  const descriptor = useAgentDescriptor(providerId);
  const { providers, loading, error: providersError } = useAgentProviders();
  const sessionId = tab?.agent_session_id || (tab?.backing?.kind === "chat_backend" ? tab.backing.session_id : null);
  const bindingNonce = tab?.session_binding_nonce ?? null;
  // A boolean selection: streamed rows must not re-render the whole tab chrome.
  const hasCachedTranscript = useTranscriptWindowSelector(transcriptWindowKey(tab?.id ?? "", sessionId ?? null), ({ transcript }) =>
    transcript.authority?.sourceSessionId === sessionId
    && transcript.authority?.sessionBindingNonce === bindingNonce
    && transcript.segments.some(segment => segment.rows.length > 0));
  const restore = restoreStageView(tab ?? {}, wake);
  const bodyRef = useRef<HTMLDivElement>(null);
  const bodyPainted = useBodyPainted(bodyRef, tab?.id ?? "");
  const initialBody = useRef({ tabId: tab?.id, waiting: Boolean(tab?.frozen && !tab.slept_at_ms && (tab.agent_type || tab.backing?.kind === "chat_backend")) });
  if (initialBody.current.tabId !== tab?.id) initialBody.current = {
    tabId: tab?.id, waiting: Boolean(tab?.frozen && !tab.slept_at_ms && (tab.agent_type || tab.backing?.kind === "chat_backend")),
  };
  if (bodyPainted) initialBody.current.waiting = false;
  const headerTabMenu = useHeaderTabMenu(tab, workspaceId, descriptor);
  const launchProfileId = tab?.agent_runtime_config?.launchProfile;
  const usageSource = tabUsageSource(
    providerId,
    tab?.backing?.kind === "chat_backend",
    Boolean(descriptor?.agent_runtime?.usage) || hasUsageTrackingSetting(descriptor?.settings_schema ?? []),
    typeof launchProfileId === "string" ? {id:launchProfileId, limitsSource:descriptor?.agent_runtime?.launchProfiles?.[launchProfileId]?.limitsSource} : undefined,
  );
  const trackingDescriptor = useAgentDescriptor(usageSource?.trackingProvider ?? null);
  useLayoutEffect(() => {
    if (tab?.close_restore?.record_id) {
      consumePendingCommand(tab.id);
      consumePendingCwd(tab.id);
    }
  }, [tab?.id, tab?.close_restore?.record_id]);

  const tabWindow = useTabWindowContext();
  const showCompactWindowHeader = tabWindow !== null && tabWindow.mode !== "full";

  if (!tab) return null;
  if (!isTabVisible(tab)) return null;
  if (lock.locked) return <TabWrapper tabId={tab.id} isVisible={isVisible}>
    <div className="flex h-full flex-col">
      {showCompactWindowHeader && (
        <FloatingTabCompactHeader
          title={displayTitleForTab(tab)}
          icon={<Lock size={16} strokeWidth={1.8} />}
          chrome={tabWindow}
        />
      )}
      <div className="relative min-h-0 flex-1">
        <LockBadge view={lock} />
        <LockedOverlay view={lock} onActivate={() => openLockedPlans(lock)} />
      </div>
    </div>
  </TabWrapper>;
  const sleepingTranscript = (hasSleepingTranscript(tab) || hasCachedTranscript) && restore.phase !== "ready";
  const loadRefused = runtimeSessionUnavailable(tab.agent_runtime_state);
  const chatBacking = tab.backing?.kind === "chat_backend" ? tab.backing : null;
  const isChatBackend = chatBacking !== null || (!tab.pty_id && descriptor?.transport === "chat_backend");
  const chatCapable = hasExitedChatRecipient(tab)
    || (descriptor?.supports_chat_ui ?? Boolean(providerId && getClientTabUiMode(tab.id) === "chat"));
  const chatOwnsStartup = isChatBackend
    || (uiMode ?? resolveInitialTabUiMode(tab.id, { chatCapable })) === "chat";
  const dockedFailure = chatOwnsStartup ? dockedTabFailure(tab, wake) : null;
  const restoreOwnsBody = !chatOwnsStartup && !loadRefused && !dockedFailure && !sleepingTranscript && !hasCachedTranscript && (restorePanelOwnsBody(tab, wake, restore) || initialBody.current.waiting);
  const showRestore = restoreOwnsBody && !bodyPainted;
  const restoreInline = restoreOwnsBody && bodyPainted;
  const restorePanel = <RestoreStatePanel view={initialBody.current.waiting && restore.phase === "ready" ? transcriptLoadingStageView(tab) : restore} />;

  // Never mount the local first-run picker for a remote peer's protected Main tab.
  if (isFirstRunGeneralTab(tab) && tab.remote_peer_id) {
    return (
      <TabWrapper tabId={tab.id} isVisible={isVisible}>
        <RemoteSetupPending machineName={tab.remote_peer_name || "This machine"} />
      </TabWrapper>
    );
  }
  if (isFirstRunGeneralTab(tab)) {
    return (
      <TabWrapper tabId={tab.id} isVisible={isVisible}>
        <div className="flex h-full flex-col">
          {showCompactWindowHeader && (
            <FloatingTabCompactHeader
              title={displayTitleForTab(tab)}
              icon={<SurfaceIcon backing={null} size={16} />}
              chrome={tabWindow}
            />
          )}
          <div className="min-h-0 flex-1">
            <FirstRunGeneralPicker providers={providers} providersLoading={loading} providersError={providersError} home={workspaceId ? { workspaceId, tabId: tab.id } : undefined} />
          </div>
        </div>
      </TabWrapper>
    );
  }

  const surface = surfaceBacking(tab);
  if (surface) {
    return (
      <TabWrapper tabId={tab.id} isVisible={isVisible}>
        <SurfaceAppTabHandoff tab={tab} workspaceId={workspaceId} isVisible={isVisible} />
      </TabWrapper>
    );
  }

  const showSwitch = !isChatBackend && (descriptor?.supports_chat_ui === true || hasExitedChatRecipient(tab));
  const usageVisible = usageSource ? usageTrackingEnabled(
    trackingDescriptor?.settings_schema ?? [],
    usageEnabledByProvider?.[usageSource.trackingProvider],
  ) : false;
  // The catalog id the tab resolved at launch names its upstream group; the
  // live session model can be a bare leaf a group cannot be read from.
  const usageModelId =
    isChatBackend && tab.agent_session_model?.includes("/") ? tab.agent_session_model
      : tab.agent_provider_resolved_model ?? tab.agent_session_model ?? tab.agent_requested_model ?? null;
  const cwd = tab.cwd ?? workspaceCwd ?? null;

  const body = tab.frozen && !chatOwnsStartup && !sleepingTranscript && !bodyPainted && (tab.agent_type || isChatBackend) ? null : tab.close_restore?.stopped ? <RestoredShell tab={tab} /> : chatBacking && descriptor?.remote_task && isRemoteTaskTab(tab, descriptor.remote_task) ? (
    tab.remote_peer_id ? <RemoteTaskUnavailable /> :
    <RemoteTaskTab key={chatBacking.session_id} tabId={tab.id} pluginId={chatBacking.plugin_id} sessionId={chatBacking.session_id} capability={descriptor.remote_task} />
  ) : isChatBackend ? (
    <TabSessionChat tabId={tab.id} api={api} chatBackend uiFontScale={uiFontScale} isVisible={isVisible}
      frozenRestore={tab.frozen ? restore : undefined} />
  ) : (
    <TerminalTab
      key={tab.id}
      wakingTranscript={sleepingTranscript}
      frozenRestore={tab.frozen && chatOwnsStartup ? restore : undefined}
      tabId={tab.id}
      ptyId={tab.pty_id}
      isFocused={isFocused}
      isVisible={isVisible}
      hasSplits={false}
      onFocus={onFocusTab}
      onPtySpawned={onPtySpawned}
      theme={theme}
      fontConfig={fontConfig}
      terminalConfig={terminalConfig}
      uiFontScale={uiFontScale}
      api={api}
    />
  );

  const frozenChatWakeFailure = chatOwnsStartup && Boolean(tab.frozen) && tabSessionBound(tab) && restore.phase === "failed";
  const sessionStatusVisible = !remoteChat.state && !dockedFailure && !loadRefused && isVisible
    && (sleepingTranscript || restoreInline || hasCachedTranscript || frozenChatWakeFailure)
    && (restoreActivityVisible(tab, wake, restore, bodyPainted) || wake.pending || (hasCachedTranscript && !bodyPainted));
  const showSessionFailure = sessionStatusVisible && restore.phase === "failed";
  const headerRestore = sessionStatusVisible && restore.phase !== "failed"
    ? headerRestoreStageView(tab, wake, restore)
    : null;

  return (
    <TabWrapper tabId={tab.id} isVisible={isVisible}>
      <div className="flex h-full w-full flex-col" style={{ ["--ct-tab-top-bar-control-h" as string]: `${TAB_BAR_CONTROL_H}px` }}>
        {!transientChat && <TabTopBar
          tabId={tab.id}
          shellTab={tab}
          cwd={cwd}
          workspaceId={workspaceId}
          showSwitch={showSwitch}
          usageSource={usageSource}
          usageVisible={usageVisible}
          usageModelId={usageModelId}
          usageModelGroups={descriptor?.model_groups}
          isWatcherTab={tab.watcher != null}
          watcherLastStatus={tab.watcher?.last_status ?? null}
          tabMenu={headerTabMenu ?? undefined}
          isActive={isVisible}
          isFocused={isFocused}
          restore={headerRestore}
        />}
        <RecoveryScope key={tab.id}>
        <div className="ct-tab-content-body relative flex min-h-0 flex-1 flex-col" style={{ background: theme.background }}>
          <div ref={bodyRef} className="min-h-0 flex-1" inert={showRestore || undefined} aria-hidden={showRestore || undefined}>{body}</div>
          {!chatOwnsStartup && <DeferredPresence present={showRestore && isVisible} className="absolute inset-0 z-20">{restorePanel}</DeferredPresence>}
          {showSessionFailure && <SessionResumeRecovery tabId={tab.id} tab={tab} workspaceId={workspaceId} reason={restore.detail} readOnly={isReadOnlyTab(tab)} />}
          <RecoveryDock fallback />
        </div>
        </RecoveryScope>
      </div>
    </TabWrapper>
  );
}

interface TabWrapperProps {
  tabId: string;
  isVisible: boolean;
  children: React.ReactNode;
}

function TabWrapper({ tabId, isVisible, children }: TabWrapperProps) {
  const ref = usePanelInputBoundary(isVisible);
  return (
    <div
      ref={ref}
      data-tab-id={tabId}
      inert={!isVisible || undefined}
      aria-hidden={!isVisible || undefined}
      className="w-full h-full relative group/Tab"
      style={{ outline: "none", boxShadow: "none", border: "none", background: "transparent", pointerEvents: isVisible ? undefined : "none" }}
    >
      {children}
    </div>
  );
}
