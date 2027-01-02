import { ReportPresentationScope } from "@codeterm/chat-ui";
import { useTranscriptBlockHost } from "./useTranscriptBlockHost";
import { switchHandoffForTab } from "./useProviderSwitchHold";
import { UndeliveredHistory, useUndeliveredHistory } from "./UndeliveredHistory";
import { tabProviderPlainName } from "../../lib/tabProvider";
import { getLocale, t } from "../../i18n";
import { createChatErrorNotice, type ChatErrorIssue } from "./chatErrorNotice";
import { accountRecheckBinding } from "./prewriteAuthRefusal";
import { DEV_BUILD } from "../../lib/devBuild";
import { useProviderPromptLifecycle } from "./useProviderPromptLifecycle";
import { tabActivity } from "../../lib/tabActivity";
import { isGeneralAgent } from "../../lib/roleKind";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import { useChatTabNameResolver, useChatTabNameStore } from "./useChatTabNameResolver";
import { accountNoticeRows } from "./accountNoticeRows";
import { isConciergeTab, isInputBlockedTab } from "../../lib/tabInputPolicy";
import { ConciergeChatHint } from "../Neighbors/ConciergeChatHint";
import { ChatComposerSurface } from "./ChatComposerSurface";
import { ChatWallpaperBackdrop } from "./ChatWallpaperBackdrop";
import { useTabLock } from "../billing/useTabLock";
import { ChildTranscriptScope } from "./ChildTranscriptScope";
import { chatLayoutTokens } from "./chatLayoutTokens";
import { RuntimeQuestionCard } from "./RuntimeQuestionCard";
import { ChatColumn } from "./ChatColumn";
import { heldMessagesForLaunch } from "./chatSetupModel";
import { transientChatRows, TransientTabChatContext, useTransientChatSend } from "./transientTabChat";
import { useSessionIntent } from "./useComposerPresentation";
import { ChatTranscriptNotices, isClosedChatReadOnly } from "./ChatTranscriptNotices";
import { useRemoteChatNotice } from "./useRemoteChatNotice";
import { remoteViewerOfflineNotice } from "./remoteViewerStatus";
import { RuntimeLoginActions, runtimeSignInRequired } from "./RuntimeLoginActions";
import { RecoveryContext, RecoveryDock, RecoveryScope } from "./recovery/RecoveryScope";
import { FrontendCrashBoundary } from "../FrontendCrashBoundary";
import { ChatTabRecovery } from "./ChatTabRecovery";
import { AccountRuntimeLoginActions } from "./AccountRuntimeLoginActions";
import { AccountTransitionActions } from "./AccountTransitionActions";
import { effectiveRestoreState, runtimeAuthBlockedAfterSignIn, runtimeAuthBlockedSummary, runtimeResponseDeadlinePending, runtimeSessionUnavailable, runtimeStatusPresentation } from "../../lib/agentRuntimeState";
import { useAgentRuntimeState } from "./useAgentRuntimeState";
import { liveRuntimePrompt, manualPendingPrompt, isPromptClosed, promptAnswerError, promptMessagePart } from "../../lib/promptAnswers";
import type { RespondPrompt } from "./QuestionElicitationDock";
import { usePromptResponder, type AskedPrompt } from "./usePromptResponder";
import { ThreadRevertConfirmation } from "./ThreadRevertConfirmation";
import { forkableTurnEnds, validateMessageForkRequest } from "./messageForkModel";
import { AskRow, OutboundReportRow, type ChatTranscriptRowContext } from "./ChatTranscriptRow";
import { MountedChatRows } from "./MountedChatRows";
import { composerRunningTool, projectChatTranscriptActivity } from "./chatTranscriptActivity";
import { latestFailedToolCallId as findLatestFailedToolCallId, latestTurnStopNoticeId, submitTurnContinuation, submitUserText } from "./chatTurnTail";
import { CompactToolRowsProvider, LocalArtifactScope } from "@codeterm/chat-ui";
import { createDocumentInventory } from "./chatDocuments";
import { type MountedEnrichRange } from "./chatViewportEnrichment";
import { useCoalescedAfterPaint, useCoalescedIdleWork, useStableEqualMap, useStableEqualSet } from "./chatCoalescedWork";
import { chatDocumentsStore } from "./chatDocumentsStore";
import { chatChangesStore } from "./chatChangesStore";
import { memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { invoke } from "../../lib/bridge";
import { chatDaySeparators, chatLocalDay, isUndatedTranscriptRow, messageRowTime, isSessionIntentOnlyMessage } from "@codeterm/chat-ui";
import { ChatBlockActivityProvider, ChatBlockHostProvider, PluginNameProvider, TabNameProvider } from "@codeterm/chat-ui";
import type { InteractiveAnswerHandler } from "@codeterm/chat-ui";
import { AgentIcon } from "../AgentIcon";
import { useMultiplexer, useMuxSelector } from "../../store/multiplexer/hooks";
import { setPendingCommand } from "../../lib/pendingCommands";
import {
  tabAgentTypesEqual,
  tabFieldsEqual,
  tabTitleMapEqual,
  workspacesEqualExceptActiveTab,
  selectTab,
  selectTabAgentTypes,
  selectTabAsks,
  selectTabTitleMap,
  selectTabCommunicationNameMap,
  selectWorkspaces,
  tabAsksEqual,
} from "../../store/multiplexer/selectors";
import { useTabProvider, useShellSessionModel } from "../../lib/useTabProvider";
import { getAgentDescriptor } from "../../lib/agentDescriptorCache";
import { resolveModelDisplayName } from "../../lib/agentModelName";
import { formatModelBadge } from "../../lib/formatModelBadge";
import { declaredModelLabel, runtimeStatusLineIdentity, statusLineModelName, withRetiredModel } from "./statusLinePickerModel";
import { usePlanIndexOptional } from "../Canvas/PlansProvider";
import { usePlanTargetNavigation } from "../Canvas/teamViewNavigation";
import { useTouchOptimizedUi } from "../../hooks/useTouchOptimizedUi";
import { useTabUnloadPin } from "../../hooks/terminal/tabUnloadPins";
import type { ApiConfig, PendingPrompt } from "../../lib/types";
import { ChatComposer } from "./ChatComposer";
import { ComposerApprovalDock } from "./ComposerApprovalDock";
import { mergeRuntimePromptDetail } from "./composerModels";
import { ManagedTabBar } from "./ManagedTabBar";
import { managedTabPresentation } from "../../lib/managedTab";
import { ChatHistoryTopSentinel, isAutoFillLoadSource, type ChatHistoryLoadSource } from "./ChatHistoryTopSentinel";
import { PendingPromptCard } from "./PendingPromptCard";
import { agentIdentity, AgentStateIndicator } from "./AgentStateIndicator";
import { ComposerToolbarProvider } from "./composerToolbar";
import { TabStatusLineModelPicker } from "./StatusLineModelPicker";
import { useTabActivity } from "../../lib/useTabActivity";
import { ChatTurnTailProvider } from "./useChatTurnTail";
import { useAttachments } from "./useAttachments";
import { useChatSession, isCodeTermFrontendTestMode, paintTailSignature } from "./useChatSession";
import { topRowVersion } from "./chatPagingModel";
import { useChatWorkspace } from "./useChatWorkspace";
import { chatProjectionMonitor, chatResponsivenessTrace } from "./chatProjectionDiagnostics";
import { ChatModelBubble } from "../Extensions/ChatModelBubble";
import { ChatPresetBubble } from "../Extensions/ChatPresetBubble";
import { OriginProviderAvatar, OriginPluginAvatar } from "./ChatOriginAvatar";
import { getPluginProviderMeta, pluginProviderMetaVersion, subscribePluginProviderMeta } from "../../lib/pluginProviderMeta";
import { usePluginDisplayNameResolver } from "../../hooks/usePluginProviderMeta";
import type { ChatOrigin } from "../../lib/chatPrefixes";
import { openChatAutomationJob } from "../../lib/peerCrons";
import { WatcherReadOnlyBar } from "./WatcherReadOnlyBar";
import { ChatScrollToLatestButton } from "./ScrollToLatestButton";
import { ChatSetupState, chatSetupView } from "./ChatSetupState";
import { usePlanRefResolver } from "./usePlanRefResolver";
import { createVisiblePlanRefs } from "./visiblePlanRefs";
import { chatPlanRefView } from "./chatPlanRef";
import { useChatLayoutInsets } from "./useChatLayoutInsets";
import { ChatHighlightBudgetProvider, ownerStopEchoIds } from "@codeterm/chat-ui";
import { useMountedChatWindow } from "./useMountedChatWindow";
import { useChatScrollRestore } from "./useChatScrollRestore";
import { useChatScroll } from "./useChatScroll";
import { resolveTabNavigationTarget } from "./tabNavigation";
import { useMeshPeerNameResolver } from "./useMeshPeerNameResolver";
import { useOutboundReportRows, useOutboundReportOwnership } from "./useOutboundReportRows";
import { anchorUnplacedReportRows } from "./outboundReportRows";
import { AccountContinuationNoticeCard } from "./AccountContinuationNoticeCard";
import { CHAT_BODY_NONE, chatBodyView, chatChannelLoadingRow, chatRailsVisible, chatRowsPartial, chatRowVisible, placeChatRails, preSnapshotDeliverySends, setupFlowsInLog } from "./chatBodyVisibility";
import { chatSessionId, hasExitedChatRecipient, lazyFirstTurnComposerIsLive } from "../../lib/tabActivity";
import { firstTurnLocalSends, sendsOfCurrentAttempt } from "./firstTurnLocalRows";
import { dockedTabFailure, type RestoreStageView } from "../../lib/restoreStageView";
import { chatEntryTimeMs, normalizeEpochMs } from "./outboundReportPlacement";
import { useChatMessageReveal } from "./useChatMessageReveal";
import { useSessionBindingSurface } from "./useSessionBindingSurface";
import { BlueprintChatCards } from "./BlueprintChatCards";
import { useTabChatBlockHost } from "./pinnedBlocks";
import { interruptAgentArgs } from "../../lib/agentInterrupt";
import { useStopSettlement, type StopReceipt } from "./useStopSettlement";
import { useTabChoiceHost } from "./useTabChoiceHost";
import { useTabAppEmbedHost } from "./useTabAppEmbedHost";
import { ChatMessageRow } from "./ChatMessageRow";
import { awaitsTranscriptEcho, isWaitingSend, undeliveredSends } from "./chatDeliveryModel";
import { persistLocalChatSendDismissal, useChatSendSnapshot } from "./chatSendStore";
import { useChatSendRetry } from "./useChatSendRetry";
import { composerSendFeedback } from "./composerQueueModel";
import { ComposerQueueTray, useQueuePresentation } from "./ComposerQueueTray";
import { ChatAttachmentDropOverlay } from "./ChatAttachmentDropOverlay";
import { deleteTrackedChatMessage } from "./chatSendStatus";
import { useDsTasksExpander } from "./dsTasks/useDsTasksExpander";
import { MessageSelectionBar } from "./MessageSelectionBar";
import { useChatMessageSelection } from "./useChatMessageSelection";
import { streamingMessageId } from "./streamingMessage";
import { requestChatMessageReveal } from "../../lib/chatMessageReveal";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import { useRemoteViewerConnection, type RemoteViewerConnection } from "./useRemoteViewerConnection";
import { webRequestContext } from "../../lib/webApi";
import { PtyChatMidSessionCard, PtyChatReceipt, usePtyChatComposerPlaceholder, type PtyChatActions } from "./PtyPromptCard";
interface Props {
  inputStatus?: ReactNode;
  frozenRestore?: RestoreStageView;
  tabId: string;
  api?: ApiConfig;
  onError?: (msg: string) => void;
  onOpenTerminalFallback?: () => void;
  ptyActions?: PtyChatActions;
  uiFontScale?: number;
  isVisible?: boolean;
  sessionActive?: boolean;
  /** Tab is backed by a plugin chatBackend (no PTY). Sends route through the
   *  tab send seam, and PTY-only affordances (terminal fallback, screen poll)
   *  are suppressed. */
  chatBackend?: boolean;
}

const DISABLED_PLAN_API: ApiConfig = { mesh_tailnet_host: null, cors_allow_origins: [], preview_secret_paths: [], enabled: false, host: "127.0.0.1", port: 0, token: null, cors: false };

const CHAT_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
export const TabSessionChat = memo(function TabSessionChat(props: Props) {
  return <FrontendCrashBoundary key={props.tabId} scope="chat" tabId={props.tabId}>{parseCompositeTabId(props.tabId)
    ? <RemoteTabSessionChat {...props} />
    : <RecoveryScope key={props.tabId}><TabSessionChatBody {...props} /></RecoveryScope>}</FrontendCrashBoundary>;
});

function RemoteTabSessionChat(props: Props) {
  const tabSelector = useLatestCallback((state: Parameters<typeof selectTab>[0]) => selectTab(state, props.tabId), [props.tabId]);
  const tab = useMuxSelector(tabSelector, tabFieldsEqual, { tabId: props.tabId });
  const connection = useRemoteViewerConnection(props.tabId, tab);
  return <RecoveryScope key={props.tabId}><TabSessionChatBody {...props} remoteConnection={connection} /></RecoveryScope>;
}

function TabSessionChatBody({
  inputStatus,
  frozenRestore,
  tabId,
  api,
  onError,
  onOpenTerminalFallback,
  ptyActions,
  uiFontScale,
  isVisible = true,
  sessionActive,
  chatBackend = false,
  remoteConnection,
}: Props & { remoteConnection?: RemoteViewerConnection }) {
  if (isCodeTermFrontendTestMode()) {
    const counts = (window.__renderCounts ??= {});
    counts[tabId] = (counts[tabId] ?? 0) + 1;
    window.__chatProjection ??= chatProjectionMonitor;
  }

  const touchMode = useTouchOptimizedUi();
  const transientChat = useContext(TransientTabChatContext);
  const { sends: deliverySends, hydration: sendHydration, reconciled: sendReconciled, hostStatuses, queue, unownedHeld } = useChatSendSnapshot(tabId);
  const { expand: expandDeliveryTasks, plansSink: deliveryPlansSink } = useDsTasksExpander(tabId);
  const tabBlockHost = useTabChatBlockHost(tabId);
  const lastStopAtRef = useRef(0);
  const [lastStopAt, setLastStopAt] = useState(0);
  const chatRootRef = useRef<HTMLDivElement>(null);
  const floatingBottomInset = useChatLayoutInsets(chatRootRef, isVisible);
  const chatFollowTailRef = useRef(true);
  const chatUserScrollingRef = useRef(false);
  const mountedRangeKeysRef = useRef<MountedEnrichRange | null>(null);
  const { selectTabByTab, upsertToast, dismissToast, answerNotification, createTab } = useMultiplexer();
  const openPlanTarget = usePlanTargetNavigation();
  const tabSelector = useLatestCallback((s: Parameters<typeof selectTab>[0]) => selectTab(s, tabId), [tabId]);
  const tab = useMuxSelector(tabSelector, tabFieldsEqual, { tabId });
  const sendFeedback = useMemo(() => composerSendFeedback(
    sendsOfCurrentAttempt(deliverySends, tab?.pty_id, tab?.session_binding_nonce), [...hostStatuses.values()], queue,
  ), [deliverySends, hostStatuses, queue, tab?.pty_id, tab?.session_binding_nonce]);
  const remoteChat = useRemoteChatNotice(tabId, tab, deliverySends, remoteConnection);
  const ptyComposerPlaceholder = usePtyChatComposerPlaceholder(tabId);
  const tabLock = useTabLock(tab);
  const closedChatReadOnly = isClosedChatReadOnly(tab);
  const readOnly = closedChatReadOnly || isInputBlockedTab(tab, tabLock);
  const recoveryBlocksSend = useLatestCallback(() => closedChatReadOnly, []);
  const conciergeHint = isConciergeTab(tab) && tab?.neighbor_authority;
  const showChatComposer = !closedChatReadOnly && !conciergeHint && !managedTabPresentation(tab?.managed).locked;
  const { workspaceId, cwd } = useChatWorkspace(tabId);
  const tabTitleMap = useMuxSelector(selectTabTitleMap, tabTitleMapEqual);
  const tabCommunicationNames = useMuxSelector(selectTabCommunicationNameMap, tabTitleMapEqual);
  const chatWorkspaces = useMuxSelector(selectWorkspaces, workspacesEqualExceptActiveTab);
  const tabAgentTypes = useMuxSelector(selectTabAgentTypes, tabAgentTypesEqual);
  const askSelector = useLatestCallback((s: Parameters<typeof selectTabAsks>[0]) => selectTabAsks(s, tabId), [tabId]);
  const asks = useMuxSelector(askSelector, tabAsksEqual);
  const { index: planIndex } = usePlanIndexOptional();
  const tabProvider = tab?.agent_type ?? null;
  const provider = useTabProvider(tab);
  const pluginMetaVersion = useSyncExternalStore(
    subscribePluginProviderMeta,
    pluginProviderMetaVersion,
    pluginProviderMetaVersion,
  );
  const shellSessionModel = useShellSessionModel(tab);
  const tabModel = tab?.agent_session_model ?? shellSessionModel;
  const workingModelBadge = formatModelBadge(declaredModelLabel(withRetiredModel(getAgentDescriptor(tabProvider), tab?.agent_runtime_state?.controls), tab ? statusLineModelName(tab, shellSessionModel) : tabModel ?? "Unknown model"));
  const agentSessionId = chatSessionId(tab);
  const runtime = useAgentRuntimeState(tabId, tab?.session_binding_nonce ?? null, tab?.agent_runtime_state, tab?.agent_runtime_questions, liveRuntimePrompt(tab)?.request_id, Boolean(tab?.frozen));
  const currentPtyId = tab?.pty_id ?? null;
  const agentActivity = useTabActivity(tabId);
  const queuedSendCount = useMemo(() => deliverySends.filter((send) => isWaitingSend(send, hostStatuses, agentActivity.kind)).length, [deliverySends, hostStatuses, agentActivity.kind]);
  const sessionBindingSurface = useSessionBindingSurface(tabId, agentSessionId);
  const chatBacking = tab?.backing?.kind === "chat_backend" ? tab.backing : null;
  const effectiveChatBackend = chatBackend || chatBacking !== null;
  const watcherSpec = tab?.watcher ?? null;
  const isWatcherTab = watcherSpec != null;
  const runtimePrompt = liveRuntimePrompt(tab);
  const promptLifecycle = useProviderPromptLifecycle(runtimePrompt ? null : tab);
  const pendingPrompt: PendingPrompt | null = runtimePrompt ?? manualPendingPrompt(promptLifecycle.tab);
  const { activity: composerActivity, confirm: confirmStop } = useStopSettlement(tabId, tab, runtime.state, promptLifecycle.resolved
    ? tabActivity(promptLifecycle.tab, agentActivity.status === "Waiting" ? null : agentActivity.status)
    : agentActivity);
  const descriptor = getAgentDescriptor(tabProvider);
  const identityLabel = descriptor?.agent_runtime && !descriptor.available_models.length
    ? runtimeStatusLineIdentity(tab?.agent_runtime_state) || descriptor.display_name : undefined;
  const promptAnswers = !readOnly && descriptor?.supports_prompt_answers === true;
  const structuredPrompts = runtimePrompt !== null || descriptor?.supports_structured_prompts === true;
  const isActive = isVisible;
  const transcriptMounted = sessionActive ?? isActive;
  const resolvePeerName = useMeshPeerNameResolver(isActive);
  const resolvePluginName = usePluginDisplayNameResolver();
  const plainProviderName = tabProviderPlainName(tab, provider);
  const plainProviderNameRef = useRef(plainProviderName);
  plainProviderNameRef.current = plainProviderName;
  const [composerError, setComposerError] = useState<ChatErrorIssue | null>(null);
  const composerErrorNotice = useMemo(() => createChatErrorNotice(tabId, { upsertToast, dismissToast, report: setComposerError, providerName: () => plainProviderNameRef.current }), [tabId, upsertToast, dismissToast]);
  const showComposerError = composerErrorNotice.show;
  const recheckBinding = accountRecheckBinding(tabId, tab, runtime.state);
  const staleRecheck = Boolean(composerError?.access && composerError.access.key !== recheckBinding?.key);
  const hostAccountRows=useMemo(()=>accountNoticeRows(tab?.account?.notices ?? [],tab?.agent_type,agentSessionId),[tab?.account?.notices,tab?.agent_type,agentSessionId]);
  const sharedScrollRef = useRef<HTMLDivElement | null>(null);
  const {
    loading,
    recovering,
    error,
    retry: retryAttachment,
    attachmentState,
    snapshotReady, hasHeldWindow, epoch,
    transcriptUnavailable,
    allMessages, unresolvedHistory, committedRows, documentAttachmentNames, enrichedMessages, holdingSwitchWindow, displaySessionKey, hasHiddenOlder, evictedOlder,
    olderMessageLabel, olderProgressLabel,
    newerMessageCount,
    hasNewerMessages,
    newerMessageLabel,
    canBackfillOlder,
    backfillLoading, initialFillExhausted,
    backfillNotice, olderResting, resumeOlder,
    loadOlder,
    showLatest, revealNewer,
    prepareMessage,
    setHistoryReading,
    addOptimistic,
    updateOptimistic,
    observeChatSendStatus,
  } = useChatSession({
    tabId, cwd, agentSessionId, sessionBindingNonce: tab?.session_binding_nonce,
    activityKind: agentActivity.kind,
    receiptBindingNonce: hasExitedChatRecipient(tab) && !tab?.agent_booting ? tab?.exited_chat_recipient?.nonce : undefined,
    switchHandoff: !remoteChat.peerId ? switchHandoffForTab(tab) : undefined,
    visible: isActive,
    onError,
    active: (sessionActive ?? isActive) || awaitsTranscriptEcho(deliverySends),
    pauseAttachment: remoteChat.blocked,
    diagnosticSink: chatProjectionMonitor.sink,
    localAttempt: lazyFirstTurnComposerIsLive(tab) && tab?.pty_id && tab.session_binding_nonce
      ? { ptyId: tab.pty_id, bindingNonce: tab.session_binding_nonce } : undefined,
    followTailRef: chatFollowTailRef,
    mountedRangeKeysRef,
    live: isActive || awaitsTranscriptEcho(deliverySends),
  });
  const transcriptTailId = allMessages[allMessages.length - 1]?.id;
  useTransientChatSend(transientChat, isActive && showChatComposer && !readOnly && !remoteChat.sendUnavailableReason && !ptyComposerPlaceholder
    && (snapshotReady || !agentSessionId || lazyFirstTurnComposerIsLive(tab)), tab, addOptimistic, observeChatSendStatus);
  useEffect(() => {
    if (staleRecheck) composerErrorNotice.dismiss();
    else if (attachmentState === "attached" && !recovering && !error) composerErrorNotice.recover();
  }, [composerErrorNotice, attachmentState, recovering, error, transcriptTailId, staleRecheck, runtime.state?.auth]);
  const documentInventory = useMemo(() => createDocumentInventory(), [tabId, agentSessionId, tab?.session_binding_nonce]);
  useEffect(() => {
    chatChangesStore.bind(tabId, JSON.stringify([agentSessionId, tab?.session_binding_nonce]));
  }, [tabId, agentSessionId, tab?.session_binding_nonce]);
  const docScopeKey = `${tabId}:${agentSessionId ?? ""}:${tab?.session_binding_nonce ?? ""}`;
  useCoalescedIdleWork(isActive, docScopeKey, () => {
    chatDocumentsStore.set(tabId, documentInventory(allMessages, documentAttachmentNames));
    chatChangesStore.set(tabId, allMessages);
  }, allMessages, documentAttachmentNames);
  const bootSetupView = useMemo(() => holdingSwitchWindow ? CHAT_BODY_NONE : chatSetupView(tab, attachmentState === "attached"), [holdingSwitchWindow, tab, attachmentState]);
  const hasTranscript = enrichedMessages.length > 0;
  const hasBoundSession = agentSessionId != null || chatBacking?.session_id != null;
  const localFirstTurnSends = useMemo(() => firstTurnLocalSends(deliverySends, tab?.pty_id, tab?.session_binding_nonce),
    [deliverySends, tab?.pty_id, tab?.session_binding_nonce]);
  const firstTurnReady = lazyFirstTurnComposerIsLive(tab) || (!snapshotReady && !tab?.frozen
    && !tab?.agent_booting && tab?.boot_stage !== "spawn_failed"
    && localFirstTurnSends.some(send => !hasBoundSession || !send.restored));
  const supportsExplicitTurnFork = descriptor?.agent_runtime?.threadHistory?.actions.includes("fork") === true;
  const usesAssistantCursorFork = !supportsExplicitTurnFork && runtime.state?.sessionCapabilities?.fork === true && runtime.state?.sessionCapabilities?.assistantCursorFork === true;
  const supportsMessageFork = supportsExplicitTurnFork || runtime.state?.sessionCapabilities?.fork === true;
  const turnInProgress = agentActivity.active || agentActivity.kind === "waiting-on-user";
  const runtimeDeadlinePending = runtimeResponseDeadlinePending(runtime.state);
  const runtimeUnavailable = runtimeStatusPresentation(runtime.state) !== null && !runtimeDeadlinePending;
  const sessionIntent = useSessionIntent(allMessages);
  const showRemoteState = Boolean(remoteChat.state && !tabLock.locked);
  const queueEditable = showChatComposer && !readOnly && !showRemoteState;
  const queuePresentation = useQueuePresentation(sendFeedback.items.length);
  const accessRecovery = !readOnly && !remoteChat.peerId && !staleRecheck && composerError?.access && recheckBinding?.eligible;
  const signInState = !showRemoteState && !accessRecovery && runtimeSignInRequired(runtime.state) ? runtime.state : null;
  const authBlockedState = !showRemoteState && !accessRecovery && !signInState && runtimeAuthBlockedAfterSignIn(runtime.state) ? runtime.state : null;
  const authProviderName = runtime.state?.loginProviderName?.trim() || runtime.state?.agentName?.trim() || provider?.displayName?.split(" · ")[0].trim() || null;
  const authBlockedSummary = runtimeAuthBlockedSummary(authBlockedState, { isConcierge: Boolean(tab?.neighbor_authority), providerName: authProviderName });
  const authBlocked = Boolean(authBlockedState);
  const wasAuthBlockedRef = useRef(authBlocked);
  useEffect(() => {
    if (wasAuthBlockedRef.current && !authBlocked) composerErrorNotice.recover();
    wasAuthBlockedRef.current = authBlocked;
  }, [authBlocked, composerErrorNotice]);
  const accountRecheckKey = !readOnly && !remoteChat.peerId && recheckBinding?.eligible && runtime.state?.state === "loaded" ? recheckBinding.key : undefined;
  const launchedFailure = dockedTabFailure(tab && { ...tab, agent_runtime_state: runtime.state ?? undefined });
  const runtimeFailed = runtime.state?.state === "unloaded" || runtime.state?.state === "degraded";
  const currentRecipient = useMemo(
    () => tab?.agent_type
      ? { provider_id: tab.agent_type, session_id: agentSessionId ?? null, binding_nonce: tab.session_binding_nonce ?? null }
      : undefined,
    [tab?.agent_type, agentSessionId, tab?.session_binding_nonce],
  );
  const autoResendEnabled = !readOnly && !closedChatReadOnly && !runtimeFailed && !signInState
    && !authBlockedState && !accessRecovery && !showRemoteState && !remoteChat.blocked && sendHydration === "ready";
  const retryChatDelivery = useChatSendRetry({
    tabId, sends: deliverySends, hydration: sendHydration, autoResendEnabled, currentRecipient, lastStopAt,
    recoveryBlocksSend, expandDeliveryTasks, observeChatSendStatus,
  });
  const remoteChatReconnecting = remoteChat.connectionState === "reconnecting";
  const chatChannelLoading = !firstTurnReady && !tabLock.locked && attachmentState !== "failed" && !runtimeFailed && (loading || recovering);
  const chatLoading = !showRemoteState && !remoteChatReconnecting && chatChannelLoading;
  const restoreLoadRefused = effectiveRestoreState(runtime.state) !== null || runtimeSessionUnavailable(runtime.state);
  const undelivered = useMemo(() => sendsOfCurrentAttempt(undeliveredSends(deliverySends), tab?.pty_id, tab?.session_binding_nonce),
    [deliverySends, tab?.pty_id, tab?.session_binding_nonce]);
  const preSnapshotSends = useMemo(() => preSnapshotDeliverySends({
    hasBoundSession,
    attachmentState,
    attachmentPaused: remoteChat.blocked,
    unavailable: transcriptUnavailable,
    hostStatuses,
    localFirstTurnSends: firstTurnReady ? localFirstTurnSends : [],
    undelivered,
  }), [hasBoundSession, attachmentState, remoteChat.blocked, transcriptUnavailable, hostStatuses, firstTurnReady, localFirstTurnSends, undelivered]);
  const setupView = showRemoteState ? CHAT_BODY_NONE : runtimeUnavailable && snapshotReady && !tabLock.locked && attachmentState !== "failed" && bootSetupView.kind !== "launch_failed" ? CHAT_BODY_NONE : chatBodyView({
    restoreLoadRefused,
    firstTurnReady,
    hasTranscript,
    hasHeldWindow,
    hasPreSnapshotSends: preSnapshotSends.length > 0,
    snapshotReady,
    chatLoading,
    unavailable: transcriptUnavailable,
    bootView: bootSetupView,
    attachmentError: attachmentState === "failed" ? error : null,
    locked: tabLock.locked,
  });
  // A Stop the owner pressed shows once, as their note; the runtime's "Response was interrupted" echo of it hides.
  const ownerStopEchoes = useMemo(() => ownerStopEchoIds(enrichedMessages.map(({ msg }) => msg)), [enrichedMessages]);
  const projectedEnrichedMessages = useMemo(
    () => transientChatRows(enrichedMessages.filter(({ msg }) => !ownerStopEchoes.has(msg.id)
      && (setupView.kind !== "none" || !isSessionIntentOnlyMessage(msg))
      && chatRowVisible(msg, { setupView, snapshotReady, hasHeldWindow, attachmentState, showRemoteState, preSnapshotSends })), transientChat),
    [enrichedMessages, ownerStopEchoes, setupView, snapshotReady, hasHeldWindow, attachmentState, showRemoteState, preSnapshotSends, transientChat],
  );
  const scrollRestore = useChatScrollRestore({ tabId, sessionId: agentSessionId, epoch, sessionKey: displaySessionKey, ready: snapshotReady, active: isActive, rows: projectedEnrichedMessages, prepareMessage });
  const renderedEnrichedMessages = scrollRestore.rows;
  const setupInLog = setupFlowsInLog(setupView, restoreLoadRefused, renderedEnrichedMessages.length > 0);
  const transcriptActivityAvailable = !showRemoteState && setupView.kind === "none" && !chatLoading && !runtimeFailed;
  const chatTranscriptActivity = useMemo(
    () => projectChatTranscriptActivity(
      renderedEnrichedMessages,
      transcriptActivityAvailable ? agentActivity.kind : "idle",
      descriptor,
      tab?.backing,
      effectiveChatBackend,
    ),
    [agentActivity.kind, descriptor, effectiveChatBackend, renderedEnrichedMessages, tab?.backing, transcriptActivityAvailable],
  );
  const prependVersion = useMemo(() => topRowVersion(enrichedMessages[0]?.item), [enrichedMessages[0]?.item]);
  const mountedSourceRevision = useMemo(() => [committedRows, deliverySends, hostAccountRows],
    [committedRows, deliverySends, hostAccountRows]);
  const mountedWindow = useMountedChatWindow({ rows: renderedEnrichedMessages, scrollRef: sharedScrollRef,
    sourceRevision: mountedSourceRevision,
    active: transcriptMounted && scrollRestore.ready, followTailRef: chatFollowTailRef, sessionKey: scrollRestore.sessionKey, scrollMemoryKey: scrollRestore.memoryKey, initialPosition: scrollRestore.initialPosition, prependVersion,
    userScrollingRef: chatUserScrollingRef, mountedRangeKeysRef });
  const mountedContentVersion = useMemo(() => ({ enrichedMessages, start: mountedWindow.range.start,
    end: mountedWindow.range.end, revision: mountedWindow.revision }),
    [enrichedMessages, mountedWindow.range.start, mountedWindow.range.end, mountedWindow.revision]);
  const {
    scrollRef,
    showScrollDown,
    gestureOwned,
    scrollToBottom,
    followSend: rawFollowSentMessage,
    detach: detachScroll,
    handleScroll,
    handleContentLayout,
    revealMessage,
    revealElement, revealNeighborMessage,
  } = useChatScroll({
    scrollRef: sharedScrollRef, contentRef: mountedWindow.contentRef,
    onViewportChange: mountedWindow.syncViewport,
    userScrollingRef: chatUserScrollingRef,
    reconcileDetachedLayout: mountedWindow.reconcileDetachedLayout,
    applyViewportIntent: mountedWindow.applyViewportIntent, readMountedAnchor: mountedWindow.readContentAnchor,
    finishLayoutGesture: mountedWindow.finishLayoutGesture,
    onJumpToTop: mountedWindow.jumpToTop,
    olderHistory: { hasMore: hasHiddenOlder || canBackfillOlder, loading: backfillLoading, stopped: olderResting, resume: resumeOlder, load: () => loadOlder(false) },
    onJumpToLatest: () => {
      showLatest();
      mountedWindow.jumpToTail();
    },
    sessionKey: scrollRestore.sessionKey, scrollMemoryKey: scrollRestore.memoryKey, initialPosition: scrollRestore.initialPosition, active: isActive && scrollRestore.ready, loading: (loading && renderedEnrichedMessages.length === 0) || !scrollRestore.ready,
    messageCount: enrichedMessages.length,
    contentVersion: mountedContentVersion,
    prependVersion,
    followTailRef: chatFollowTailRef, capturePositionRef: scrollRestore.capturePositionRef,
    onModeChange: (mode) => { scrollRestore.onModeChange(mode); setHistoryReading(mode === "detached"); },
    newerCount: hasNewerMessages ? Math.max(1, newerMessageCount) : 0, onNewerEdge: revealNewer, journalTabId: tabId,
  });
  useChatMessageReveal({
    tabId,
    epoch,
    active: isActive,
    gestureOwned,
    ready: isActive && !chatChannelLoading,
    contentVersion: mountedContentVersion,
    revealMessage: (id, alignment, observer) => revealMessage(id, alignment, observer) || mountedWindow.prepareMessage(id),
    prepareMessage: (id, targetEpoch, signal) => prepareMessage(id, targetEpoch ?? undefined, signal),
  });
  const handleLoadOlder = useLatestCallback((source: ChatHistoryLoadSource) => {
    if (source === "scroll" || source === "manual") detachScroll();
    return loadOlder(isAutoFillLoadSource(source, chatFollowTailRef.current)) !== false;
  }, [tabId]);
  const followSentMessage = useLatestCallback(() => {
    showLatest();
    rawFollowSentMessage();
  }, [tabId]);
  const { choiceHost, awaitingFirstRunChoice } = useTabChoiceHost(tabId, { messages: allMessages, sends: deliverySends, ready: sendHydration === "ready", addOptimistic, followSentMessage, observeChatSendStatus, replyCapabilities: tabProvider ? descriptor?.attachments : undefined });
  const appEmbedHost = useTabAppEmbedHost({ tabId, teamId: tab?.team_id ?? null, workspaceId, isActive, userScrolling: gestureOwned, readOnly, scrollRef, addOptimistic, followSentMessage, observeChatSendStatus });
  const willSendMessage = useLatestCallback(() => { composerErrorNotice.cancelTemporaryAccess(); followSentMessage(); }, [composerErrorNotice, followSentMessage]);
  const resendRecovery = useLatestCallback((text: string) => { if (!closedChatReadOnly) submitUserText(tabId, text, followSentMessage, addOptimistic, observeChatSendStatus, showComposerError); }, [tabId]);
  const [answeredInteractiveIds, setAnsweredInteractiveIds] = useState<Set<string>>(new Set());
  const [pendingThreadRevertTurn, setPendingThreadRevertTurn] = useState<string | null>(null);
  const [contextSlot, setContextSlot] = useState<HTMLDivElement | null>(null);
  const [answeredPromptQuestion, setAnsweredPromptQuestion] = useState<string | null>(null);
  const forkInFlightRef = useRef(false);
  const runThreadHistory = useLatestCallback(async (action: "fork" | "revert", turnId: string, confirmed = false) => {
    const threadId = tab?.agent_session_id, bindingNonce = tab?.session_binding_nonce, epoch = runtime.state?.epoch;
    if (closedChatReadOnly) return;
    if (!threadId || !bindingNonce || !epoch) { showComposerError("Runtime thread binding is unavailable"); return; }
    if (action === "fork") {
      if (forkInFlightRef.current) return;
      const refused = validateMessageForkRequest(allMessages, forkableMessages, turnId, { mode: usesAssistantCursorFork ? "assistant-cursor" : "turn", expectedSessionId: threadId, turnActive: turnInProgress, readOnly: readOnly || Boolean(remoteChat.peerId) || runtimeUnavailable || runtimeFailed });
      if (refused) { showComposerError(refused); return; }
      forkInFlightRef.current = true;
    }
    const accountId = runtime.state?.loginBinding?.account || tab?.account?.id || undefined;
    const launchProfile = typeof tab?.agent_runtime_config?.launchProfile === "string" ? tab.agent_runtime_config.launchProfile || undefined : undefined;
    const installationId = runtime.state?.loginBinding?.installationId || undefined;
    const binding = { threadId, bindingNonce, epoch, ...(accountId && { accountId }), ...(launchProfile && { launchProfile }), ...(installationId && { installationId }) };
    try { await invoke("agent_runtime_thread_history", { tabId, request: { action, turnId, confirmed, binding } }); }
    catch (error) { showComposerError(error instanceof Error ? error.message : String(error)); }
    finally { if (action === "fork") forkInFlightRef.current = false; }
  }, [tabId]);
  const dockPrompt = useMemo(() => mergeRuntimePromptDetail(runtimePrompt, runtime.promptDetail), [runtimePrompt, runtime.promptDetail]);
  const promptPart = dockPrompt ? null : promptMessagePart(descriptor, pendingPrompt, answeredPromptQuestion, runtimePrompt);

  useEffect(() => {
    if (!pendingPrompt) setAnsweredPromptQuestion(null);
  }, [pendingPrompt]);

  const respondPrompt = usePromptResponder<AskedPrompt & { screenKey?: string | null }>({
    tabId,
    readOnly: closedChatReadOnly,
    onSending: ({ prompt }) => { if (prompt && !structuredPrompts) setAnsweredPromptQuestion(prompt.question); },
    onAnswered: ({ screenKey }) => {
      if (screenKey !== undefined) promptLifecycle.resolve(screenKey);
      composerErrorNotice.recover();
    },
    onFailed: (error, typed) => {
      setAnsweredPromptQuestion(null);
      if (!typed || !isPromptClosed(error)) showComposerError(promptAnswerError(error));
    },
  });
  // Each card keeps the request it shows, so a click can never answer the one that replaced it.
  const promptKind = tab?.pending_prompt_kind ?? "structured";
  const answerDocked = useMemo<RespondPrompt>(() => (value, options) => respondPrompt({ prompt: dockPrompt, kind: promptKind }, value, options),
    [respondPrompt, dockPrompt, promptKind]);
  // input path the composer uses; jump surfaces the live terminal output.
  const handleRerunShellCommand = useLatestCallback((command: string) => {
    if (!currentPtyId) {
      showComposerError("Tab has no PTY");
      return;
    }
    void invoke("write_pty_string", { ptyId: currentPtyId, data: command + "\r", raw: false }).catch(
      (e) => showComposerError(e instanceof Error ? e.message : String(e)),
    );
  }, [tabId]);

  const handleJumpToShellCommand = useLatestCallback(() => {
    onOpenTerminalFallback?.();
  }, [tabId]);
  const focusComposer = useLatestCallback(() => {
    chatRootRef.current?.querySelector<HTMLTextAreaElement>("textarea")?.focus();
  }, []);

  const interruptTarget = useMemo(() => ({ id: tabId, pty_id: currentPtyId, managed: tab?.managed, backing: tab?.backing }),
    [tabId, currentPtyId, tab?.managed, tab?.backing]);
  const canInterrupt = !closedChatReadOnly && interruptAgentArgs(interruptTarget) !== null;
  const handleStopAgent = useLatestCallback(() => {
    const args = interruptAgentArgs(interruptTarget);
    if (!canInterrupt || !args) {
      showComposerError("Tab has no interrupt route");
      return;
    }
    const now = Date.now();
    if (now - lastStopAtRef.current < 2000) return;
    lastStopAtRef.current = now;
    setLastStopAt(now);
    void invoke<StopReceipt>("interrupt_agent", args).then(receipt => {
      confirmStop(interruptTarget.id, receipt);
      composerErrorNotice.recover();
    }).catch((e) =>
      showComposerError(e instanceof Error ? e.message : String(e)),
    );
  }, [tabId]);

  const openJobs = useLatestCallback((origin?: Extract<ChatOrigin, { kind: "automation" }>) => {
    void openChatAutomationJob({
      origin, peerId: remoteChat.peerId, peerName: tab?.remote_peer_name ?? (remoteChat.peerId ? resolvePeerName(remoteChat.peerId) : null),
      workspaceId: tab?.remote_workspace_id ?? workspaceId, teamId: tab?.remote_team_id ?? tab?.team_id ?? null, rawTabId: tab?.remote_tab_id ?? null,
    });
  }, [tabId]);

  const handleStopReminder = useLatestCallback(async (id: string) => {
    try {
      await invoke("delayed_send_delete", { id });
    } catch (error) {
      showComposerError(error instanceof Error ? error.message : String(error));
    }
  }, [tabId]);

  const handleAnswerInteractive = useLatestCallback<InteractiveAnswerHandler>(
    async (text, element) => {
      const answer = text.trim();
      if (!answer) return;
      if (!currentPtyId) {
        showComposerError("Tab has no PTY");
        throw new Error("Tab has no PTY");
      }
      setAnsweredInteractiveIds((prev) => new Set(prev).add(element.id));
      followSentMessage();
      addOptimistic(answer);
      try {
        await invoke("write_pty_string", { ptyId: currentPtyId, data: answer + "\r", raw: false });
      } catch (e) {
        setAnsweredInteractiveIds((prev) => {
          const next = new Set(prev);
          next.delete(element.id);
          return next;
        });
        showComposerError(e instanceof Error ? e.message : String(e));
        throw e;
      }
    },
    [tabId],
  );

  const { uploadStatus, attachments, addAttachments, removeAttachment, clearAttachments, handlePasteEvent, inlineSinkRef, webDragOver, webDropHandlers } = useAttachments({
    tabId, chatRootRef, enabled: !readOnly, onError: showComposerError,
  });
  useTabUnloadPin(tabId, "dialog", pendingThreadRevertTurn !== null);
  const pasteIntoComposer = useLatestCallback(handlePasteEvent, [tabId]);

  const resolveTabName = useChatTabNameResolver(tabCommunicationNames);
  const tabNameStore = useChatTabNameStore(tabCommunicationNames);

  const reportRows = useOutboundReportRows(tabId, renderedEnrichedMessages, allMessages, tabTitleMap, {
    peerId: remoteConnection?.peerId ?? parseCompositeTabId(tabId)?.peerId ?? tab?.remote_peer_id ?? null,
    sessionId: agentSessionId, bindingNonce: tab?.session_binding_nonce ?? null,
    bootGeneration: tab?.lifecycle_epoch ?? null, runtimeEpoch: runtime.state?.epoch ?? null, requestContext: webRequestContext(),
  });
  const outboundReports = reportRows.rail;

  const renderOutboundReport = (index: number) => {
    const entry = outboundReports[index];
    return entry ? <OutboundReportRow key={entry.descriptor.reportId} entry={entry} context={rowContext} /> : null;
  };
  const renderAsk = (index: number) => {
    const ask = asks[index];
    return ask ? <AskRow key={ask.id} ask={ask} context={rowContext} /> : null;
  };

  const localToday = chatLocalDay(Date.now(), CHAT_TIME_ZONE);
  const rowsPartial = !showRemoteState && chatRowsPartial(setupView, { snapshotReady, hasHeldWindow, firstTurnReady });
  const daySeparators = useStableEqualMap(useMemo(() => chatDaySeparators(renderedEnrichedMessages.map(({ msg, item, origin }) => messageRowTime(msg, item, origin)?.timestamp ?? null), {
    now: Date.now(), timeZone: CHAT_TIME_ZONE, locale: getLocale(),
    labels: { today: t("Today"), yesterday: t("Yesterday") },
  }, (index) => isUndatedTranscriptRow(renderedEnrichedMessages[index].msg, renderedEnrichedMessages[index].item), rowsPartial),
  [renderedEnrichedMessages, localToday, rowsPartial]));
  const streamingId = streamingMessageId(renderedEnrichedMessages, agentActivity.active);
  const forkableMessages = useStableEqualSet(useMemo(() => forkableTurnEnds(allMessages, supportsMessageFork, hasNewerMessages, {
    mode: usesAssistantCursorFork ? "assistant-cursor" : "turn", expectedSessionId: agentSessionId, streamingId, turnActive: turnInProgress,
    readOnly: readOnly || Boolean(remoteChat.peerId) || runtimeUnavailable || runtimeFailed,
  }), [allMessages, supportsMessageFork, hasNewerMessages, usesAssistantCursorFork, agentSessionId, streamingId, turnInProgress, readOnly, remoteChat.peerId, runtimeUnavailable, runtimeFailed]));
  const historyDisclosure = useUndeliveredHistory(displaySessionKey, unresolvedHistory, renderedEnrichedMessages);
  const messageSelection = useChatMessageSelection({ tabId, rows: historyDisclosure.selectionRows, agent: tab?.title || provider?.displayName || "Agent", surfaceRef: scrollRef, streamingMessageId: streamingId, prepareMessage: mountedWindow.prepareMessage, revealElement, contentVersion: mountedContentVersion, visible: isActive, onCopyError: showComposerError });
  const chatBlockHost = useTranscriptBlockHost(tabBlockHost, choiceHost, appEmbedHost, closedChatReadOnly, messageSelection.previewClipFor, runtime.questions);
  const jumpToQuoted = useLatestCallback((messageId: string) => { requestChatMessageReveal(tabId, messageId); }, [tabId]);
  // The rails are content, so they answer to the same authority the setup view
  // does: a body that still owns a loading or failed state emits no rail rows.
  const railsVisible = !transientChat && chatRailsVisible(setupView);
  const { reports: reportPlacement, asks: askPlacement } = useMemo(
    () => placeChatRails({
      visible: railsVisible,
      hiddenBefore: hasHiddenOlder || canBackfillOlder || evictedOlder,
      hiddenAfter: hasNewerMessages,
      messages: renderedEnrichedMessages,
      messageTimeMs: chatEntryTimeMs,
      reportTimes: outboundReports.map((report) => report.at),
      reportPositions: {
        sourceMessageIds: outboundReports.length ? allMessages.map(msg => msg.sourceMessageId ?? msg.id) : [],
        messageId: ({ msg }) => msg.sourceMessageId ?? msg.id,
        reportMessageIds: outboundReports.map(report => report.position?.source_session_id === agentSessionId ? report.position.message_id : null),
      },
      askTimes: asks.map((ask) => normalizeEpochMs(ask.timestamp)),
      askPositions: asks.some((ask) => ask.chat_message_id) ? {
        sourceMessageIds: allMessages.map(msg => msg.sourceMessageId ?? msg.id),
        messageId: ({ msg }) => msg.sourceMessageId ?? msg.id,
        reportMessageIds: asks.map((ask) => ask.chat_message_id ?? null),
      } : undefined,
    }),
    [agentSessionId, allMessages, asks, canBackfillOlder, evictedOlder, hasHiddenOlder, hasNewerMessages, outboundReports, railsVisible,
      renderedEnrichedMessages],
  );
  const placedReportRows = useMemo(() => anchorUnplacedReportRows(reportRows, reportPlacement, railsVisible), [reportRows, reportPlacement, railsVisible]);
  const ownedReportCallIds = useOutboundReportOwnership(placedReportRows, reportPlacement);
  // Record the visible tail after paint with one coalesced probe so streamed
  // chunks do not cancel and re-request double rAF frames on every delta.
  const paintTail = paintTailSignature(renderedEnrichedMessages[renderedEnrichedMessages.length - 1]?.msg);
  useCoalescedAfterPaint(tabId, paintTail, (id, tail) => chatProjectionMonitor.recordPaint(id, tail));
  const traceMountGeneration = useRef(0);
  useLayoutEffect(() => {
    if (!DEV_BUILD) return;
    const authority = { tab: tabId, session: agentSessionId, nonce: tab?.session_binding_nonce ?? null, epoch: runtime.state?.epoch };
    chatResponsivenessTrace.bind(authority);
    if (!chatResponsivenessTrace.eligible(authority)) return;
    const generation = ++traceMountGeneration.current;
    const start = mountedWindow.range.start;
    const end = mountedWindow.range.end;
    const rowsRef = mountedWindow.rowsRef;
    const active = isActive && setupView.kind === "none" && !chatLoading && !tabLock.locked;
    const cancel = chatResponsivenessTrace.rendered(authority, renderedEnrichedMessages, {
      active, start, end, revision: mountedWindow.revision,
      isMounted: (id, index) => {
        if (generation !== traceMountGeneration.current || !active || index < start || index >= end) return false;
        const root = chatRootRef.current;
        const rows = rowsRef.current;
        if (!root?.isConnected || root.dataset.chatReady !== "true" || !rows?.isConnected) return false;
        const mounted = rows.querySelectorAll<HTMLElement>("[data-message-id]");
        for (let position = 0; position < Math.min(1024, mounted.length); position++) {
          if (mounted[position].dataset.messageId === id) return true;
        }
        return false;
      },
    });
    return () => { traceMountGeneration.current++; cancel(); };
  }, [tabId, agentSessionId, tab?.session_binding_nonce, runtime.state?.epoch, renderedEnrichedMessages,
    mountedWindow.range.start, mountedWindow.range.end, mountedWindow.revision, mountedWindow.rowsRef,
    isActive, setupView.kind, chatLoading, tabLock.locked]);
  useEffect(() => () => { if (DEV_BUILD) chatResponsivenessTrace.release(tabId); }, [tabId]);
  // Drop torn-down tab diagnostics immediately instead of waiting for LRU eviction.
  useEffect(() => () => chatProjectionMonitor.forget(tabId), [tabId]);
  const latestFailedToolCallId = useMemo(() => findLatestFailedToolCallId(renderedEnrichedMessages), [renderedEnrichedMessages]);
  const latestStopNoticeId = useMemo(() => latestTurnStopNoticeId(renderedEnrichedMessages), [renderedEnrichedMessages]);

  // Read with the rows: a deferred copy rendered this whole body a second time after every transcript change.
  const [readVisiblePlanRefs] = useState(createVisiblePlanRefs);
  const visiblePlanRefs = useMemo(() => readVisiblePlanRefs(enrichedMessages), [readVisiblePlanRefs, enrichedMessages]);
  const resolvedPlanRefs = usePlanRefResolver(
    api ?? DISABLED_PLAN_API,
    visiblePlanRefs,
  );
  const resolvePlanRef = useLatestCallback(
    (planId: string, targetId?: string, targetKind?: "plan" | "task" | "section") => {
      const kind = targetKind ?? (targetId ? "task" : "plan");
      const key = `${kind}:${planId}:${targetId ?? ""}`;
      const found = resolvedPlanRefs.refs.get(key);
      if (found) {
        return chatPlanRefView(
          found,
          planIndex,
          chatWorkspaces,
          resolvedPlanRefs.unreachable,
        );
      }
      return {
        title: targetId ?? planId,
        planTitle: planId,
        state: resolvedPlanRefs.unreachable ? "unreachable" as const : "loading" as const,
        rawLabel: targetId ?? planId,
        fullRef: targetId ? `${planId}/${targetId}` : planId,
      };
    },
    [tabId],
  );

  const onOpenPlan = useLatestCallback(
    (planId: string, taskId?: string, targetKind?: "plan" | "task" | "section") => {
      const kind = targetKind ?? (taskId ? "task" : "plan");
      const resolved = resolvedPlanRefs.refs.get(`${kind}:${planId}:${taskId ?? ""}`);
      openPlanTarget({
        planId,
        taskId: kind === "task" ? taskId : undefined,
        canonicalProjectPath: resolved?.canonical_project_path,
      });
    },
    [tabId],
  );

  const resolveFocusTab = useLatestCallback((ref: string) => {
    const target = resolveTabNavigationTarget(ref, Object.keys(tabAgentTypes), chatWorkspaces);
    if (target) void selectTabByTab(target.workspaceId, target.tabId);
  }, [tabId]);

  // Preserve origin prop identities so streamed chunks do not re-render old bubbles.
  type OriginProps = { key: string; origin?: ChatOrigin; onOriginClick?: () => void; originAvatar?: ReactNode };
  const originPropsCacheRef = useRef<Map<string, OriginProps>>(new Map());
  const originNavigationRef = useRef<{ selectTabByTab: typeof selectTabByTab; workspaces: typeof chatWorkspaces } | null>(null);
  const originPropsById = useMemo(() => {
    const navigation = originNavigationRef.current;
    if (!navigation || navigation.selectTabByTab !== selectTabByTab || navigation.workspaces !== chatWorkspaces) {
      originNavigationRef.current = { selectTabByTab, workspaces: chatWorkspaces };
      originPropsCacheRef.current = new Map();
    }
    const cache = originPropsCacheRef.current;
    const next = new Map<string, OriginProps>();
    for (const { msg, origin } of renderedEnrichedMessages) {
      if (origin?.kind === "plugin") {
        const meta = getPluginProviderMeta(origin.pluginId);
        const iconSvg = origin.iconSvg ?? meta?.iconSvg;
        const name = origin.name || resolvePluginName(origin.pluginId);
        const key = `plugin:${origin.pluginId}:${name ?? ""}:${iconSvg ?? "fallback"}:${meta?.iconColor ?? ""}`;
        const prev = cache.get(msg.id);
        const entry: OriginProps = prev && prev.key === key
          ? prev
          : {
              key,
              origin: name === origin.name ? origin : { ...origin, name },
              originAvatar: <OriginPluginAvatar pluginId={origin.pluginId} iconSvg={iconSvg} />,
            };
        next.set(msg.id, entry);
        continue;
      }
      if (origin?.kind !== "tab") continue;
      const idShort = origin.tabIdShort;
      const fullId = Object.keys(tabAgentTypes).find((id) => id.startsWith(idShort));
      if (!fullId) continue;
      const providerId = tabAgentTypes[fullId] ?? "";
      const descriptor = getAgentDescriptor(providerId);
      const model = origin.model && providerId
        ? resolveModelDisplayName(descriptor ? [descriptor] : [], providerId, origin.model)
        : origin.model;
      const resolvedOrigin = model === origin.model ? origin : { ...origin, model };
      const key = `${fullId}:${providerId}:${model ?? ""}`;
      const prev = cache.get(msg.id);
      const entry: OriginProps = prev && prev.key === key
        ? prev
        : {
            key,
            origin: resolvedOrigin,
            onOriginClick: () => {
              const workspaceId = chatWorkspaces.find((workspace) => workspace.tabs.includes(fullId))?.id;
              if (workspaceId) void selectTabByTab(workspaceId, fullId);
            },
            originAvatar: providerId ? <OriginProviderAvatar providerId={providerId} /> : undefined,
          };
      next.set(msg.id, entry);
    }
    originPropsCacheRef.current = next;
    return next;
  }, [pluginMetaVersion, renderedEnrichedMessages, resolvePluginName, tabAgentTypes, chatWorkspaces, selectTabByTab]);

  const watcherModelBubble = useMemo(() => {
    if (!effectiveChatBackend || !chatBacking) return undefined;
    return (
      <>
        <ChatModelBubble pluginId={chatBacking.plugin_id} sessionId={chatBacking.session_id} readOnly />
        <ChatPresetBubble pluginId={chatBacking.plugin_id} sessionId={chatBacking.session_id} readOnly />
      </>
    );
  }, [chatBacking, effectiveChatBackend]);

  const deleteSend = useLatestCallback((sendId: string) => {
    if (closedChatReadOnly) return;
    const history = unresolvedHistory?.find(send => send.id === sendId && send.status?.state === "delivered");
    void (history ? persistLocalChatSendDismissal(tabId, history, { deliveredHistory: true }) : deleteTrackedChatMessage(tabId, sendId))
      .catch((error: unknown) => showComposerError(error instanceof Error ? error.message : String(error)));
  }, [tabId]);
  const forkFrom = useLatestCallback((turnId: string) => { void runThreadHistory("fork", turnId); }, [tabId]);
  const revertTo = useLatestCallback((turnId: string) => setPendingThreadRevertTurn(turnId), []);
  const continueTurn = useLatestCallback(() => {
    if (!readOnly && !agentActivity.active) submitTurnContinuation(tabId, followSentMessage, addOptimistic, observeChatSendStatus, showComposerError);
  }, [tabId]);
  const canRevertTurns = descriptor?.agent_runtime?.threadHistory?.actions.includes("revert") === true;
  // A provider error's fix runs in a new terminal of this workspace that the person sees, never silently.
  const runCommand = useLatestCallback((command: string) => {
    if (closedChatReadOnly || !workspaceId) return;
    void createTab(workspaceId, cwd ?? undefined).then((created) => { if (created) setPendingCommand(created.id, command); });
  }, [tabId]);
  const rowContext = useMemo<ChatTranscriptRowContext>(() => ({
    tabId,
    promptAnswers,
    uiFontScale,
    answeredInteractiveIds,
    handlers: messageSelection.rowHandlers,
    onContentLayout: handleContentLayout,
    resolveTabName,
    resolvePeerName,
    onOpenPlan,
    resolvePlanRef,
    onAnswerInteractive: readOnly ? undefined : handleAnswerInteractive,
    onRerunShellCommand: readOnly ? undefined : handleRerunShellCommand,
    onStopReminder: handleStopReminder,
    onOpenJobs: openJobs,
    onJumpToShellCommand: onOpenTerminalFallback ? handleJumpToShellCommand : undefined,
    onFocusTab: resolveFocusTab,
    onJumpToMessage: jumpToQuoted, onRevealNeighborMessage: revealNeighborMessage,
    onAnswerAsk: answerNotification,
    deleteSend,
    retrySend: retryChatDelivery,
    forkFrom,
    revertTo,
    forkMode: usesAssistantCursorFork ? "assistant-cursor" : "turn",
    expectedSessionId: agentSessionId, agentName: plainProviderName,
    onContinueTurn: readOnly || authBlocked ? undefined : continueTurn, onSendText: readOnly || authBlocked ? undefined : resendRecovery,
    onRunCommand: readOnly || remoteChat.peerId || !workspaceId ? undefined : runCommand,
  }), [tabId, promptAnswers, uiFontScale, answeredInteractiveIds, messageSelection.rowHandlers, handleContentLayout, resolveTabName,
    resolvePeerName, onOpenPlan, resolvePlanRef, handleAnswerInteractive, handleRerunShellCommand, handleStopReminder, openJobs,
    onOpenTerminalFallback, handleJumpToShellCommand, resolveFocusTab, jumpToQuoted, revealNeighborMessage, answerNotification, deleteSend, retryChatDelivery,
    forkFrom, revertTo, usesAssistantCursorFork, agentSessionId, plainProviderName, continueTurn, resendRecovery, readOnly, authBlocked, remoteChat.peerId, workspaceId, runCommand]);

  const handleScrollToLatestClick = useLatestCallback(() => {
    showLatest();
    scrollToBottom();
  }, [tabId]);

  const childTranscriptAuthority = useMemo(
    () => (runtime.state?.state === "loaded" && tab?.agent_session_id && tab.session_binding_nonce
      ? { rootThreadId: tab.agent_session_id, bindingNonce: tab.session_binding_nonce, epoch: runtime.state.epoch }
      : null),
    [runtime.state?.state, runtime.state?.epoch, tab?.agent_session_id, tab?.session_binding_nonce],
  );

  const activeComposerTool = useMemo(
    () => composerRunningTool(allMessages, runtime.state?.state),
    [allMessages, runtime.state?.state],
  );

  const setupWorkspace = useMemo(
    () => chatWorkspaces.find(workspace => workspace.id === workspaceId),
    [chatWorkspaces, workspaceId],
  );
  const setupState = (<ChatSetupState
          visible={isActive}
          frozenRestore={frozenRestore}
          waitingMessages={heldMessagesForLaunch(deliverySends)}
          workspace={setupWorkspace}
          tab={tab}
          view={setupView}
          providerName={provider?.displayName ?? "the agent"}
          providerIconSvg={provider?.iconSvg}
          providerIconColor={provider?.iconColor}
          providerIconHint={provider?.iconHint}
          onEscape={focusComposer}
          onRetry={retryAttachment}
          onOpenTerminal={effectiveChatBackend ? undefined : onOpenTerminalFallback}
          ptyActions={effectiveChatBackend ? undefined : ptyActions}
          binaryName={descriptor?.cli_binary ?? null}
          lock={tabLock}
          inLog={setupInLog}
        />);
  const showEmptyState = !showRemoteState && !runtimeUnavailable && !launchedFailure && !restoreLoadRefused && setupView.kind === "none"
    && !chatLoading
    && renderedEnrichedMessages.length === 0
    && outboundReports.length === 0
    && !promptPart;

  // With a composer card, the live status sits in its toolbar (dots and what the agent is doing); without one it
  // keeps its own row above the bubble, where it also carries the agent's identity and Stop.
  const composerProviderName = provider?.displayName ?? tabProvider;
  const showComposerActivity = !showRemoteState && setupView.kind === "none" && !chatLoading;
  const channelLoadingLabel = chatChannelLoadingRow(chatLoading, setupView, snapshotReady, hasHeldWindow) === "model"
    ? t("{provider} loading chat", { provider: composerProviderName ?? "" }) : undefined;
  const renderComposerIdentity = useLatestCallback((label: string) => (tab ? <TabStatusLineModelPicker tab={tab} label={label} /> : null), [tabId]);
  const statusOnStop = canInterrupt && !showChatComposer ? handleStopAgent : undefined;
  const statusOnCancel = effectiveChatBackend || !currentPtyId ? undefined : handleStopAgent;
  const statusOnOpenTerminal = effectiveChatBackend ? undefined : onOpenTerminalFallback;
  const liveTailReady = transcriptActivityAvailable && !tabLock.locked && !signInState;
  const composerStatus = useMemo(() => (
    <AgentStateIndicator tab={tab} activity={composerActivity} activeTool={activeComposerTool} runtimeState={runtime.state}
      suppressLastTurn={sendFeedback.unsettled} showActivity={showComposerActivity} channelLoadingLabel={channelLoadingLabel}
      providerName={composerProviderName} identityLabel={identityLabel} identityElsewhere={showChatComposer} hideWorkingStatus={liveTailReady}
      model={workingModelBadge} reasoningEffort={tab?.reasoning_effort_identity} className="ct-composer-lane mx-auto w-full"
      onStop={statusOnStop} onCancel={statusOnCancel} onOpenTerminal={statusOnOpenTerminal}
      renderIdentity={tab ? renderComposerIdentity : undefined} />
  ), [tab, composerActivity, activeComposerTool, runtime.state, sendFeedback.unsettled, showComposerActivity, channelLoadingLabel,
    composerProviderName, identityLabel, showChatComposer, liveTailReady, workingModelBadge, statusOnStop, statusOnCancel, statusOnOpenTerminal, renderComposerIdentity]);

  const questionOpen = effectiveChatBackend && composerActivity.kind === "waiting-on-user" && Boolean(pendingPrompt);
  const toolbarOnStop = canInterrupt && (questionOpen || runtime.state?.openingLarge || (composerActivity.canStop && !composerActivity.quiet && composerActivity.kind !== "waiting-on-user")) ? handleStopAgent : undefined;
  const toolbarLabel = identityLabel ?? agentIdentity(composerProviderName, workingModelBadge, tab?.reasoning_effort_identity);
  const composerPluginError = !remoteChat.peerId && !runtimeUnavailable && effectiveChatBackend ? error : null;
  const composerUnavailableReason = remoteChat.sendUnavailableReason ?? ptyComposerPlaceholder ?? authBlockedSummary?.composerReason ?? (accessRecovery && composerError?.access?.kind === "signIn" ? "Sign in to send messages." : null);
  const recoveryActive = useContext(RecoveryContext)?.active ?? false;
  const composerDock = useMemo(() => closedChatReadOnly ? null : (
      <ChatComposerSurface tab={tab} lock={tabLock} view={setupView} providerId={tabProvider ?? undefined} tabId={tabId} turnInProgress={turnInProgress} active={isActive} limitUntil={queue.limitUntil} queueEditable={queueEditable}
        above={(isWatcherTab && watcherSpec) || showChatComposer || recoveryActive ? undefined : <div className="ct-composer-status w-full">{composerStatus}</div>}>
        {remoteChatReconnecting && !remoteChat.state && <span className="sr-only" role="status" aria-live="polite">Reconnecting</span>}
        {isWatcherTab && watcherSpec ? (
          <WatcherReadOnlyBar watcher={watcherSpec} modelBubble={watcherModelBubble} />
        ) : (
          <>
            <div ref={setContextSlot} className="ct-ctx-slot">
              {!showChatComposer && sendFeedback.items.length > 0 && (
                <div className="ct-ctx"><ComposerQueueTray key={tabId} tabId={tabId} items={sendFeedback.items} editable={queueEditable} target={queuePresentation.target} inline /></div>
              )}
            </div>
            {deliveryPlansSink}
            {tab?.managed && <ManagedTabBar managed={tab.managed} activity={agentActivity} onStop={handleStopAgent} />}
            {inputStatus && <div className="ct-composer-lane mx-auto w-full">{inputStatus}</div>}
            {pendingThreadRevertTurn && <ThreadRevertConfirmation turnId={pendingThreadRevertTurn} onCancel={() => setPendingThreadRevertTurn(null)}
              onConfirm={(turnId) => { setPendingThreadRevertTurn(null); void runThreadHistory("revert", turnId, true); }} />}
            {conciergeHint && <ConciergeChatHint friendship={conciergeHint.friendship_id} />}
            {showChatComposer && <ComposerToolbarProvider tab={tab} status={composerStatus} label={toolbarLabel} onStop={toolbarOnStop} stopPinned={questionOpen} queued={queuedSendCount}>
              <ChatComposer idlePlaceholder={ptyComposerPlaceholder ?? (signInState ? "Sign in to start" : undefined)} tabId={tabId} tabProvider={tabProvider}
                isActive={isActive} pendingPrompt={pendingPrompt} awaitingFirstRunChoice={awaitingFirstRunChoice}
                promptDock={dockPrompt && !readOnly ? <ComposerApprovalDock key={dockPrompt.request_id} prompt={dockPrompt} tabId={tabId} active={isActive} onRespond={answerDocked} /> : undefined}
                attachments={attachments} addAttachments={addAttachments} removeAttachment={removeAttachment} clearAttachments={clearAttachments}
                handlePasteEvent={pasteIntoComposer} inlineAttachmentSink={inlineSinkRef} pluginError={composerPluginError} sessionIntent={sessionIntent}
                contextSlot={contextSlot} queueItems={sendFeedback.items} queueEditable={queueEditable} queueTarget={queuePresentation.target} onWillSendMessage={willSendMessage}
                addOptimistic={addOptimistic} updateOptimistic={updateOptimistic} observeChatSendStatus={observeChatSendStatus}
                showComposerError={showComposerError} onSendAccepted={composerErrorNotice.sent} accountRecheckKey={accountRecheckKey} sendUnavailableReason={composerUnavailableReason} remoteOfflineNotice={remoteViewerOfflineNotice(remoteChat.connectionState, remoteChat.machine)} />
            </ComposerToolbarProvider>}
          </>
        )}
      </ChatComposerSurface>
  ), [tabId, tab, tabLock, setupView, tabProvider, turnInProgress, isWatcherTab, watcherSpec, showChatComposer, recoveryActive, closedChatReadOnly, composerStatus,
    remoteChatReconnecting, remoteChat.state, watcherModelBubble, sendFeedback.items, queue.limitUntil, queueEditable, queuePresentation.target, deliveryPlansSink, agentActivity,
    handleStopAgent, inputStatus, pendingThreadRevertTurn, runThreadHistory, conciergeHint, toolbarLabel, toolbarOnStop, questionOpen, queuedSendCount,
    ptyComposerPlaceholder, signInState, isActive, pendingPrompt, awaitingFirstRunChoice, dockPrompt, readOnly, answerDocked, attachments, addAttachments,
    removeAttachment, clearAttachments, pasteIntoComposer, inlineSinkRef, composerPluginError, sessionIntent, contextSlot, willSendMessage,
    addOptimistic, updateOptimistic, observeChatSendStatus, showComposerError, composerErrorNotice, accountRecheckKey, composerUnavailableReason, remoteChat.connectionState, remoteChat.machine]);
  return (
    <ChatHighlightBudgetProvider>
    <ChildTranscriptScope tabId={tabId} authority={childTranscriptAuthority}>
    <LocalArtifactScope tabId={tabId}>
    <ChatBlockHostProvider value={chatBlockHost}>
    <ChatBlockActivityProvider active={isActive}>
    <PluginNameProvider resolve={resolvePluginName}><TabNameProvider store={tabNameStore}>
    <ChatTurnTailProvider tabId={tabId} sessionKey={displaySessionKey} active={isActive} activity={composerActivity} surfaceReady={liveTailReady}
      deliverySends={deliverySends} claimedSendIds={queue.claimed} hostStatuses={hostStatuses} rows={renderedEnrichedMessages}
      allMessages={allMessages} streamingId={streamingId} runtimeState={runtime.state}>
    <div
      ref={chatRootRef}
      className="ct-chat-shell w-full h-full flex flex-col relative"
      data-testid="tab-session-chat"
      data-transient-chat={transientChat ? "" : undefined}
      data-tab-id={tabId}
      data-snapshot-ready={snapshotReady}
      data-chat-ready={!showRemoteState && !tabLock.locked && (snapshotReady || firstTurnReady) && !chatChannelLoading && setupView.kind === "none"}
      role="region"
      aria-label={t("Tab chat: {title}", { title: tab?.title ?? tabId })}
      aria-busy={!showRemoteState && setupView.kind !== "failed" && setupView.kind !== "launch_failed" && setupView.kind !== "exited"
        && ((!snapshotReady && !firstTurnReady) || chatChannelLoading)}
      style={{
        ...chatLayoutTokens().variables,
        background: "var(--ct-bg, #0d1117)",
        color: "var(--ct-fg, #c9d1d9)",
      }}
      {...(readOnly ? {} : webDropHandlers)}
    >
      {webDragOver && <ChatAttachmentDropOverlay />}
      <ChatWallpaperBackdrop active={isActive} />
      <div className="relative flex-1 min-h-0">
      {showEmptyState && !signInState && (
        <div
          className="chat-empty-state pointer-events-none absolute inset-0 flex items-center justify-center select-none"
          data-testid="chat-empty-state"
          aria-hidden
        >
          <span className="chat-empty-mark" aria-hidden>
            <AgentIcon tab={tab} providerId={tabProvider} className="chat-empty-glyph text-[56px]" />
          </span>
        </div>
      )}
      {scrollRestore.loader}
      <CompactToolRowsProvider surfaceRef={scrollRef}>
      <div
        ref={scrollRef}
        tabIndex={-1}
        style={{ scrollbarGutter: "stable", contain: "strict" }}
        onScroll={handleScroll}
        onKeyDown={messageSelection.onKeyDown}
        data-selecting={messageSelection.active || undefined}
        className="ct-chat-surface absolute inset-0 overflow-y-auto overscroll-contain px-5 py-3 select-text outline-none"
        data-testid="tab-session-chat-messages"
        role="log" data-chat-viewport
        aria-label="Conversation"
        aria-live="polite"
      >
        <div ref={mountedWindow.extentGuardRef}>
        <div ref={mountedWindow.contentRef} style={{ display: "flow-root", paddingBottom: floatingBottomInset }}>
        {touchMode && (
          <div
            aria-hidden="true"
            className="shrink-0"
            style={{ height: "calc(1.25rem + var(--ct-safe-top, 0px))" }}
          />
        )}
        <ChatHistoryTopSentinel
          scrollRef={scrollRef}
          active={isActive && scrollRestore.ready && !loading && !chatLoading && renderedEnrichedMessages.length > 0}
          railsVisible={railsVisible}
          hasMore={hasHiddenOlder || canBackfillOlder}
          loading={backfillLoading}
          fillExhausted={initialFillExhausted}
          stalled={backfillNotice === "stalled_cursor"} resting={olderResting} followTailRef={chatFollowTailRef} userScrollingRef={chatUserScrollingRef} gestureOwned={gestureOwned} onReadUp={resumeOlder}
          beginning={backfillNotice === "exhausted"} olderLost={backfillNotice === "lost"}
          olderMessageLabel={olderMessageLabel} progressLabel={olderProgressLabel}
          sessionKey={`${tabId}:${agentSessionId ?? ""}`}
          onLoadOlder={handleLoadOlder}
        />
        {isActive && (reportPlacement.afterIndex.get(-1) ?? []).map(renderOutboundReport)}
        {isActive && (askPlacement.afterIndex.get(-1) ?? []).map(renderAsk)}
        {isActive && railsVisible && <BlueprintChatCards tabId={tabId} workspaceId={workspaceId} />}
        <div ref={mountedWindow.topSpacerRef} aria-hidden="true" style={{ visibility: scrollRestore.ready ? undefined : "hidden" }} />
        <div ref={mountedWindow.rowsRef} style={{ visibility: scrollRestore.ready ? undefined : "hidden" }}>
        <ReportPresentationScope ownedCallIds={ownedReportCallIds}>
        <MountedChatRows
          epoch={scrollRestore.epoch}
          visible={transcriptMounted} queueTray={!closedChatReadOnly && !(isWatcherTab && watcherSpec) && sendFeedback.items.length > 0 ? queuePresentation.slot : undefined}
          rows={renderedEnrichedMessages}
          start={mountedWindow.range.start}
          end={mountedWindow.range.end}
          identities={mountedWindow.identities}
          liveToolId={chatTranscriptActivity.liveToolId}
          liveActivityLabel={chatTranscriptActivity.label}
          daySeparators={daySeparators}
          originPropsById={originPropsById}
          reportRowsByRow={placedReportRows.byRow}
          reportAfterIndex={reportPlacement.afterIndex}
          outboundReports={outboundReports}
          askAfterIndex={askPlacement.afterIndex}
          asks={asks}
          deliverySends={deliverySends} reconciled={sendReconciled}
          claimedSendIds={queue.claimed} hostStatuses={hostStatuses} stopContinuationRunning={queue.stopContinuationRunning}
          autoResendEnabled={autoResendEnabled} currentRecipient={currentRecipient} lastStopAt={lastStopAt}
          agentActivityKind={agentActivity.kind} openingLargeChat={runtime.state?.openingLarge}
          runtimeStoppedQuietly={runtime.state?.state === "unloaded" && !runtime.state.reason?.trim()}
          agentActive={agentActivity.active}
          selected={messageSelection.selected}
          selecting={messageSelection.active}
          cursor={messageSelection.cursor}
          streamingId={streamingId}
          latestFailedToolCallId={latestFailedToolCallId}
          latestStopNoticeId={latestStopNoticeId}
          readOnly={readOnly}
          forkableMessages={forkableMessages}
          canRevertTurns={canRevertTurns}
          rowContext={rowContext}
          revealElement={revealElement}
        />
        </ReportPresentationScope>
        </div>
        <div ref={mountedWindow.bottomSpacerRef} aria-hidden="true" style={{ visibility: scrollRestore.ready ? undefined : "hidden" }} />
        {Boolean(unresolvedHistory?.length) && <UndeliveredHistory key={displaySessionKey} sends={unresolvedHistory!} context={rowContext}
          expanded={historyDisclosure.expanded} entries={historyDisclosure.entries} selecting={messageSelection.active}
          onToggle={historyDisclosure.toggle} />}
        {hostAccountRows.map(message => <AccountContinuationNoticeCard key={message.id} message={message} />)}
        {!closedChatReadOnly && runtime.questions.map((item) => <RuntimeQuestionCard key={JSON.stringify([tab?.session_binding_nonce, item.threadId, item.itemId])} tabId={tabId} item={item} onReceipt={observeChatSendStatus} />)}
        {!closedChatReadOnly && promptPart && <ChatMessageRow
          msg={{ id: promptPart.id, type: "assistant", content: promptPart.prompt.question }}
          selected={false}
          joinNext={false}
          selecting={false}
          cursor={false}
          handlers={messageSelection.rowHandlers}
        >
          <ChatColumn data-message-part={promptPart.id}>
            <PendingPromptCard key={promptPart.id} pendingPrompt={promptPart.prompt} onRespond={(value) => { void respondPrompt({ prompt: promptPart.prompt, kind: promptKind, ...(runtimePrompt ? {} : { screenKey: promptLifecycle.key }) }, value).catch(() => {}); }} />
          </ChatColumn>
        </ChatMessageRow>}
        {isActive && reportPlacement.trailing.map(renderOutboundReport)}
        {isActive && askPlacement.trailing.map(renderAsk)}
        {!tabLock.locked && !signInState && <ChatTranscriptNotices tab={tab} workspaceId={workspaceId} remote={remoteChat}
          retrySend={retryChatDelivery} retryAttachment={retryAttachment} attaching={recovering || (loading && attachmentState === "attaching")}
          hasRows={renderedEnrichedMessages.length > 0} runtime={runtime} launchedFailure={launchedFailure} starting={!snapshotReady || bootSetupView.kind === "starting"}
          showRuntime={!restoreLoadRefused && setupView.kind !== "attach_failed" && setupView.kind !== "launch_failed"} />}
        <PtyChatReceipt tabId={tabId} visible={setupView.kind === "none"} />
        <PtyChatMidSessionCard tab={tab} providerName={provider?.displayName ?? "The agent"} onOpenTerminal={effectiveChatBackend ? undefined : (ptyActions?.onOpenTerminalView ?? onOpenTerminalFallback)} />
        {setupInLog && setupState}
        </div>
        </div>
      </div>
      </CompactToolRowsProvider>
        {!setupInLog && setupState}
      <MessageSelectionBar count={closedChatReadOnly ? 0 : messageSelection.count} partial={messageSelection.partial}
        onCopy={messageSelection.copySelection} onQuote={messageSelection.quoteSelection} onAsk={messageSelection.askSelection} onClear={messageSelection.clear} />
      {(showScrollDown || hasNewerMessages) && (
        <div className="ct-scroll-latest-anchor absolute z-30" style={{ bottom: `calc(${floatingBottomInset + 10}px - var(--ct-composer-above, 0px))`, pointerEvents: "none" }}>
          <ChatScrollToLatestButton testId="chat-scroll-bottom" gestureOwned={gestureOwned} userScrollingRef={chatUserScrollingRef}
            onClick={handleScrollToLatestClick} title={newerMessageLabel} />
        </div>
      )}
      </div>
      {signInState && !tabLock.locked && <AccountRuntimeLoginActions tab={tab} isActive={isActive} key={`${tabId}:${signInState.epoch}`} variant="dock" tabId={tabId} state={signInState}
        iconSvg={provider?.iconSvg} providerId={tabProvider ?? undefined} onCheck={() => { void runtime.retry(); }} />}
      {authBlockedState && !tabLock.locked && <RuntimeLoginActions isActive={isActive} key={`${tabId}:auth:${authBlockedState.epoch}`} variant="dock" tabId={tabId} state={authBlockedState}
        isGeneralAgent={isGeneralAgent(tab)} neighborFriendshipId={tab?.neighbor_authority?.friendship_id} providerDisplayName={authProviderName}
        iconSvg={provider?.iconSvg} providerId={tabProvider ?? undefined} onCheck={() => { void runtime.retry(); }} />}
      {tab && !signInState && <AccountTransitionActions tab={tab} />}
      <ChatTabRecovery isActive={isActive} tabId={tabId} tab={tab} activity={composerActivity} restartable={!showRemoteState && (!readOnly || isConciergeTab(tab)) && !launchedFailure}
        composerError={staleRecheck || authBlocked ? null : composerError} onDismissError={composerErrorNotice.dismiss} canRepair={sessionBindingSurface.showRecoveryAction}
        accountRecovery={accessRecovery && tabProvider && runtime.state ? { providerId: tabProvider, state: runtime.state, active: isActive } : undefined}
        bindingSessionId={sessionBindingSurface.rebindSessionId} heldElsewhere={unownedHeld} messages={allMessages} providerName={tabProviderPlainName(tab, provider)}
        onResend={readOnly ? undefined : resendRecovery} />
      {uploadStatus}
      <RecoveryDock />
      {composerDock}
    </div>
    </ChatTurnTailProvider>
    </TabNameProvider></PluginNameProvider>
    </ChatBlockActivityProvider>
    </ChatBlockHostProvider>
    </LocalArtifactScope>
    </ChildTranscriptScope>
    </ChatHighlightBudgetProvider>
  );
}
