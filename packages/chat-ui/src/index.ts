export { DsText } from "./blocks/DsText";
export { CommunicationRow } from "./codeterm/CommunicationRow";
export { formatAgentWorkingLine, AGENT_WORKING_LINE_SEP } from "./formatAgentWorkingLine";
export { MessageBubble } from "./MessageBubble";
export { isOwnerTurnStop, normalizeRuntimeFailureReason, ownerStopEchoIds } from "./turnStopCopy";
export { classifyRuntimeFailureRow, collapseRuntimeFailureRows } from "./runtimeFailureCollapse";
export { ChatNoticeCard } from "./ChatNoticeCard";
export { CodeBlock } from "./CodeBlock";
export {
  ChatSessionIntentLine,
  HistoryGapProvider,
  isSessionIntentOnlyMessage,
  normalizedTimelineMarker,
  sessionIntentFromMessages,
  TimelineMarkerRow,
} from "./timelineMarkers";
export { LocalArtifactBlock, parseLocalArtifactDirective } from "./LocalArtifactBlock";
export { RichMarkdown, parseVoiceMessage } from "./MarkdownBody";
export { MarkdownImage, lockPendingChatImage, unlockPendingChatImage, rememberChatImageSize, clearRememberedChatImageSizes } from "./MarkdownImage";
export { YoutubeEmbedCard, type YoutubeEmbedCardProps } from "./YoutubeEmbedCard";
export {
  LinkifiedText,
  MarkdownLink,
  configureMarkdownLinkOpener,
  configureMarkdownLocalFileOpener,
  isOpenableMarkdownLink,
  openMarkdownLink,
} from "./MarkdownLink";
export { GuideNavigationProvider, useGuideNavigation } from "./GuideDirective";
export { HtmlPreviewBlock, buildHtmlPreviewDocument, readThemeVars, type ThemeVars } from "./HtmlPreviewBlock";
export { configureHtmlFileLoader } from "./htmlFileLoader";
export { CanvasBoardSurface, type CanvasBoardSurfaceProps } from "./blocks/CanvasBoardSurface";
export { isHandheldViewport } from "./canvasCameraPolicy";
export { CanvasGlyph, type CanvasGlyphProps } from "./CanvasGlyph";
export { CanvasRegionsLayer, type CanvasRegionsLayerProps } from "./blocks/CanvasRegionsLayer";
export { CANVAS_GHOST_BUTTON } from "./CanvasToolbar";
export { layoutCanvas, type CanvasLayout } from "./blocks/canvasBlockModel";
export type { CanvasEditor } from "./blocks/canvasEditing";
export { configureMediaLeaseLoader, clearMediaLeaseCache, type MediaLeaseLoader } from "./blocks/mediaLease";
export { configureMediaSizeProbe, type MediaSizeProbe } from "./media/mediaSizeStore";
export type { ProbedMedia } from "./media/mediaSizeModel";
export {
  SHARED_CACHE_BUDGET_CHARS,
  sharedCacheBudget,
  createSharedCacheBudget,
  type SharedCacheBudget,
  type BudgetedCachePool,
} from "./cacheBudget";
export { useVisibleSecondClock } from "./visibleClock";
export type { HtmlFileLoader } from "./htmlFileLoader";
export { configureLocalArtifactLoader, configureLocalArtifactOpener, loadLocalArtifact, openLocalArtifact } from "./localArtifactLoader";
export { FileDiffCards, FileDiffPreview } from "./toolcard/FileDiffCards";
export type { LocalArtifactLoader, LocalArtifactKind, LocalArtifactReadKind, LocalPreviewFile } from "./localArtifactLoader";
export { CHAT_HTML_SANITIZE_SCHEMA, containsHtmlMarkup, sanitizeStyleValue } from "./htmlSanitize";
export { AttachedDiscussionDocView } from "./AttachedDiscussionDoc";
export { parseAttachedDiscussionDoc } from "./discussionDoc";
export type { AttachedDiscussionDoc } from "./discussionDoc";
export { InteractiveQuestion } from "./interactive/InteractiveQuestion";
export type { InteractiveAnswerHandler } from "./interactive/InteractiveQuestion";
export type { PeerNameResolver, TabNameResolver } from "./codeterm/templates";
export { extractPlanRefs } from "./codeterm/planRefs";
export { installInboundReportCardHarness } from "./codeterm/InboundReportCard.browserHarness";
export { OutboundReportCard } from "./codeterm/OutboundReportCard";
export { outboundReportCalls, outboundReportCallEntries, outboundReportIds } from "./codeterm/outboundReportCall";
export type { OutboundReportCall } from "./codeterm/outboundReportCall";
export { SentMessageBubble } from "./codeterm/SentMessageBubble";
export { sentInvocation } from "./codeterm/sentInvocation";
export { pickUiFontScaleValue } from "./uiFontScale";
export type { OutboundReportDescriptor } from "./codeterm/OutboundReportCard";
export {
  parseDeliveredTaskOutcome,
  reportContentBody,
  reportOutcomeLine,
  reportOutcomeTone,
  reportVerdict,
  shortSha,
} from "./codeterm/reportOutcome";
export type { ReportOutcomeClass, ReportTaskOutcome } from "./codeterm/reportOutcome";
export { LocalArtifactScope } from "./LocalArtifactScope";
export { AgentInspectionProvider, useAgentInspection } from "./AgentInspection";
export { AttachmentCapsule, CAPSULE_DETAIL_STYLE, CAPSULE_ICONS, CapsuleDecor, CapsulePreview, capsuleLabelParts, capsuleTitle } from "./AttachmentCapsule";
export { capsuleSelectionText, writeClipboardFlavours } from "./capsuleClipboard";
export { formatMessageTime } from "./MessageTime";
export { ReplyQuote } from "./ReplyQuote";
export { localArtifactOpeningAvailable } from "./localArtifactLoader";
export { BlockButton, ChatBlockFrame } from "./blocks/ChatBlockFrame";
export type { ChatBlockAction, ChatBlockFrameProps, ChatBlockStatus, ChatBlockTone } from "./blocks/ChatBlockFrame";
export { ChatBlockHostProvider, useChatBlockHost } from "./blocks/ChatBlockHost";
export type { ChatCardMenuItem, ChatCardMenuSpec, MessageMenuKind } from "./blocks/ChatBlockHost";
export type { AgentBlockHost, ChatBlockHost, ChatMentionValue, ChecklistBlockHost, ChoiceBlockHost, ConnectBlockHost, EntityCardHost, JobBlockHost, PluginBlockHost, SettingBlockHost, TasksBlockHost } from "./blocks/ChatBlockHost";
export { AppEmbedBlock, type AppEmbedBlockHost, type AppEmbedBlockProps } from "./blocks/AppEmbedBlock";
export { EmbedActionChip } from "./blocks/EmbedActionChip";
export {
  chatEmbedManager,
  createChatEmbedManager,
  DEFAULT_MAX_LIVE_EMBEDS,
  DEFAULT_EMBED_READY_TIMEOUT_MS,
  MAX_REMEMBERED_EMBED_HEIGHTS,
  type ChatEmbedManager,
  type ChatEmbedManagerOptions,
  type ChatEmbedManagerStats,
  type EmbedEvictionReason,
  type EmbedLifecycle,
  type EmbedSlotState,
  type RegisterEmbedSlotInput,
} from "./blocks/chatEmbedManager";
export {
  embedBridgeRouter,
  createEmbedBridgeRouter,
  EMBED_APP_PROTOCOL,
} from "./blocks/chatEmbedBridgeRouter";
export {
  validateEmbedParams,
  validateEmbedParamsMemoized,
  resetEmbedParamValidationCache,
  resolveEmbedHeightBounds,
  resolveEmbedThrottleMs,
  computeReservedEmbedHeight,
  sanitizeEmbedSnapshot,
  EMBED_MIN_HEIGHT_PX,
  EMBED_MAX_HEIGHT_PX,
  EMBED_DEFAULT_HEIGHT_PX,
  EMBED_MIN_THROTTLE_MS,
  EMBED_MAX_THROTTLE_MS,
  EMBED_DEFAULT_THROTTLE_MS,
  type AppEmbedHeightSpec,
  type AppEmbedSpec,
  type AppEmbedHeightBounds,
  type AppEmbedSnapshot,
  type EmbedParamValidationResult,
} from "./blocks/chatEmbedParams";
export {
  formatHumanEmbedSummary,
  resolveEmbedHeaderStatus,
  resolveEmbedPlaceholderContent,
  type EmbedHeaderStatus,
  type EmbedHeaderStatusAction,
  type EmbedPlaceholderContent,
  type ResolveEmbedHeaderStatusInput,
  type ResolveEmbedPlaceholderInput,
} from "./blocks/chatEmbedPresentation";
export {
  resolveChatEmbed,
  buildChatEmbedUrl,
  type EmbedAppScope,
  type EmbedTabScope,
  type EmbedActiveAppLike,
  type EmbedSavedAppLike,
  type EmbedAppsCatalogSnapshot,
  type ResolvedChatEmbed,
} from "./blocks/chatEmbedResolver";
export {
  createEmbedActionController,
  hasEmbedUserGesture,
  type EmbedActionContext,
  type EmbedActionOutcome,
  type EmbedOpenAppOutcome,
  type EmbedOpenAppRequest,
  type EmbedUserGestureIntent,
} from "./blocks/chatEmbedActionModel";
export { ChatBlockMessageProvider, useChatBlockMessageId } from "./blocks/ChatBlockHost";
export { useLiveBinding } from "./blocks/liveBinding";
export type { LiveBindingSource } from "./blocks/liveBinding";
export { CHAT_BLOCKS, parseChatBlock, parseChatBlocks } from "./blocks/registry";
export type { ParsedChatBlock } from "./blocks/registry";
export { PluginBlock } from "./blocks/PluginBlock";
export { parsePluginId, pluginPrimaryAction, pluginStatus } from "./blocks/pluginBlockModel";
export type { PluginBlockInfo, PluginBlockState, PluginLifecycleKind } from "./blocks/pluginBlockModel";
export { ConnectBlock } from "./blocks/ConnectBlock";
export { connectStatus, needsTokenEntry, parseBridgeId } from "./blocks/connectBlockModel";
export type { BridgeConnectInfo, BridgePhase, ConnectBlockState, TokenConnectMethod } from "./blocks/connectBlockModel";
export { SettingBlock } from "./blocks/SettingBlock";
export { isSensitiveKey, parseSettingKey } from "./blocks/settingBlockModel";
export type { SettingBlockState, SettingControl, SettingInfo, SettingOption, SettingValue } from "./blocks/settingBlockModel";
export type { AgentBlockInfo, AgentBlockState, AgentRunState } from "./blocks/agentBlockModel";
export { entityMissingText } from "./blocks/entityCardModel";
export type { EntityCardInfo, EntityCardState, EntityFact, EntityLifeState, EntityMember, EntityOpenTarget } from "./blocks/entityCardModel";
export { decodeEntityKey, entityKey } from "./codeterm/entityMarkers";
export type { EntityKind, EntityRef } from "./codeterm/entityMarkers";
export type { ChecklistBlockState, ChecklistInfo, ChecklistItemAction, ChecklistItemInfo } from "./blocks/checklistBlockModel";
export { normalizeAnswer } from "./blocks/choiceBlockModel";
export type { ChoiceBlockState } from "./blocks/choiceBlockModel";
export type { JobBlockInfo, JobBlockState, JobKind, JobRunState } from "./blocks/jobBlockModel";
export { decodeTasksBlockKey } from "./blocks/tasksBlockModel";
export type { TasksBlockGroup, TasksBlockRow, TasksBlockSpec, TasksBlockState } from "./blocks/tasksBlockModel";
export { PluginNameProvider } from "./codeterm/PluginNames";
export { TabNameProvider, type TabNameStore } from "./codeterm/TabNames";
export type { PluginNameResolver } from "./codeterm/pluginAction";

export { FullscreenOverlay, useFullscreenKeyboard, useFullscreenViewer } from "./FullscreenOverlay";
export { TableDocumentView } from "./blocks/TableDocumentView";
export { isTabularExtension, parseTableDocument, type ParsedTable } from "./blocks/tableParser";
export { knownLanguageFromPath } from "./codeLanguage";

export { messageParts, normalizedMarkdown, type MessagePart } from "./messageParts";
export { MessagePartsContext } from "./MessagePartsContext";

export { MessageTimeFrame } from "./MessageTimeFrame";

export { ChatHighlightBudgetProvider, ChatHighlightRow } from "./ChatHighlightBudget";
export { ChatDaySeparator } from "./ChatDaySeparator";
export { chatLocalDay, chatDaySeparators, messageTimeLabels, showChatTimeGutter, chatHorizontalInsets } from "./chatTimeModel";
export { isUndatedTranscriptRow, messageRowTime } from "./messageRowTime";
export { ImageFullscreen, type FullscreenImage } from "./ImageFullscreen";
export { configureImageEditor, isImageEditorAvailable, openChatImageEditor, type ChatImageEditorOpener, type ChatImageEditorTarget } from "./imageEditor";
export { useLocalImage, type LocalImage } from "./localImage";

export { CanvasToolbar, type CanvasToolbarProps } from "./CanvasToolbar";
export { Button, type ButtonProps, type ButtonSize, type ButtonVariant } from "./Button";

export { DsRenderContext, type DsRenderScope } from "./blocks/DsRenderContext";
export { CompactToolRowsProvider, useCompactCard } from "./useCompactToolRow";
export { createRowMenuOwner, mergeMessageMenu, messageMenuGroup, MessageMenuBridgeProvider, type MessageMenuBridge } from "./messageMenu";
export { MessageMarkerErrorContext, MessageMarkerFactsContext, MessageMarkerGlyph, MessageMarkerReason, mergeMessageMarkers, type MessageMarkerState } from "./MessageMarker";
export { useCommunicationNeedsAnswer } from "./codeterm/useCommunicationNeedsAnswer";
export { ChatBlockActivityProvider } from "./blocks/liveBinding";
export {
  ChatRowUiScopeProvider,
  ChatRowUiStateStore,
  ChatRowMeasurementCache,
  resetChatRowUiState,
} from "./chatRowUiState";
export { observeElementVisibility } from "./motion/elementVisibilityObserver";
export { MotionSpinner, type MotionSpinnerProps } from "./motion/MotionSpinner";

export { revealChatDisclosures } from "./revealChatDisclosures";

export { ReportPresentationScope } from "./codeterm/ReportPresentationScope";
